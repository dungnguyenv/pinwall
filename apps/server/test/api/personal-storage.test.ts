import {
  PERSONAL_STORAGE_USER_HEADER,
  PersonalStorageDeleteResult,
  PersonalStorageGetResult,
  PersonalStorageKeyList,
  PersonalStorageSetResult,
  PersonalStorageStatus,
  UserPersonalStorageSummary,
} from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { UserRow } from '../../src/db/schema.ts';
import { ARTIFACT_TOPIC } from '../../src/domain/search.ts';
import type { PinwallEvent } from '../../src/infra/index.ts';
import { FixedClock } from '../../src/lib/clock.ts';
import { apiInit, createSignedInUser, createUserToken } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { type Reply, restClient } from '../helpers/rest.ts';

function storageClient(ctx: TestContext, cookie: string, expectedUserId?: string) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<Reply<T>> {
    const init = apiInit(ctx, { method, body, cookie });
    const headers = new Headers(init.headers);
    if (expectedUserId !== undefined) {
      headers.set(PERSONAL_STORAGE_USER_HEADER, expectedUserId);
    }
    const res = await ctx.request(`/api/v1${path}`, { ...init, headers });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: (text === '' ? null : JSON.parse(text)) as T,
    };
  }
  return {
    get: <T = unknown>(path: string) => call<T>('GET', path),
    post: <T = unknown>(path: string, body?: unknown) => call<T>('POST', path, body ?? {}),
    del: <T = unknown>(path: string) => call<T>('DELETE', path),
  };
}

const T = Date.UTC(2026, 11, 21);

describe.each(dialects)('personal storage REST API on %s', (dialect) => {
  let ctx: TestContext;
  let clock: FixedClock;
  let alice: { user: UserRow; cookie: string };
  let api: ReturnType<typeof restClient>;
  let storageApi: ReturnType<typeof storageClient>;

  beforeEach(async () => {
    clock = new FixedClock(T);
    ctx = await createTestContext({ dialect, clock });
    alice = await createSignedInUser(ctx, { kind: 'oidc', name: 'Alice' });
    api = restClient(ctx, alice.cookie);
    storageApi = storageClient(ctx, alice.cookie, alice.user.id);
  });
  afterEach(() => ctx.close());

  test('requires browser session (refuses anonymous and bearer token), supports full CRUD, and never emits public events or search hits', async () => {
    const html = await publishFiles(
      ctx,
      alice.user,
      { 'index.html': '<h1>Interactive</h1>' },
      { kind: 'new_artifact', projectId: null, name: 'Quiz', tags: [] },
    );
    const md = await publishFiles(
      ctx,
      alice.user,
      { 'index.md': '# Doc' },
      { kind: 'new_artifact', projectId: null, name: 'Doc', tags: [] },
    );

    // Anonymous -> 401.
    const anon = await ctx.request(`/api/v1/artifacts/${html.artifact.id}/personal-storage/status`);
    expect(anon.status).toBe(401);

    // Bearer API token -> 403 session required.
    const token = await createUserToken(ctx, alice.user.id);
    const bearerRes = await ctx.request(
      `/api/v1/artifacts/${html.artifact.id}/personal-storage/status`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(bearerRes.status).toBe(403);

    // Markdown artifact reports supported: false and refuses grant.
    const mdStatus = await storageApi.get(`/artifacts/${md.artifact.id}/personal-storage/status`);
    expect(mdStatus.status).toBe(200);
    expect(PersonalStorageStatus.parse(mdStatus.body).supported).toBe(false);
    expect(
      (
        await storageApi.post(`/artifacts/${md.artifact.id}/personal-storage/grant`, {
          version_id: md.version.id,
        })
      ).status,
    ).toBe(403);

    const events: PinwallEvent[] = [];
    ctx.deps.events.subscribe(ARTIFACT_TOPIC(html.artifact.id), (e) => events.push(e));

    // Grant current version and exercise set / get / keys / delete / /me/personal-storage.
    const grantRes = await storageApi.post(
      `/artifacts/${html.artifact.id}/personal-storage/grant`,
      {
        version_id: html.version.id,
      },
    );
    expect(grantRes.status).toBe(200);
    expect(PersonalStorageStatus.parse(grantRes.body).granted_for_current).toBe(true);

    const setRes = await storageApi.post(`/artifacts/${html.artifact.id}/personal-storage/set`, {
      version_id: html.version.id,
      key: 'secret/key',
      value: { secretPhrase: 'unique-private-needle-98765' },
    });
    expect(setRes.status).toBe(200);
    expect(PersonalStorageSetResult.parse(setRes.body).revision).toBe(1);

    const getRes = await storageApi.post(`/artifacts/${html.artifact.id}/personal-storage/get`, {
      version_id: html.version.id,
      key: 'secret/key',
    });
    expect(getRes.status).toBe(200);
    expect(PersonalStorageGetResult.parse(getRes.body)).toMatchObject({
      found: true,
      key: 'secret/key',
      value: { secretPhrase: 'unique-private-needle-98765' },
      revision: 1,
    });

    const keysRes = await storageApi.get(
      `/artifacts/${html.artifact.id}/personal-storage/keys?version_id=${encodeURIComponent(html.version.id)}`,
    );
    expect(keysRes.status).toBe(200);
    expect(PersonalStorageKeyList.parse(keysRes.body).items.map((i) => i.key)).toEqual([
      'secret/key',
    ]);

    const meSummaryRes = await storageApi.get('/me/personal-storage');
    expect(meSummaryRes.status).toBe(200);
    const summary = UserPersonalStorageSummary.parse(meSummaryRes.body);
    expect(summary.total_keys).toBe(1);
    expect(summary.items[0]?.artifact_id).toBe(html.artifact.id);
    expect(summary.items[0]?.granted_for_current).toBe(true);

    // Private data never appears in search results or public live events.
    const searchRes = await api.get('/artifacts?q=unique-private-needle-98765');
    expect(searchRes.status).toBe(200);
    expect((searchRes.body as { items: unknown[] }).items).toEqual([]);
    expect(events).toEqual([]);

    const delRes = await storageApi.post(`/artifacts/${html.artifact.id}/personal-storage/delete`, {
      version_id: html.version.id,
      key: 'secret/key',
    });
    expect(delRes.status).toBe(200);
    expect(PersonalStorageDeleteResult.parse(delRes.body)).toEqual({ deleted: true });

    // Revoke grant.
    const revokeRes = await storageApi.del(`/artifacts/${html.artifact.id}/personal-storage/grant`);
    expect(revokeRes.status).toBe(204);
    expect(
      (
        await storageApi.post(`/artifacts/${html.artifact.id}/personal-storage/get`, {
          version_id: html.version.id,
          key: 'secret/key',
        })
      ).status,
    ).toBe(403);
  });

  test('enforces per-user write rate limit on personal storage writes', async () => {
    const html = await publishFiles(
      ctx,
      alice.user,
      { 'index.html': '<h1>Rate</h1>' },
      { kind: 'new_artifact', projectId: null, name: 'Rate', tags: [] },
    );
    await storageApi.post(`/artifacts/${html.artifact.id}/personal-storage/grant`, {
      version_id: html.version.id,
    });
    // Exhaust the 120 writes/min bucket.
    for (let i = 0; i < 120; i++) {
      const r = await storageApi.post(`/artifacts/${html.artifact.id}/personal-storage/set`, {
        version_id: html.version.id,
        key: 'counter',
        value: i,
      });
      expect(r.status).toBe(200);
    }
    const limited = await storageApi.post(`/artifacts/${html.artifact.id}/personal-storage/set`, {
      version_id: html.version.id,
      key: 'counter',
      value: 120,
    });
    expect(limited.status).toBe(429);
  });

  test('refuses personal storage endpoints when X-Pinwall-Expected-User is missing or disagrees with the active session', async () => {
    const bob = await createSignedInUser(ctx, { kind: 'oidc', name: 'Bob' });
    const html = await publishFiles(
      ctx,
      alice.user,
      { 'index.html': '<h1>Account Switch</h1>' },
      { kind: 'new_artifact', projectId: null, name: 'Switch', tags: [] },
    );
    await storageApi.post(`/artifacts/${html.artifact.id}/personal-storage/grant`, {
      version_id: html.version.id,
    });
    await storageApi.post(`/artifacts/${html.artifact.id}/personal-storage/set`, {
      version_id: html.version.id,
      key: 'k',
      value: 'alice-secret',
    });

    // Tab still thinks Bob is signed in, but browser cookie switched to Alice (or header omitted).
    const mismatched = storageClient(ctx, alice.cookie, bob.user.id);
    const missingHeader = storageClient(ctx, alice.cookie);

    for (const client of [mismatched, missingHeader]) {
      const checks = await Promise.all([
        client.get(`/artifacts/${html.artifact.id}/personal-storage/status`),
        client.post(`/artifacts/${html.artifact.id}/personal-storage/grant`, {
          version_id: html.version.id,
        }),
        client.del(`/artifacts/${html.artifact.id}/personal-storage/grant`),
        client.del(`/artifacts/${html.artifact.id}/personal-storage`),
        client.post(`/artifacts/${html.artifact.id}/personal-storage/get`, {
          version_id: html.version.id,
          key: 'k',
        }),
        client.post(`/artifacts/${html.artifact.id}/personal-storage/set`, {
          version_id: html.version.id,
          key: 'k',
          value: 'overwrite',
        }),
        client.post(`/artifacts/${html.artifact.id}/personal-storage/delete`, {
          version_id: html.version.id,
          key: 'k',
        }),
        client.get(
          `/artifacts/${html.artifact.id}/personal-storage/keys?version_id=${encodeURIComponent(html.version.id)}`,
        ),
        client.get('/me/personal-storage'),
      ]);
      for (const res of checks) {
        expect(res.status).toBe(403);
        expect(
          (res.body as { error?: { details?: { reason?: string } } }).error?.details?.reason,
        ).toBe('account_mismatch');
      }
    }

    // Alice's data and grant remain completely untouched.
    const stillThere = await storageApi.post(
      `/artifacts/${html.artifact.id}/personal-storage/get`,
      {
        version_id: html.version.id,
        key: 'k',
      },
    );
    expect(stillThere.status).toBe(200);
    expect(PersonalStorageGetResult.parse(stillThere.body)).toMatchObject({
      found: true,
      value: 'alice-secret',
    });
  });
});
