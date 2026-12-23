import { ArtifactSummary } from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FixedClock } from '../../src/lib/clock.ts';
import { createSignedInUser } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { restClient } from '../helpers/rest.ts';

const T = Date.UTC(2026, 11, 23);
const A = { label: 'Design doc', url: 'https://docs.example.test/d/42' };
const B = { label: 'Dashboard', url: 'https://grafana.example.test/d/7' };
const C = { label: 'Issue tracker', url: 'https://tracker.example.test/T-42' };
const ACTION = { label: 'Open ticket', url: 'https://tracker.example.test/T-1' };

describe.each(dialects)('artifact external links on %s', (dialect) => {
  let ctx: TestContext;
  let clock: FixedClock;
  let owner: Awaited<ReturnType<typeof createSignedInUser>>;
  let api: ReturnType<typeof restClient>;
  let id: string;
  let projectId: string;
  let path: string;

  beforeEach(async () => {
    clock = new FixedClock(T);
    ctx = await createTestContext({ dialect, clock, env: { PINWALL_VISIBILITY: 'personal' } });
    owner = await createSignedInUser(ctx);
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>Test</p>' });
    api = restClient(ctx, owner.cookie);
    id = artifact.id;
    projectId = artifact.project_id;
    path = `/artifacts/${id}`;
  });
  afterEach(() => ctx.close());

  const read = async () => ArtifactSummary.parse((await api.get(path)).body);
  async function patch(body: Record<string, unknown>) {
    const res = await api.patch(path, body);
    expect(res.status).toBe(200);
    return ArtifactSummary.parse(res.body);
  }
  const column = async () =>
    (
      await ctx.deps.db.db
        .selectFrom('artifacts')
        .select('external_links')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).external_links;

  test('sets, reorders, replaces and clears the links', async () => {
    expect(await read()).not.toHaveProperty('external_links');
    for (const links of [[A, B], [B, A], [C]]) {
      expect((await patch({ external_links: links })).external_links).toEqual(links);
      expect((await read()).external_links).toEqual(links);
      const list = await api.get(`/artifacts?project_id=${projectId}`);
      expect(list.body).toMatchObject({ items: [{ id, external_links: links }] });
    }
    expect(await patch({ external_links: [] })).not.toHaveProperty('external_links');
    expect(await read()).not.toHaveProperty('external_links');
    expect(await column()).toBeNull();
  });

  test('refuses what is not a list of links', async () => {
    await patch({ external_links: [A] });
    for (const links of [
      null,
      A,
      Array.from({ length: 11 }, () => A),
      [A, { ...B, url: 'ftp://example.test/x' }],
      [{ ...A, url: 'https://user@example.test/' }],
      [{ ...A, label: ' ' }],
      [{ label: 'Go', webhook: 'multica' }],
    ]) {
      expect((await api.patch(path, { external_links: links })).status).toBe(400);
    }
    expect((await read()).external_links).toEqual([A]);
  });

  test('the action and the links leave each other alone', async () => {
    await patch({ external_links: [A, B] });
    expect(await patch({ external_action: ACTION })).toMatchObject({
      external_action: ACTION,
      external_links: [A, B],
    });
    expect(await patch({ external_links: [C] })).toMatchObject({
      external_action: ACTION,
      external_links: [C],
    });
    expect(await patch({ name: 'Renamed', tags: ['x'] })).toMatchObject({
      external_action: ACTION,
      external_links: [C],
    });
    const cleared = await patch({ external_links: [] });
    expect(cleared.external_action).toEqual(ACTION);

    await patch({ external_links: [A] });
    const removed = await patch({ external_action: null });
    expect(removed).not.toHaveProperty('external_action');
    expect(removed.external_links).toEqual([A]);
  });

  test('both change together or not at all', async () => {
    await patch({ external_links: [B] });
    const refused = await api.patch(path, {
      external_links: [A],
      external_action: { label: 'Go', webhook: 'nope' },
    });
    expect(refused).toMatchObject({
      status: 400,
      body: { error: { code: 'bad_request', details: { field: 'external_action' } } },
    });
    expect((await read()).external_links).toEqual([B]);

    expect(await patch({ external_links: [A], external_action: ACTION })).toMatchObject({
      external_action: ACTION,
      external_links: [A],
    });
  });

  test('the same links again are not an update', async () => {
    const first = await patch({ external_links: [A, B] });
    clock.advance(60_000);
    expect((await patch({ external_links: [A, B] })).updated_at).toBe(first.updated_at);
    expect((await patch({ external_links: [B, A] })).updated_at).not.toBe(first.updated_at);
  });

  test.each([['not json'], ['{}'], ['[{"label":"A"}]']])(
    'a stored %s shows no links, and can be replaced',
    async (stored) => {
      await ctx.deps.db.db
        .updateTable('artifacts')
        .set({ external_links: stored })
        .where('id', '=', id)
        .execute();
      expect(await read()).not.toHaveProperty('external_links');
      const list = await api.get('/artifacts');
      expect(list.status).toBe(200);
      expect(
        ArtifactSummary.parse((list.body as { items: unknown[] }).items[0]),
      ).not.toHaveProperty('external_links');
      expect((await patch({ external_links: [A] })).external_links).toEqual([A]);
    },
  );

  test('who may change the links', async () => {
    const viewer = await createSignedInUser(ctx, { kind: 'oidc' });
    const outsider = await createSignedInUser(ctx, { kind: 'oidc' });
    await ctx.deps.db.db
      .insertInto('project_members')
      .values({
        project_id: projectId,
        user_id: viewer.user.id,
        role: 'viewer',
        added_by: owner.user.id,
        created_at: T,
      })
      .execute();
    await patch({ external_links: [A] });

    const asViewer = restClient(ctx, viewer.cookie);
    expect(ArtifactSummary.parse((await asViewer.get(path)).body).external_links).toEqual([A]);
    expect((await asViewer.patch(path, { external_links: [B] })).status).toBe(403);
    const asOutsider = restClient(ctx, outsider.cookie);
    expect((await asOutsider.patch(path, { external_links: [B] })).status).toBe(404);
    expect((await read()).external_links).toEqual([A]);
  });

  test('a move keeps the links', async () => {
    await patch({ external_links: [A, B] });
    const made = await api.post('/projects', { name: 'Elsewhere' });
    expect(made.status).toBe(201);
    const target = (made.body as { id: string }).id;
    expect(await patch({ project_id: target })).toMatchObject({
      project_id: target,
      external_links: [A, B],
    });
  });
});
