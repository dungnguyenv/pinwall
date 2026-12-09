import { ArtifactSummary } from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createSignedInUser } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { restClient } from '../helpers/rest.ts';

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
});
