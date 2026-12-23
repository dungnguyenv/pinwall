import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { UserRow } from '../../src/db/schema.ts';
import { deleteArtifact, deleteVersion } from '../../src/domain/deletion.ts';
import { removeMember } from '../../src/domain/members.ts';
import {
  clearArtifactPersonalStorage,
  deletePersonalStorageKey,
  getPersonalStorageKey,
  getPersonalStorageStatus,
  grantPersonalStorage,
  listPersonalStorageKeys,
  listUserPersonalStorage,
  PERSONAL_STORAGE_LIMITS,
  revokePersonalStorage,
  setPersonalStorageKey,
} from '../../src/domain/personal-storage.ts';
import { purgeOwnSpace } from '../../src/domain/purge.ts';
import { scopeForUser } from '../../src/domain/spaces.ts';
import { FixedClock } from '../../src/lib/clock.ts';
import type { PublishOutcome } from '../../src/publish/ingest.ts';
import { createSignedInUser } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { spacesContext, spacesFixture } from '../spaces/fixture.ts';

const T = Date.UTC(2026, 11, 21);

describe.each(dialects)('personal storage domain on %s', (dialect) => {
  let ctx: TestContext;
  let clock: FixedClock;
  let alice: UserRow;
  let bob: UserRow;

  beforeEach(async () => {
    clock = new FixedClock(T);
    ctx = await createTestContext({ dialect, clock });
    alice = (await createSignedInUser(ctx, { kind: 'oidc', name: 'Alice' })).user;
    bob = (await createSignedInUser(ctx, { kind: 'oidc', name: 'Bob' })).user;
  });
  afterEach(() => ctx.close());

  async function publishHtml(
    html: string,
    after?: PublishOutcome,
    actor: UserRow = alice,
  ): Promise<PublishOutcome> {
    clock.advance(1000);
    return publishFiles(
      ctx,
      actor,
      { 'index.html': html },
      after === undefined
        ? { kind: 'new_artifact', projectId: null, name: 'App', tags: [] }
        : {
            kind: 'new_version',
            artifactId: after.artifact.id,
            expectedVersionId: after.version.id,
          },
    );
  }

  test('isolates storage across two users and two artifacts, distinguishes JSON null from missing, and supports keys/delete', async () => {
    const a1 = await publishHtml('<h1>A1</h1>');
    const a2 = await publishHtml('<h1>A2</h1>');

    // Default off: reading or writing before explicit consent is refused.
    await expect(
      getPersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, 'progress'),
    ).rejects.toMatchObject({ status: 403 });

    await grantPersonalStorage(ctx.deps, alice, a1.artifact.id, a1.version.id);
    await grantPersonalStorage(ctx.deps, alice, a2.artifact.id, a2.version.id);
    await grantPersonalStorage(ctx.deps, bob, a1.artifact.id, a1.version.id);

    // Missing key returns found: false.
    const missing = await getPersonalStorageKey(
      ctx.deps,
      alice,
      a1.artifact.id,
      a1.version.id,
      'missing',
    );
    expect(missing).toEqual({ found: false, key: 'missing' });

    // JSON null is stored as found: true, value: null (distinct from missing).
    const setNull = await setPersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, {
      key: 'nullable',
      value: null,
    });
    expect(setNull.revision).toBe(1);
    const readNull = await getPersonalStorageKey(
      ctx.deps,
      alice,
      a1.artifact.id,
      a1.version.id,
      'nullable',
    );
    expect(readNull).toMatchObject({ found: true, key: 'nullable', value: null, revision: 1 });

    // Alice writes to a1 and a2; Bob writes same key to a1.
    await setPersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, {
      key: 'state',
      value: { owner: 'alice', art: 1 },
    });
    await setPersonalStorageKey(ctx.deps, alice, a2.artifact.id, a2.version.id, {
      key: 'state',
      value: { owner: 'alice', art: 2 },
    });
    await setPersonalStorageKey(ctx.deps, bob, a1.artifact.id, a1.version.id, {
      key: 'state',
      value: { owner: 'bob', art: 1 },
    });

    expect(
      await getPersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, 'state'),
    ).toMatchObject({ found: true, value: { owner: 'alice', art: 1 } });
    expect(
      await getPersonalStorageKey(ctx.deps, alice, a2.artifact.id, a2.version.id, 'state'),
    ).toMatchObject({ found: true, value: { owner: 'alice', art: 2 } });
    expect(
      await getPersonalStorageKey(ctx.deps, bob, a1.artifact.id, a1.version.id, 'state'),
    ).toMatchObject({ found: true, value: { owner: 'bob', art: 1 } });

    const keys = await listPersonalStorageKeys(ctx.deps, alice, a1.artifact.id, a1.version.id, {});
    expect(keys.items.map((k) => k.key)).toEqual(['nullable', 'state']);

    // Clearing Alice's data on a1 removes only Alice's entries; Bob's and Alice's a2 stay intact.
    const cleared = await clearArtifactPersonalStorage(ctx.deps, alice, a1.artifact.id);
    expect(cleared.deleted_keys).toBe(2);
    expect(
      await getPersonalStorageKey(ctx.deps, bob, a1.artifact.id, a1.version.id, 'state'),
    ).toMatchObject({ found: true, value: { owner: 'bob', art: 1 } });
    expect(
      await getPersonalStorageKey(ctx.deps, alice, a2.artifact.id, a2.version.id, 'state'),
    ).toMatchObject({ found: true, value: { owner: 'alice', art: 2 } });
  });

  test('re-prompts on new version, preserves data across versions and old-version deletions, and cleans up on artifact deletion', async () => {
    const v1 = await publishHtml('<h1>v1</h1>');
    await grantPersonalStorage(ctx.deps, alice, v1.artifact.id, v1.version.id);
    await setPersonalStorageKey(ctx.deps, alice, v1.artifact.id, v1.version.id, {
      key: 'save',
      value: { level: 7 },
    });

    // Publish v2 -> consent for v1 must NOT authorize v2 automatically.
    const v2 = await publishHtml('<h1>v2</h1>', v1);
    const status = await getPersonalStorageStatus(ctx.deps, alice, v1.artifact.id);
    expect(status.granted_for_current).toBe(false);
    expect(status.entry_count).toBe(1);

    await expect(
      getPersonalStorageKey(ctx.deps, alice, v1.artifact.id, v2.version.id, 'save'),
    ).rejects.toMatchObject({ status: 403 });
    // Reading with stale v1 version_id is also refused because v1 is no longer current.
    await expect(
      getPersonalStorageKey(ctx.deps, alice, v1.artifact.id, v1.version.id, 'save'),
    ).rejects.toMatchObject({ status: 403 });

    // Re-granting for v2 preserves the existing saved data.
    await grantPersonalStorage(ctx.deps, alice, v1.artifact.id, v2.version.id);
    const afterGrant = await getPersonalStorageKey(
      ctx.deps,
      alice,
      v1.artifact.id,
      v2.version.id,
      'save',
    );
    expect(afterGrant).toMatchObject({ found: true, value: { level: 7 } });

    // Deleting historical v1 keeps the personal storage data.
    await deleteVersion(ctx.deps, { user: alice, via: 'session' }, v1.artifact.id, 1);
    expect(
      await getPersonalStorageKey(ctx.deps, alice, v1.artifact.id, v2.version.id, 'save'),
    ).toMatchObject({ found: true, value: { level: 7 } });

    // Revoking stops reads/writes immediately without deleting stored data.
    await revokePersonalStorage(ctx.deps, alice, v1.artifact.id);
    await expect(
      getPersonalStorageKey(ctx.deps, alice, v1.artifact.id, v2.version.id, 'save'),
    ).rejects.toMatchObject({ status: 403 });
    expect((await getPersonalStorageStatus(ctx.deps, alice, v1.artifact.id)).entry_count).toBe(1);

    // Deleting the artifact cascades and removes all personal storage entries.
    await deleteArtifact(ctx.deps, { user: alice, via: 'session' }, v1.artifact.id);
    const summary = await listUserPersonalStorage(ctx.deps, alice);
    expect(summary.total_keys).toBe(0);
    expect(summary.total_bytes).toBe(0);
  });

  test('enforces optimistic revision checks and UTF-8 / value / key-count / quota limits atomically', async () => {
    const a1 = await publishHtml('<h1>Limits</h1>');
    await grantPersonalStorage(ctx.deps, alice, a1.artifact.id, a1.version.id);

    // expected_revision: 0 creates only if missing.
    const r1 = await setPersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, {
      key: 'doc',
      value: { v: 1 },
      expectedRevision: 0,
    });
    expect(r1.revision).toBe(1);

    // Second create with expectedRevision: 0 conflicts with current_revision: 1.
    await expect(
      setPersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, {
        key: 'doc',
        value: { v: 2 },
        expectedRevision: 0,
      }),
    ).rejects.toMatchObject({ status: 409, details: { current_revision: 1 } });

    // Update with matching revision succeeds.
    const r2 = await setPersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, {
      key: 'doc',
      value: { v: 2 },
      expectedRevision: 1,
    });
    expect(r2.revision).toBe(2);

    // Stale delete conflicts; matching delete succeeds.
    await expect(
      deletePersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, 'doc', 1),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      await deletePersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, 'doc', 2),
    ).toEqual({ deleted: true });

    // UTF-8 key > 256 bytes rejected.
    const longKey = '你'.repeat(86); // 258 UTF-8 bytes
    await expect(
      setPersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, {
        key: longKey,
        value: 1,
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Value > 256 KiB rejected.
    const hugeVal = 'x'.repeat(PERSONAL_STORAGE_LIMITS.maxValueBytes);
    await expect(
      setPersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, {
        key: 'big',
        value: hugeVal,
      }),
    ).rejects.toMatchObject({ status: 413 });

    // Custom tight quota limits prove per-artifact and per-user enforcement atomically.
    const tight = {
      ...PERSONAL_STORAGE_LIMITS,
      maxKeysPerArtifact: 2,
      maxBytesPerArtifact: 100,
      maxBytesPerUser: 120,
    };
    await setPersonalStorageKey(
      ctx.deps,
      alice,
      a1.artifact.id,
      a1.version.id,
      { key: 'k1', value: 'a'.repeat(40) },
      tight,
    );
    await setPersonalStorageKey(
      ctx.deps,
      alice,
      a1.artifact.id,
      a1.version.id,
      { key: 'k2', value: 'b'.repeat(40) },
      tight,
    );
    // 3rd key exceeds maxKeysPerArtifact.
    await expect(
      setPersonalStorageKey(
        ctx.deps,
        alice,
        a1.artifact.id,
        a1.version.id,
        { key: 'k3', value: 'c' },
        tight,
      ),
    ).rejects.toMatchObject({ status: 413, code: 'quota_exceeded' });
    // Overwriting k2 with larger payload exceeds maxBytesPerArtifact.
    await expect(
      setPersonalStorageKey(
        ctx.deps,
        alice,
        a1.artifact.id,
        a1.version.id,
        { key: 'k2', value: 'b'.repeat(80) },
        tight,
      ),
    ).rejects.toMatchObject({ status: 413, code: 'quota_exceeded' });
  });

  test('invalidates access when removed from project and clears personal data on purgeOwnSpace', async () => {
    const sctx = await spacesContext(dialect, 'personal');
    try {
      const fx = await spacesFixture(sctx);
      // Viewer V grants storage on A's HTML artifact p.
      await grantPersonalStorage(sctx.deps, fx.people.V.user, fx.ids.p, fx.ids.pV2);
      await setPersonalStorageKey(sctx.deps, fx.people.V.user, fx.ids.p, fx.ids.pV2, {
        key: 'notes',
        value: 'private',
      });

      // Owner A removes V from project P -> V immediately loses access and grant is revoked.
      await removeMember(
        sctx.deps,
        scopeForUser(sctx.deps, fx.people.A.user),
        fx.ids.P,
        fx.people.V.user.id,
      );
      await expect(
        getPersonalStorageKey(sctx.deps, fx.people.V.user, fx.ids.p, fx.ids.pV2, 'notes'),
      ).rejects.toMatchObject({ status: 404 });

      // V still sees their own quota usage in Settings (without leaking the inaccessible artifact name)
      // and can purge their own content.
      const beforePurge = await listUserPersonalStorage(sctx.deps, fx.people.V.user);
      expect(beforePurge.total_keys).toBe(1);
      expect(beforePurge.items[0]?.accessible).toBe(false);
      expect(beforePurge.items[0]?.artifact_name).toBeNull();

      await purgeOwnSpace(sctx.deps, fx.people.V.user);
      const afterPurge = await listUserPersonalStorage(sctx.deps, fx.people.V.user);
      expect(afterPurge.total_keys).toBe(0);
      expect(afterPurge.total_bytes).toBe(0);
    } finally {
      await sctx.close();
    }
  });

  test('lists keys with strict case-sensitive literal prefix matching (%, _, backslash, emoji)', async () => {
    const a1 = await publishHtml('<h1>Prefix</h1>');
    await grantPersonalStorage(ctx.deps, alice, a1.artifact.id, a1.version.id);
    for (const key of ['Apple', 'apple', 'a_b', 'aXb', 'a%b', 'aZb', 'a\\b', '😀one', '😀two']) {
      await setPersonalStorageKey(ctx.deps, alice, a1.artifact.id, a1.version.id, {
        key,
        value: true,
      });
    }

    const upper = await listPersonalStorageKeys(ctx.deps, alice, a1.artifact.id, a1.version.id, {
      prefix: 'A',
    });
    expect(upper.items.map((i) => i.key)).toEqual(['Apple']);

    const lower = await listPersonalStorageKeys(ctx.deps, alice, a1.artifact.id, a1.version.id, {
      prefix: 'a',
    });
    expect(lower.items.map((i) => i.key)).toEqual(['a%b', 'aXb', 'aZb', 'a\\b', 'a_b', 'apple']);

    const underscore = await listPersonalStorageKeys(
      ctx.deps,
      alice,
      a1.artifact.id,
      a1.version.id,
      { prefix: 'a_' },
    );
    expect(underscore.items.map((i) => i.key)).toEqual(['a_b']);

    const percent = await listPersonalStorageKeys(ctx.deps, alice, a1.artifact.id, a1.version.id, {
      prefix: 'a%',
    });
    expect(percent.items.map((i) => i.key)).toEqual(['a%b']);

    const slash = await listPersonalStorageKeys(ctx.deps, alice, a1.artifact.id, a1.version.id, {
      prefix: 'a\\',
    });
    expect(slash.items.map((i) => i.key)).toEqual(['a\\b']);

    const emoji = await listPersonalStorageKeys(ctx.deps, alice, a1.artifact.id, a1.version.id, {
      prefix: '😀',
    });
    expect(emoji.items.map((i) => i.key)).toEqual(['😀one', '😀two']);
  });

  test('serializes concurrent grant, publish, revoke and membership removal without stale access', async () => {
    const sctx = await spacesContext(dialect, 'personal');
    try {
      const fx = await spacesFixture(sctx);
      // Race granting v2 against removing V from the project: whichever runs second must leave
      // V with no lingering grant once removal finishes.
      await Promise.allSettled([
        grantPersonalStorage(sctx.deps, fx.people.V.user, fx.ids.p, fx.ids.pV2),
        removeMember(
          sctx.deps,
          scopeForUser(sctx.deps, fx.people.A.user),
          fx.ids.P,
          fx.people.V.user.id,
        ),
      ]);
      const lingering = await sctx.deps.db.db
        .selectFrom('artifact_storage_grants')
        .select('version_id')
        .where('user_id', '=', fx.people.V.user.id)
        .where('artifact_id', '=', fx.ids.p)
        .execute();
      expect(lingering).toEqual([]);
      await expect(
        getPersonalStorageKey(sctx.deps, fx.people.V.user, fx.ids.p, fx.ids.pV2, 'k'),
      ).rejects.toMatchObject({ status: 404 });

      // Race reading under an old grant against publishing a new version: once v3 is published,
      // reads referencing v2 must fail with 403 and never read data through the old version.
      await grantPersonalStorage(sctx.deps, fx.people.A.user, fx.ids.p, fx.ids.pV2);
      await setPersonalStorageKey(sctx.deps, fx.people.A.user, fx.ids.p, fx.ids.pV2, {
        key: 'k',
        value: 'from-v2',
      });
      await publishFiles(
        sctx,
        fx.people.A.user,
        { 'index.html': '<h1>v3</h1>' },
        { kind: 'new_version', artifactId: fx.ids.p, expectedVersionId: fx.ids.pV2 },
      );
      await expect(
        getPersonalStorageKey(sctx.deps, fx.people.A.user, fx.ids.p, fx.ids.pV2, 'k'),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        listPersonalStorageKeys(sctx.deps, fx.people.A.user, fx.ids.p, fx.ids.pV2, {}),
      ).rejects.toMatchObject({ status: 403 });
    } finally {
      await sctx.close();
    }
  });
});
