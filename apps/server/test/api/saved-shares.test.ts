import { CommentThreadList, SavedShareList, ShareCommentCreated, ShareInfo } from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createShareLink, revokeShareLink } from '../../src/domain/shares.ts';
import { apiInit, createSignedInUser } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { sampleAnchor } from '../helpers/review.ts';

describe.each(dialects)('saved share links on %s', (dialect) => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestContext({ dialect, env: { PINWALL_VISIBILITY: 'personal' } });
  });
  afterEach(() => ctx.close());

  test('an account can save a share received outside its projects without gaining review access', async () => {
    const owner = await createSignedInUser(ctx);
    const reader = await createSignedInUser(ctx, { kind: 'oidc', name: 'Linh' });
    const other = await createSignedInUser(ctx, { kind: 'oidc' });
    const { artifact, version } = await publishFiles(ctx, owner.user, {
      'index.html': '<p>v1</p>',
    });
    const { token, row } = await createShareLink(ctx.deps, owner.user, artifact.id, {
      versionId: version.id,
      expiresAt: null,
      password: null,
      allowComments: true,
    });
    const call = (path: string, cookie?: string, method = 'GET', body?: unknown) =>
      ctx.request(`/api/v1${path}`, apiInit(ctx, { cookie, method, body }));
    const share = `/share/${token}`;
    const info = async (cookie?: string) =>
      ShareInfo.parse(await (await call(share, cookie)).json());
    const list = async (cookie: string) =>
      SavedShareList.parse(await (await call('/me/saved-shares', cookie)).json()).items;

    expect((await info()).viewer).toBeUndefined();
    expect((await info(owner.cookie)).viewer).toMatchObject({
      review_artifact_id: artifact.id,
    });
    expect((await info(reader.cookie)).viewer).toMatchObject({
      user_id: reader.user.id,
      review_artifact_id: null,
      saved: false,
    });
    expect((await call(`/artifacts/${artifact.id}`, reader.cookie)).status).toBe(404);
    expect((await call(`${share}/save`, undefined, 'PUT')).status).toBe(401);
    expect((await call(`${share}/save`, reader.cookie, 'PUT')).status).toBe(204);
    expect((await call(`${share}/save`, reader.cookie, 'PUT')).status).toBe(204);
    expect((await info(reader.cookie)).viewer?.saved).toBe(true);

    expect(await list(reader.cookie)).toEqual([
      expect.objectContaining({ id: row.id, url: expect.stringContaining(`/s/${token}`) }),
    ]);
    expect(await list(other.cookie)).toEqual([]);
    expect((await call(`/me/saved-shares/${row.id}`, other.cookie, 'DELETE')).status).toBe(204);
    expect(await list(reader.cookie)).toHaveLength(1);
    await revokeShareLink(ctx.deps, owner.user, row.id);
    expect((await call(share, reader.cookie)).status).toBe(410);
    expect(await list(reader.cookie)).toMatchObject([{ id: row.id, url: null }]);
    expect((await call(`/me/saved-shares/${row.id}`, reader.cookie, 'DELETE')).status).toBe(204);
    expect(await list(reader.cookie)).toEqual([]);
  });

  test('signed-in share readers can write and edit their own comments using the link', async () => {
    const owner = await createSignedInUser(ctx);
    const reader = await createSignedInUser(ctx, { kind: 'oidc', name: 'Linh' });
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>v1</p>' });
    const { token } = await createShareLink(ctx.deps, owner.user, artifact.id, {
      versionId: null,
      expiresAt: null,
      password: null,
      allowComments: true,
    });
    const path = `/api/v1/share/${token}/comments`;
    const created = await ctx.request(
      path,
      apiInit(ctx, {
        cookie: reader.cookie,
        body: { body: 'By my account', anchor: sampleAnchor() },
      }),
    );
    expect(created.status).toBe(201);
    const { thread } = ShareCommentCreated.parse(await created.json());
    expect(thread.author).toEqual({ type: 'member', user_id: reader.user.id, name: 'Linh' });

    const list = CommentThreadList.parse(await (await ctx.request(path)).json());
    expect(list.items[0]?.author).toEqual({ type: 'member', user_id: null, name: 'Linh' });
    const change = (cookie?: string) =>
      ctx.request(
        `${path}/${thread.id}`,
        apiInit(ctx, {
          method: 'PATCH',
          cookie,
          body: { body: 'Edited' },
        }),
      );
    expect((await change()).status).toBe(403);
    expect((await change(owner.cookie)).status).toBe(403);
    expect((await change(reader.cookie)).status).toBe(200);
  });
});
