import { ArtifactSummary } from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { toArtifactSummary } from '../../src/api/artifacts.ts';
import { SYSTEM_SCOPE } from '../../src/domain/spaces.ts';
import { transferContent } from '../../src/domain/transfer.ts';
import { createSignedInUser } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { restClient } from '../helpers/rest.ts';
import { userWithEmail, webhookEnv } from '../helpers/webhooks.ts';

describe.each(dialects)('artifact external actions on %s', (dialect) => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestContext({ dialect, env: { PINWALL_VISIBILITY: 'personal' } });
  });
  afterEach(() => ctx.close());

  test('the artifact owner can add, replace and remove an external action', async () => {
    const owner = await createSignedInUser(ctx);
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>Test</p>' });
    const api = restClient(ctx, owner.cookie);
    const path = `/artifacts/${artifact.id}`;
    const action = { label: 'Request changes', url: 'https://example.test/request' };
    const saved = await api.patch(path, { external_action: action });
    expect(saved.status).toBe(200);
    expect(ArtifactSummary.parse(saved.body)).toMatchObject({ external_action: action });

    for (const url of ['/settings', 'ftp://example.test/path', 'https://user@example.test/path']) {
      expect((await api.patch(path, { external_action: { ...action, url } })).status).toBe(400);
    }
    expect(ArtifactSummary.parse((await api.get(path)).body)).toMatchObject({
      external_action: action,
    });
    expect(
      (await api.patch(path, { external_action: { ...action, label: 'Request review' } })).status,
    ).toBe(200);
    expect(ArtifactSummary.parse((await api.get(path)).body)).toMatchObject({
      external_action: { ...action, label: 'Request review' },
    });
    const removed = await api.patch(path, { external_action: null });
    expect(removed.status).toBe(200);
    expect(ArtifactSummary.parse(removed.body)).not.toHaveProperty('external_action');
  });

  test('a project viewer can read the action but cannot configure it', async () => {
    const owner = await createSignedInUser(ctx);
    const viewer = await createSignedInUser(ctx, { kind: 'oidc' });
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>Test</p>' });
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
    const path = `/artifacts/${artifact.id}`;
    const action = { label: 'Open dashboard', url: 'https://example.test/dashboard' };
    expect(
      (await restClient(ctx, owner.cookie).patch(path, { external_action: action })).status,
    ).toBe(200);
    const api = restClient(ctx, viewer.cookie);
    expect(ArtifactSummary.parse((await api.get(path)).body)).toMatchObject({
      external_action: action,
    });
    expect((await api.patch(path, { external_action: null })).status).toBe(403);
  });

  test('an external action takes either a link or a webhook, nothing more', async () => {
    const owner = await createSignedInUser(ctx);
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>Test</p>' });
    const api = restClient(ctx, owner.cookie);
    const path = `/artifacts/${artifact.id}`;
    const url = 'https://example.test/request';
    for (const action of [
      { label: 'Go', url, extra: 1 },
      { label: 'Go', url, webhook: 'multica-autopilot' },
      { label: 'Go', webhook: 'multica-autopilot', extra: 1 },
    ]) {
      const res = await api.patch(path, { external_action: action });
      expect(res.status).toBe(400);
    }
  });
});

const OWNER_EMAIL = 'ada@example.test';
const hook = { name: 'multica-autopilot', url: 'https://hooks.example.test/autopilot' };

describe.each(dialects)('artifact webhook actions on %s', (dialect) => {
  let ctx: TestContext;
  afterEach(() => ctx.close());

  const open = (webhooks: unknown[]) =>
    createTestContext({
      dialect,
      env: { PINWALL_VISIBILITY: 'personal', ...webhookEnv(webhooks) },
    });
  const action = { label: 'Run autopilot', webhook: hook.name };

  test('the owner can set and remove a webhook action', async () => {
    ctx = await open([{ ...hook, owners: [OWNER_EMAIL] }]);
    const owner = await userWithEmail(ctx, OWNER_EMAIL);
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
    const api = restClient(ctx, owner.cookie);
    const path = `/artifacts/${artifact.id}`;

    const saved = await api.patch(path, { external_action: action });
    expect(saved.status).toBe(200);
    expect(ArtifactSummary.parse(saved.body)).toMatchObject({
      external_action: { ...action, available: true },
    });
    expect(ArtifactSummary.parse((await api.get(path)).body)).toMatchObject({
      external_action: { ...action, available: true },
    });
    const listed = await api.get<{ items: unknown[] }>(
      `/artifacts?project_id=${artifact.project_id}`,
    );
    expect(listed.body.items).toEqual([
      expect.objectContaining({ external_action: { ...action, available: true } }),
    ]);

    const removed = await api.patch(path, { external_action: null });
    expect(removed.status).toBe(200);
    expect(ArtifactSummary.parse(removed.body)).not.toHaveProperty('external_action');
  });

  test('an unknown or out-of-scope webhook is refused alike', async () => {
    ctx = await open([{ ...hook, owners: ['bob@example.test'] }]);
    const owner = await userWithEmail(ctx, OWNER_EMAIL);
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
    const api = restClient(ctx, owner.cookie);
    const path = `/artifacts/${artifact.id}`;

    const outOfScope = await api.patch(path, { external_action: action });
    const unknown = await api.patch(path, { external_action: { label: 'Go', webhook: 'nope' } });
    for (const res of [outOfScope, unknown]) {
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        error: { code: 'bad_request', details: { field: 'external_action' } },
      });
    }
    const message = (res: { body: unknown }) =>
      (res.body as { error: { message: string } }).error.message;
    expect(message(outOfScope)).toBe(message(unknown));
    expect(ArtifactSummary.parse((await api.get(path)).body)).not.toHaveProperty('external_action');
  });

  test('every webhook is open to a team Pinwall', async () => {
    ctx = await createTestContext({
      dialect,
      env: webhookEnv([hook]),
    });
    const member = await createSignedInUser(ctx);
    const { artifact } = await publishFiles(ctx, member.user, { 'index.html': '<p>x</p>' });
    const res = await restClient(ctx, member.cookie).patch(`/artifacts/${artifact.id}`, {
      external_action: action,
    });
    expect(res.status).toBe(200);
    expect(ArtifactSummary.parse(res.body)).toMatchObject({
      external_action: { ...action, available: true },
    });
  });

  test('a project viewer cannot set it', async () => {
    ctx = await open([{ ...hook, owners: [OWNER_EMAIL] }]);
    const owner = await userWithEmail(ctx, OWNER_EMAIL);
    const viewer = await userWithEmail(ctx, 'viewer@example.test');
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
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
    const res = await restClient(ctx, viewer.cookie).patch(`/artifacts/${artifact.id}`, {
      external_action: action,
    });
    expect(res.status).toBe(403);
  });

  test('a webhook removed from the config reads as unavailable', async () => {
    ctx = await open([{ ...hook, owners: [OWNER_EMAIL] }]);
    const owner = await userWithEmail(ctx, OWNER_EMAIL);
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
    const api = restClient(ctx, owner.cookie);
    const path = `/artifacts/${artifact.id}`;
    expect((await api.patch(path, { external_action: action })).status).toBe(200);

    // The same database as if Pinwall restarted without the webhook.
    const configured = ctx.deps.config.webhooks;
    ctx.deps.config = { ...ctx.deps.config, webhooks: [] };
    expect(ArtifactSummary.parse((await api.get(path)).body)).toMatchObject({
      external_action: { ...action, available: false },
    });
    const link = { label: 'Open', url: 'https://example.test/open' };
    const replaced = await api.patch(path, { external_action: link });
    expect(ArtifactSummary.parse(replaced.body)).toMatchObject({ external_action: link });

    ctx.deps.config = { ...ctx.deps.config, webhooks: configured };
    expect((await api.patch(path, { external_action: action })).status).toBe(200);
    ctx.deps.config = { ...ctx.deps.config, webhooks: [] };
    const removed = await api.patch(path, { external_action: null });
    expect(removed.status).toBe(200);
    expect(ArtifactSummary.parse(removed.body)).not.toHaveProperty('external_action');
  });

  test('availability is worked out per project in one page', async () => {
    ctx = await open([{ ...hook, owners: [OWNER_EMAIL] }]);
    const ada = await userWithEmail(ctx, OWNER_EMAIL);
    const bob = await userWithEmail(ctx, 'bob@example.test');
    const adas = await publishFiles(ctx, ada.user, { 'index.html': '<p>a</p>' });
    const bobs = await publishFiles(ctx, bob.user, { 'index.html': '<p>b</p>' });
    expect(adas.artifact.project_id).not.toBe(bobs.artifact.project_id);
    const stored = JSON.stringify(action);
    await ctx.deps.db.db
      .updateTable('artifacts')
      .set({ external_action: stored })
      .where('id', 'in', [adas.artifact.id, bobs.artifact.id])
      .execute();

    // No personal-mode REST page holds two owners' artifacts, so one summary page is built
    // directly, as the system scope sees both projects.
    const rows = await ctx.deps.db.db
      .selectFrom('artifacts')
      .selectAll()
      .where('id', 'in', [adas.artifact.id, bobs.artifact.id])
      .execute();
    const page = await toArtifactSummary(ctx.deps, SYSTEM_SCOPE, rows);
    const availability = Object.fromEntries(
      page.map((item) => [
        item.id,
        item.external_action && 'available' in item.external_action
          ? item.external_action.available
          : undefined,
      ]),
    );
    expect(availability).toEqual({ [adas.artifact.id]: true, [bobs.artifact.id]: false });

    const asBob = await restClient(ctx, bob.cookie).get(`/artifacts/${bobs.artifact.id}`);
    expect(ArtifactSummary.parse(asBob.body)).toMatchObject({
      external_action: { ...action, available: false },
    });
  });

  test('a stored action that is not a valid action is left out of the summary', async () => {
    ctx = await open([{ ...hook, owners: [OWNER_EMAIL] }]);
    const owner = await userWithEmail(ctx, OWNER_EMAIL);
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
    const api = restClient(ctx, owner.cookie);
    for (const stored of ['{"label":"x","webhook":42}', 'not json']) {
      await ctx.deps.db.db
        .updateTable('artifacts')
        .set({ external_action: stored })
        .where('id', '=', artifact.id)
        .execute();
      const one = await api.get(`/artifacts/${artifact.id}`);
      expect(one.status).toBe(200);
      expect(one.body).not.toHaveProperty('external_action');
      const list = await api.get<{ items: object[] }>(
        `/artifacts?project_id=${artifact.project_id}`,
      );
      expect(list.status).toBe(200);
      expect(list.body.items).toHaveLength(1);
      expect(list.body.items[0]).not.toHaveProperty('external_action');
    }
  });

  test('a transferred project makes the action unavailable', async () => {
    ctx = await open([{ ...hook, owners: [OWNER_EMAIL] }]);
    const owner = await userWithEmail(ctx, OWNER_EMAIL);
    const heir = await userWithEmail(ctx, 'heir@example.test');
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
    const path = `/artifacts/${artifact.id}`;
    expect(
      (await restClient(ctx, owner.cookie).patch(path, { external_action: action })).status,
    ).toBe(200);

    await transferContent(ctx.deps, SYSTEM_SCOPE, owner.user, heir.user);
    const read = await restClient(ctx, heir.cookie).get(path);
    expect(ArtifactSummary.parse(read.body)).toMatchObject({
      external_action: { ...action, available: false },
    });
    // The new owner cannot keep it on their own project either.
    const again = await restClient(ctx, heir.cookie).patch(path, { external_action: action });
    expect(again.status).toBe(400);

    // Handing it back makes the action available again.
    await transferContent(ctx.deps, SYSTEM_SCOPE, heir.user, owner.user);
    const back = await restClient(ctx, owner.cookie).get(path);
    expect(ArtifactSummary.parse(back.body)).toMatchObject({
      external_action: { ...action, available: true },
    });
  });

  test('an action read from an artifact can be sent back; `available` is ignored, not stored', async () => {
    ctx = await open([{ ...hook, owners: [OWNER_EMAIL] }]);
    const owner = await userWithEmail(ctx, OWNER_EMAIL);
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
    const api = restClient(ctx, owner.cookie);
    const path = `/artifacts/${artifact.id}`;
    expect((await api.patch(path, { external_action: action })).status).toBe(200);

    const read = ArtifactSummary.parse((await api.get(path)).body);
    expect(read.external_action).toEqual({ ...action, available: true });
    const echoed = await api.patch(path, {
      external_action: read.external_action,
      name: 'Renamed',
    });
    expect(echoed.status).toBe(200);
    const row = await ctx.deps.db.db
      .selectFrom('artifacts')
      .select('external_action')
      .where('id', '=', artifact.id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.external_action as string)).toEqual(action);
    // A link or a webhook, never both, with or without `available`.
    const both = await api.patch(path, {
      external_action: { ...action, available: true, url: 'https://example.test/x' },
    });
    expect(both.status).toBe(400);
    const wrongType = await api.patch(path, { external_action: { ...action, available: 'yes' } });
    expect(wrongType.status).toBe(400);
  });
});
