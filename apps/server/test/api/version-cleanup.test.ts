import { VersionCleanupExecuteResult, VersionCleanupPreview, VersionList } from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { UserRow } from '../../src/db/schema.ts';
import { FixedClock } from '../../src/lib/clock.ts';
import { newId } from '../../src/lib/ids.ts';
import type { PublishOutcome } from '../../src/publish/ingest.ts';
import { createSignedInUser } from '../helpers/auth.ts';
import { sha } from '../helpers/blobs.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { restClient } from '../helpers/rest.ts';

const T = Date.UTC(2026, 11, 20);

describe.each(dialects)('version cleanup REST API on %s', (dialect) => {
  let ctx: TestContext;
  let clock: FixedClock;
  let owner: { user: UserRow; cookie: string };
  let member: { user: UserRow; cookie: string };
  let api: ReturnType<typeof restClient>;
  let otherApi: ReturnType<typeof restClient>;

  beforeEach(async () => {
    clock = new FixedClock(T);
    ctx = await createTestContext({ dialect, clock });
    owner = await createSignedInUser(ctx, { kind: 'oidc', name: 'Linh' });
    member = await createSignedInUser(ctx, { kind: 'oidc', name: 'An' });
    api = restClient(ctx, owner.cookie);
    otherApi = restClient(ctx, member.cookie);
  });
  afterEach(() => ctx.close());

  async function publish(html: string, after?: PublishOutcome): Promise<PublishOutcome> {
    clock.advance(1000);
    return publishFiles(
      ctx,
      owner.user,
      { 'index.html': html },
      after === undefined
        ? { kind: 'new_artifact', projectId: null, name: 'Deck', tags: [] }
        : {
            kind: 'new_version',
            artifactId: after.artifact.id,
            expectedVersionId: after.version.id,
          },
    );
  }

  test('cleanup-preview and bulk-delete remove selected versions and leave single DELETE intact', async () => {
    const v1 = await publish('<h1>v1</h1>');
    const v2 = await publish('<h1>v2</h1>', v1);
    const v3 = await publish('<h1>v3</h1>', v2);
    const v4 = await publish('<h1>v4</h1>', v3);

    const previewRes = await api.post(`/artifacts/${v1.artifact.id}/versions/cleanup-preview`, {
      numbers: [1, 2],
    });
    expect(previewRes.status).toBe(200);
    const preview = VersionCleanupPreview.parse(previewRes.body);
    expect(preview.targets.map((t) => t.number)).toEqual([2, 1]);
    expect(preview.confirmation_token).toBeTruthy();

    // Non-publisher member is forbidden in team mode.
    const forbiddenExec = await otherApi.post(`/artifacts/${v1.artifact.id}/versions/bulk-delete`, {
      numbers: [1, 2],
      confirmation_token: preview.confirmation_token,
    });
    expect(forbiddenExec.status).toBe(403);

    const execRes = await api.post(`/artifacts/${v1.artifact.id}/versions/bulk-delete`, {
      numbers: [1, 2],
      confirmation_token: preview.confirmation_token,
    });
    expect(execRes.status).toBe(200);
    const executed = VersionCleanupExecuteResult.parse(execRes.body);
    expect(executed.deleted_numbers).toEqual([2, 1]);

    // Legacy single-version DELETE still deletes v3 cleanly.
    const singleDel = await api.del(`/artifacts/${v1.artifact.id}/versions/3`);
    expect(singleDel.status).toBe(204);

    const listRes = await api.get(`/artifacts/${v1.artifact.id}/versions`);
    expect(listRes.status).toBe(200);
    expect(VersionList.parse(listRes.body).items.map((v) => v.number)).toEqual([v4.version.number]);
  });

  test('rejects invalid input, current version deletion and stale preview after pinned share added', async () => {
    const v1 = await publish('<h1>v1</h1>');
    const v2 = await publish('<h1>v2</h1>', v1);

    // Neither numbers nor keep_recent -> 400.
    expect(
      (await api.post(`/artifacts/${v1.artifact.id}/versions/cleanup-preview`, {})).status,
    ).toBe(400);

    // Both numbers and keep_recent -> 400.
    expect(
      (
        await api.post(`/artifacts/${v1.artifact.id}/versions/cleanup-preview`, {
          numbers: [1],
          keep_recent: 1,
        })
      ).status,
    ).toBe(400);

    const previewRes = await api.post(`/artifacts/${v1.artifact.id}/versions/cleanup-preview`, {
      numbers: [1],
    });
    expect(previewRes.status).toBe(200);
    const preview = VersionCleanupPreview.parse(previewRes.body);

    // Add a pinned share link after preview -> bulk-delete must reject with 409.
    const shareId = newId('shr');
    await ctx.deps.db.db
      .insertInto('share_links')
      .values({
        id: shareId,
        artifact_id: v1.artifact.id,
        version_id: v1.version.id,
        token_hash: sha(`pinned ${shareId}`),
        password_hash: null,
        allow_comments: 0,
        expires_at: null,
        created_by: owner.user.id,
        created_at: clock.now(),
        last_used_at: null,
        revoked_at: null,
      })
      .execute();

    const stale = await api.post(`/artifacts/${v1.artifact.id}/versions/bulk-delete`, {
      numbers: [1],
      confirmation_token: preview.confirmation_token,
    });
    expect(stale.status).toBe(409);

    // Attempt to bulk-delete current version -> 409/400 refused.
    const curExec = await api.post(`/artifacts/${v1.artifact.id}/versions/bulk-delete`, {
      numbers: [v2.version.number],
      confirmation_token: preview.confirmation_token,
    });
    expect(curExec.status).toBe(409);
  });
});
