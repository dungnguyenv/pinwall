import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ArtifactSummary, RunArtifactActionResult } from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createProject } from '../../src/domain/projects.ts';
import { apiInit, createUserToken } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { type ErrorJson, restClient } from '../helpers/rest.ts';
import { userWithEmail, webhookEnv } from '../helpers/webhooks.ts';

const OWNER_EMAIL = 'ada@example.test';
const VIEWER_EMAIL = 'vera@example.test';
const SECRET_PATH = '/services/T0/B0/s3cr3t-path-token';
const SECRET_HEADER = 'Bearer s3cr3t-header-value';
const SECRET_BODY = 's3cr3t-body-text';
const SECRET_REPLY = 's3cr3t-receiver-reply';
const KEY = '3f0c1f0e-7c1e-4b46-9a53-3a3f1f8f2a10';

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

describe.each(dialects)('POST /artifacts/{id}/action on %s', (dialect) => {
  let ctx: TestContext;
  let receiver: Server;
  let seen: Seen[];
  let reply: (res: ServerResponse) => void;
  let hook: Record<string, unknown>;
  let logs: string[];

  beforeEach(async () => {
    seen = [];
    logs = [];
    reply = (res) => res.end(SECRET_REPLY);
    receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString(),
        });
        reply(res);
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const port = (receiver.address() as AddressInfo).port;
    hook = {
      name: 'ship-it',
      title: 'Ship it',
      url: `http://127.0.0.1:${port}${SECRET_PATH}`,
      headers: { authorization: SECRET_HEADER },
      body: {
        artifact_id: '{{artifact.id}}',
        review_url: '{{review_url}}',
        version: '{{version.number}}',
        requested_by: '{{user.email}}',
        publisher: '{{version.publisher.name}} <{{version.publisher.id}}>',
        note: SECRET_BODY,
      },
      owners: [OWNER_EMAIL],
    };
    ctx = await createTestContext({
      dialect,
      log: (line) => logs.push(line),
      env: {
        PINWALL_VISIBILITY: 'personal',
        PINWALL_EVERYONE_PROJECTS: 'true',
        PINWALL_WEBHOOKS_ALLOW_HTTP: 'true',
        ...webhookEnv([hook]),
      },
    });
  });
  afterEach(async () => {
    receiver.closeAllConnections();
    await new Promise((resolve) => receiver.close(resolve));
    await ctx.close();
  });

  /** An artifact of the owner, with a webhook action stored as `action`. */
  async function setUp(action: unknown = { label: 'Ship', webhook: 'ship-it' }) {
    const owner = await userWithEmail(ctx, OWNER_EMAIL);
    const published = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
    const { artifact } = published;
    await ctx.deps.db.db
      .updateTable('artifacts')
      .set({ external_action: action === null ? null : JSON.stringify(action) })
      .where('id', '=', artifact.id)
      .execute();
    const versionId = artifact.current_version_id as string;
    return { owner, artifact, versionId };
  }

  const run = (cookie: string, id: string, body: unknown) =>
    restClient(ctx, cookie).post<ErrorJson | RunArtifactActionResult>(
      `/artifacts/${id}/action`,
      body,
    );

  test('the owner and a project viewer can run it; the receiver gets the filled-in body', async () => {
    const { owner, artifact, versionId } = await setUp();
    const viewer = await userWithEmail(ctx, VIEWER_EMAIL);
    await ctx.deps.db.db
      .insertInto('project_members')
      .values({
        project_id: artifact.project_id,
        user_id: viewer.user.id,
        role: 'viewer',
        added_by: owner.user.id,
        created_at: ctx.deps.clock.now(),
      })
      .execute();

    const first = await run(owner.cookie, artifact.id, {
      version_id: versionId,
      idempotency_key: KEY,
    });
    expect(first.status).toBe(200);
    expect(RunArtifactActionResult.parse(first.body)).toEqual({ result: 'sent', status: 200 });
    const second = await run(viewer.cookie, artifact.id, {
      version_id: versionId,
      idempotency_key: '9b2f7c1e-0000-4000-8000-000000000001',
    });
    expect(second.status).toBe(200);

    expect(seen).toHaveLength(2);
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.url).toBe(SECRET_PATH);
    expect(seen[0]?.headers.authorization).toBe(SECRET_HEADER);
    expect(seen[0]?.headers['idempotency-key']).toBe(KEY);
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({
      artifact_id: artifact.id,
      review_url: `${ctx.deps.config.publicOrigin}/a/${artifact.id}`,
      version: '1',
      requested_by: OWNER_EMAIL,
      publisher: `${owner.user.name} <${owner.user.id}>`,
      note: SECRET_BODY,
    });
    // Whoever presses it, the publisher stays the version's.
    expect(JSON.parse(seen[1]?.body ?? '')).toMatchObject({
      requested_by: VIEWER_EMAIL,
      publisher: `${owner.user.name} <${owner.user.id}>`,
    });
  });

  test('the publisher is that of the version viewed, and empty once their account is gone', async () => {
    const { owner, artifact, versionId } = await setUp();
    const editor = await userWithEmail(ctx, 'ed@example.test');
    await ctx.deps.db.db
      .updateTable('versions')
      .set({ created_by: editor.user.id })
      .where('id', '=', versionId)
      .execute();
    const body = { version_id: versionId, idempotency_key: KEY };
    expect((await run(owner.cookie, artifact.id, body)).status).toBe(200);
    await ctx.deps.db.db.deleteFrom('users').where('id', '=', editor.user.id).execute();
    expect((await run(owner.cookie, artifact.id, body)).status).toBe(200);
    expect(seen.map((s) => JSON.parse(s.body).publisher)).toEqual([
      `${editor.user.name} <${editor.user.id}>`,
      ' <>',
    ]);
  });

  test('in a project visible to everyone, a non-member sees the action and runs it, but cannot attach one', async () => {
    const { owner } = await setUp();
    // A default project cannot be visible to everyone: use a project of its own.
    const project = await createProject(ctx.deps, owner.user, { name: 'Open' });
    const { artifact } = await publishFiles(
      ctx,
      owner.user,
      { 'index.html': '<p>x</p>' },
      { kind: 'new_artifact', projectId: project.id, name: null, tags: [] },
    );
    await ctx.deps.db.db
      .updateTable('artifacts')
      .set({ external_action: JSON.stringify({ label: 'Ship', webhook: 'ship-it' }) })
      .where('id', '=', artifact.id)
      .execute();
    const versionId = artifact.current_version_id as string;
    const stranger = await userWithEmail(ctx, 'sam@example.test');
    const path = `/artifacts/${artifact.id}`;
    // Not yet visible to everyone: the stranger cannot reach the artifact at all.
    expect((await restClient(ctx, stranger.cookie).get(path)).status).toBe(404);

    const made = await restClient(ctx, owner.cookie).patch(`/projects/${project.id}`, {
      visible_to_everyone: true,
    });
    expect(made.status).toBe(200);

    const read = await restClient(ctx, stranger.cookie).get(path);
    expect(read.status).toBe(200);
    expect(ArtifactSummary.parse(read.body)).toMatchObject({
      external_action: { label: 'Ship', webhook: 'ship-it', available: true },
    });
    const ran = await run(stranger.cookie, artifact.id, {
      version_id: versionId,
      idempotency_key: KEY,
    });
    expect(ran.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(JSON.parse(seen[0]?.body ?? '')).toMatchObject({ requested_by: 'sam@example.test' });

    const attach = await restClient(ctx, stranger.cookie).patch(path, {
      external_action: { label: 'Mine', webhook: 'ship-it' },
    });
    expect(attach.status).toBe(403);
  });

  test("a person's API token can run it, as that person", async () => {
    const { owner, artifact, versionId } = await setUp();
    const bearer = await createUserToken(ctx, owner.user.id);
    const res = await ctx.request(
      `/api/v1/artifacts/${artifact.id}/action`,
      apiInit(ctx, { bearer, body: { version_id: versionId, idempotency_key: KEY } }),
    );
    expect(res.status).toBe(200);
    expect(RunArtifactActionResult.parse(await res.json())).toEqual({
      result: 'sent',
      status: 200,
    });
    expect(JSON.parse(seen[0]?.body ?? '')).toMatchObject({ requested_by: OWNER_EMAIL });
  });

  test('a stranger gets 404; a request with no sign-in (as a share link reader has) gets 401', async () => {
    const { artifact, versionId } = await setUp();
    const stranger = await userWithEmail(ctx, 'stranger@example.test');
    const body = { version_id: versionId, idempotency_key: KEY };
    expect((await run(stranger.cookie, artifact.id, body)).status).toBe(404);
    const anonymous = await ctx.request(
      `/api/v1/artifacts/${artifact.id}/action`,
      apiInitJson(ctx, body),
    );
    expect(anonymous.status).toBe(401);
    expect(seen).toEqual([]);
  });

  test('a link action is 409 not_a_webhook; a missing or out-of-scope webhook is 409 webhook_missing', async () => {
    const { owner, artifact, versionId } = await setUp({
      label: 'Open',
      url: 'https://example.test/x',
    });
    const body = { version_id: versionId, idempotency_key: KEY };
    const link = await run(owner.cookie, artifact.id, body);
    expect(link.status).toBe(409);
    expect(link.body).toMatchObject({
      error: { code: 'conflict', details: { reason: 'not_a_webhook' } },
    });

    const none = await setUp(null);
    const noAction = await run(none.owner.cookie, none.artifact.id, {
      ...body,
      version_id: none.versionId,
    });
    expect(noAction.status).toBe(409);
    expect(noAction.body).toMatchObject({ error: { details: { reason: 'not_a_webhook' } } });

    const unknown = await setUp({ label: 'Ship', webhook: 'removed-one' });
    const missing = await run(unknown.owner.cookie, unknown.artifact.id, {
      ...body,
      version_id: unknown.versionId,
    });
    expect(missing.status).toBe(409);
    expect(missing.body).toMatchObject({
      error: { code: 'conflict', details: { reason: 'webhook_missing' } },
    });

    // A configured webhook whose owners do not include this project's owner.
    const outsider = await userWithEmail(ctx, 'outsider@example.test');
    const theirs = await publishFiles(ctx, outsider.user, { 'index.html': '<p>y</p>' });
    await ctx.deps.db.db
      .updateTable('artifacts')
      .set({ external_action: JSON.stringify({ label: 'Ship', webhook: 'ship-it' }) })
      .where('id', '=', theirs.artifact.id)
      .execute();
    const outOfScope = await run(outsider.cookie, theirs.artifact.id, {
      version_id: theirs.artifact.current_version_id,
      idempotency_key: KEY,
    });
    expect(outOfScope.status).toBe(409);
    expect(outOfScope.body).toEqual(missing.body);
    expect(seen).toEqual([]);
  });

  test('a version of another artifact is 404', async () => {
    const { owner, artifact } = await setUp();
    const other = await publishFiles(ctx, owner.user, { 'index.html': '<p>other</p>' });
    const res = await run(owner.cookie, artifact.id, {
      version_id: other.artifact.current_version_id,
      idempotency_key: KEY,
    });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({
      error: { code: 'not_found', details: { field: 'version_id' } },
    });
    expect(
      (await run(owner.cookie, artifact.id, { version_id: 'ver_nope', idempotency_key: KEY }))
        .status,
    ).toBe(404);
    expect(seen).toEqual([]);
  });

  test('a body that is not a version id and a UUID is 400', async () => {
    const { owner, artifact, versionId } = await setUp();
    const res = await run(owner.cookie, artifact.id, {
      version_id: versionId,
      idempotency_key: 'not-a-uuid',
    });
    expect(res.status).toBe(400);
  });

  test('the 11th run within a minute is 429 with Retry-After', async () => {
    const { owner, artifact, versionId } = await setUp();
    const body = { version_id: versionId, idempotency_key: KEY };
    for (let i = 0; i < 10; i += 1) {
      expect((await run(owner.cookie, artifact.id, body)).status).toBe(200);
    }
    const res = await run(owner.cookie, artifact.id, body);
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: { code: 'rate_limited' } });
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(seen).toHaveLength(10);
  });

  test("the receiver's 500 is 502 with details.status 500; its body is not in the answer", async () => {
    reply = (res) => {
      res.writeHead(500);
      res.end(SECRET_REPLY);
    };
    const { owner, artifact, versionId } = await setUp();
    const res = await run(owner.cookie, artifact.id, {
      version_id: versionId,
      idempotency_key: KEY,
    });
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      error: { code: 'bad_gateway', details: { outcome: 'refused', status: 500 } },
    });
    expect(JSON.stringify(res.body)).not.toContain(SECRET_REPLY);
  });

  test('an unreachable receiver is 502', async () => {
    const { owner, artifact, versionId } = await setUp();
    const body = { version_id: versionId, idempotency_key: KEY };
    receiver.closeAllConnections();
    await new Promise((resolve) => receiver.close(resolve));
    const down = await run(owner.cookie, artifact.id, body);
    expect(down.status).toBe(502);
    expect(down.body).toMatchObject({
      error: { code: 'bad_gateway', details: { outcome: 'unreachable' } },
    });
    expect(down.body).not.toHaveProperty('error.details.status');
  });

  test('no URL path, header value or body text in the response or the log lines', async () => {
    const { owner, artifact, versionId } = await setUp();
    const okBody = { version_id: versionId, idempotency_key: KEY };
    const ok = await run(owner.cookie, artifact.id, okBody);
    reply = (res) => {
      res.writeHead(503);
      res.end(SECRET_REPLY);
    };
    const bad = await run(owner.cookie, artifact.id, okBody);
    const everything = [JSON.stringify(ok.body), JSON.stringify(bad.body), ...logs].join('\n');
    for (const secret of [SECRET_PATH, 's3cr3t', SECRET_HEADER, SECRET_BODY, SECRET_REPLY]) {
      expect(everything).not.toContain(secret);
    }
    const sent = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.msg === 'webhook action sent');
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      userId: owner.user.id,
      artifactId: artifact.id,
      versionId,
      webhook: 'ship-it',
      outcome: 'sent',
      status: 200,
    });
    expect(sent[1]).toMatchObject({ outcome: 'refused', status: 503 });
  });
});

function apiInitJson(ctx: TestContext, body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ctx.deps.config.publicOrigin },
    body: JSON.stringify(body),
  };
}
