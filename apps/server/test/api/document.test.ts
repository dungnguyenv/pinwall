import { PublishResult, VersionDocument } from '@pinwall/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { RATE_RULES } from '../../src/auth/rate-limits.ts';
import type { UserRow, VersionRow } from '../../src/db/schema.ts';
import { deleteArtifact } from '../../src/domain/deletion.ts';
import { ARTIFACT_TOPIC } from '../../src/domain/search.ts';
import { usageOf } from '../../src/domain/usage.ts';
import { READ_TEXT_MAX_BYTES } from '../../src/domain/version-files.ts';
import { FixedClock } from '../../src/lib/clock.ts';
import { t } from '../../src/lib/i18n.ts';
import { tryReadSlot } from '../../src/publish/read-slots.ts';
import { apiInit, createSignedInUser, createUserToken } from '../helpers/auth.ts';
import { sha } from '../helpers/blobs.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { callText, connectMcp } from '../helpers/mcp.ts';
import { publishFiles } from '../helpers/publish.ts';
import { type ErrorJson, type Reply, restClient } from '../helpers/rest.ts';
import { exhaustRate, setQuota } from '../moderation/helpers.ts';

const T = Date.UTC(2026, 10, 11);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);

describe.each(dialects)('Markdown documents over REST on %s', (dialect) => {
  let ctx: TestContext;
  let clock: FixedClock;
  let member: { user: UserRow; cookie: string };
  let api: ReturnType<typeof restClient>;
  let id: string;
  let v1: VersionRow;

  afterEach(() => ctx.close());

  /** A server with one artifact by `member`: a Markdown entry, a second page and an image. */
  async function start(env: Record<string, string> = {}): Promise<void> {
    clock = new FixedClock(T);
    ctx = await createTestContext({ dialect, clock, env });
    member = await createSignedInUser(ctx, { kind: 'oidc', name: 'Linh' });
    api = restClient(ctx, member.cookie);
    const first = await publishFiles(ctx, member.user, {
      'index.md': '# Plan\n\nOne\n',
      'docs/more.md': '# More\n',
      'img/a.png': PNG,
    });
    id = first.artifact.id;
    v1 = first.version;
  }

  const read = (n: number, path?: string) =>
    api.get(
      `/artifacts/${id}/versions/${n}/document${path === undefined ? '' : `?path=${encodeURIComponent(path)}`}`,
    );
  const save = (body: object) =>
    api.post(`/artifacts/${id}/document`, { expected_version_id: v1.id, ...body });

  /** A save that must succeed: the version it made. */
  async function saved(body: object): Promise<PublishResult> {
    const r = await save(body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    return PublishResult.parse(r.body);
  }

  const errorOf = (r: Reply) => (r.body as ErrorJson).error;

  const versions = () =>
    ctx.deps.db.db
      .selectFrom('versions')
      .selectAll()
      .where('artifact_id', '=', id)
      .orderBy('number')
      .execute();

  /** Path to sha256 of every file of a version. */
  async function filesOf(versionId: string): Promise<Record<string, string>> {
    const rows = await ctx.deps.db.db
      .selectFrom('version_files')
      .select(['path', 'sha256'])
      .where('version_id', '=', versionId)
      .execute();
    return Object.fromEntries(rows.map((row) => [row.path, row.sha256]));
  }

  test('reads the entry page, or the file at a path, of any version', async () => {
    await start();
    const entry = await read(1);
    expect(entry.status).toBe(200);
    expect(entry.headers.get('cache-control')).toBe('no-store');
    expect(entry.headers.get('content-type')).toContain('application/json');
    expect(VersionDocument.parse(entry.body)).toEqual({
      version_id: v1.id,
      version_number: 1,
      path: 'index.md',
      content: '# Plan\n\nOne\n',
    });
    expect((await read(1, 'docs/more.md')).body).toMatchObject({
      path: 'docs/more.md',
      content: '# More\n',
    });

    const v2 = await saved({ content: '# Plan\n\nTwo\n' });
    expect((await read(2)).body).toMatchObject({
      version_id: v2.version_id,
      version_number: 2,
      content: '# Plan\n\nTwo\n',
    });
    expect((await read(1)).body).toMatchObject({ content: '# Plan\n\nOne\n' });
  });

  test('saves a version by its editor, and carries every other file', async () => {
    await start();
    const result = await saved({ content: '# Plan\n\nTwo\n', message: 'Fix a word' });
    expect(result).toMatchObject({
      artifact_id: id,
      version_number: 2,
      kind: 'markdown',
      entry_path: 'index.md',
      file_count: 3,
      review_url: `http://localhost:8080/a/${id}`,
    });
    const row = (await versions())[1];
    expect(row).toMatchObject({
      id: result.version_id,
      parent_version_id: v1.id,
      source: 'edit',
      message: 'Fix a word',
      created_by: member.user.id,
    });
    expect(JSON.parse(row?.meta ?? '').server_edits).toEqual(['index.md']);
    expect(await filesOf(result.version_id)).toEqual({
      ...(await filesOf(v1.id)),
      'index.md': sha('# Plan\n\nTwo\n'),
    });
  });

  test('saves the file at a path, and takes a blank message as none', async () => {
    await start();
    const result = await saved({ path: 'docs/more.md', content: '', message: ' ' });
    const row = (await versions())[1];
    expect(row?.message).toBeNull();
    expect(JSON.parse(row?.meta ?? '').server_edits).toEqual(['docs/more.md']);
    expect(await filesOf(result.version_id)).toEqual({
      ...(await filesOf(v1.id)),
      'docs/more.md': sha(''),
    });
    expect((await read(2, 'docs/more.md')).body).toMatchObject({ content: '' });
  });

  test('a BOM, CRLF and text beyond ASCII come back and are stored byte for byte', async () => {
    await start();
    const text = '\ufeff# Kế hoạch 🗺️\r\n\r\nMột\u00a0hai e\u0301\r\nba\n\n\n';
    const first = await publishFiles(ctx, member.user, { 'ghi chú.md': text });
    id = first.artifact.id;
    v1 = first.version;
    const document = VersionDocument.parse((await read(1, 'ghi chú.md')).body);
    expect(document.content).toBe(text);
    // A path typed in another normalization names the same file.
    expect((await read(1, 'ghi chú.md'.normalize('NFD'))).body).toEqual(document);

    const edited = document.content.replace('ba\n', 'bốn\n');
    const result = await saved({ path: 'ghi chú.md'.normalize('NFD'), content: edited });
    expect(await filesOf(result.version_id)).toEqual({ 'ghi chú.md': sha(edited) });
    expect((await read(2)).body).toMatchObject({ content: edited });
  });

  test('refuses text that is not valid Unicode, which would not be stored as sent', async () => {
    await start();
    const r = await save({ content: 'a\ud800' });
    expect(r.status).toBe(400);
    expect(errorOf(r)).toMatchObject({ details: { issues: [{ path: 'content' }] } });
    expect(await versions()).toHaveLength(1);
  });

  test('refuses a NUL, which would leave a file nobody can open to edit', async () => {
    await start();
    const r = await save({ content: '# Plan\0' });
    expect(r.status).toBe(400);
    expect(errorOf(r)).toMatchObject({ details: { issues: [{ path: 'content' }] } });
    expect(await versions()).toHaveLength(1);
  });

  test('refuses to read a file with a NUL anywhere, which could not be saved back', async () => {
    await start();
    const file = `# Plan\n${'a'.repeat(9_000)}\0\n`;
    id = (await publishFiles(ctx, member.user, { 'index.md': file })).artifact.id;
    const r = await read(1);
    expect(r.status).toBe(400);
    expect(errorOf(r)).toMatchObject({ details: { reason: 'not_text' } });
  });

  test('refuses a file that is not Markdown, and one that is not there', async () => {
    await start();
    for (const r of [
      await read(1, 'img/a.png'),
      await save({ path: 'img/a.png', content: 'text' }),
    ]) {
      expect(r.status).toBe(400);
      expect(errorOf(r)).toEqual({
        code: 'bad_request',
        message: t('version.fileNotMarkdown', { path: 'img/a.png' }),
        details: { reason: 'not_markdown' },
      });
    }
    for (const r of [await read(1, 'new.md'), await save({ path: 'new.md', content: '# New' })]) {
      expect(r.status).toBe(404);
      expect(errorOf(r)).toMatchObject({ code: 'not_found', details: { reason: 'no_file' } });
    }
    expect((await read(2)).status).toBe(404);
    expect(await versions()).toHaveLength(1);
  });

  test('does not read a Markdown file that is not text or too large', async () => {
    await start();
    const first = await publishFiles(ctx, member.user, {
      'index.md': Buffer.from([0x23, 0x20, 0xff, 0xfe]),
      'big.md': 'x'.repeat(READ_TEXT_MAX_BYTES + 1),
    });
    id = first.artifact.id;
    const binary = await read(1);
    expect(binary.status).toBe(400);
    expect(errorOf(binary)).toMatchObject({ details: { reason: 'not_text' } });
    const large = await read(1, 'big.md');
    expect(large.status).toBe(400);
    expect(errorOf(large)).toMatchObject({ details: { reason: 'too_large' } });
  });

  test('a read waits its turn with the other reads of whole files', async () => {
    await start();
    const held = [tryReadSlot(ctx.deps, member.user), tryReadSlot(ctx.deps, member.user)];
    const refused = await read(1);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(errorOf(refused)).toMatchObject({ details: { reason: 'reads_running' } });
    for (const release of held) release?.();
    expect((await read(1)).status).toBe(200);
  });

  test('a deleted artifact is gone for both', async () => {
    await start();
    await deleteArtifact(ctx.deps, { user: member.user, via: 'session' }, id);
    expect((await read(1)).status).toBe(410);
    expect((await save({ content: 'x' })).status).toBe(410);
  });

  test('an unchanged document makes no version', async () => {
    await start();
    const r = await save({ content: '# Plan\n\nOne\n' });
    expect(r.status).toBe(400);
    expect(errorOf(r)).toEqual({
      code: 'bad_request',
      message: t('publish.unchanged'),
      details: { reason: 'unchanged' },
    });
    expect(await versions()).toHaveLength(1);
  });

  test('a save on top of an older version is a conflict, even with nothing changed', async () => {
    await start();
    const v2 = await saved({ content: 'two' });
    for (const content of ['three', 'two']) {
      const r = await save({ content });
      expect(r.status).toBe(409);
      expect(errorOf(r)).toMatchObject({
        code: 'version_conflict',
        details: { current_version_id: v2.version_id, current_version_number: 2 },
      });
    }
    expect(await versions()).toHaveLength(2);
  });

  test('of two saves on the same version at once, one wins and the other is a conflict', async () => {
    await start();
    const replies = await Promise.all([save({ content: 'mine' }), save({ content: 'yours' })]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
    const lost = replies.find((r) => r.status === 409);
    expect(lost && errorOf(lost).code).toBe('version_conflict');
    expect(await versions()).toHaveLength(2);
    const won = replies[0]?.status === 201 ? 'mine' : 'yours';
    expect((await read(2)).body).toMatchObject({ content: won });
  });

  test('an agent with an old copy cannot undo the edit unseen', async () => {
    await start();
    const v2 = await saved({ content: '# Plan\n\nTwo\n' });
    const client = await connectMcp(ctx, {
      bearer: await createUserToken(ctx, member.user.id),
    });
    try {
      const target = { artifact_id: id, expected_version_id: v2.version_id };
      const old = '# Plan\n\nOne, by an agent\n';
      const refused = [
        await callText(client, 'publish_inline', {
          ...target,
          files: [{ path: 'index.md', content: old }],
        }),
        await callText(client, 'edit_artifact', {
          ...target,
          edits: [{ op: 'write', path: 'index.md', content: old }],
        }),
      ];
      for (const r of refused) {
        expect(r.isError).toBe(true);
        expect(r.text).toContain('"reason":"edited_on_server","paths":["index.md"]');
      }
      const stale = await callText(client, 'publish_inline', {
        ...target,
        expected_version_id: v1.id,
        files: [{ path: 'index.md', content: old }],
      });
      expect(stale.isError).toBe(true);
      expect(stale.text).toContain(t('publish.versionConflict', { number: 2 }));
      expect(await versions()).toHaveLength(2);
    } finally {
      await client.close();
    }
  });

  test('is held to the inline limit, in bytes', async () => {
    await start({ PINWALL_MAX_INLINE_BYTES: '1000' });
    // 1,002 bytes in 501 characters, then a body refused before it is parsed.
    for (const content of ['é'.repeat(501), 'x'.repeat(2 * 1000 + 65_536)]) {
      const r = await save({ content });
      expect(r.status).toBe(413);
      expect(errorOf(r)).toMatchObject({
        code: 'payload_too_large',
        details: { limit: 'max_inline_bytes', max: 1000 },
      });
    }
    await saved({ content: 'é'.repeat(500) });
  });

  test('needs a sign-in, by session or by token, and a same-origin browser', async () => {
    await start();
    const path = `/api/v1/artifacts/${id}/document`;
    const body = { expected_version_id: v1.id, content: 'two' };
    const readPath = `/api/v1/artifacts/${id}/versions/1/document`;
    expect((await ctx.request(readPath, apiInit(ctx))).status).toBe(401);
    expect((await ctx.request(path, apiInit(ctx, { body }))).status).toBe(401);
    const crossSite = await ctx.request(
      path,
      apiInit(ctx, { cookie: member.cookie, body, origin: 'https://evil.example' }),
    );
    expect(crossSite.status).toBe(403);
    expect(await versions()).toHaveLength(1);

    const bearer = await createUserToken(ctx, member.user.id);
    expect((await ctx.request(readPath, apiInit(ctx, { bearer }))).status).toBe(200);
    expect((await ctx.request(path, apiInit(ctx, { bearer, body }))).status).toBe(201);
  });

  test('shares the publish rate limit', async () => {
    await start();
    await exhaustRate(ctx, RATE_RULES.publish, member.user.id, RATE_RULES.publish.limit - 1);
    await saved({ content: 'two' });
    const refused = await api.post('/publish/inline', {
      target: {},
      files: [{ path: 'index.md', content: '# Hi' }],
    });
    expect(refused.status).toBe(429);
    const r = await save({ content: 'three' });
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  test('the files it carries count in full toward the quota', async () => {
    await start({ PINWALL_VISIBILITY: 'personal' });
    // As long as the text it replaces: the new version is as large as v1.
    const content = '# Plan\n\nTwo\n';
    const { bytes } = await usageOf(ctx.deps.db.db, ctx.deps.config, member.user.id);
    await setQuota(ctx, member.user.id, { bytes: bytes + v1.total_bytes - 1 });
    const r = await save({ content });
    expect(r.status).toBe(413);
    expect(errorOf(r).code).toBe('quota_exceeded');
    expect(await versions()).toHaveLength(1);
    await setQuota(ctx, member.user.id, { bytes: bytes + v1.total_bytes });
    await saved({ content });
  });

  test('tells open pages about the new version', async () => {
    await start();
    const events: unknown[] = [];
    const stop = ctx.deps.events.subscribe(ARTIFACT_TOPIC(id), (event) => events.push(event));
    const { version_id } = await saved({ content: 'two' });
    stop();
    expect(events).toEqual([
      expect.objectContaining({ type: 'version.published', version_id, number: 2 }),
    ]);
  });
});
