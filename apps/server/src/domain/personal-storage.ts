import {
  type JsonValue,
  PERSONAL_STORAGE_MAX_BYTES_PER_ARTIFACT,
  PERSONAL_STORAGE_MAX_BYTES_PER_USER,
  PERSONAL_STORAGE_MAX_KEY_BYTES,
  PERSONAL_STORAGE_MAX_KEYS_PER_ARTIFACT,
  PERSONAL_STORAGE_MAX_VALUE_BYTES,
  type PersonalStorageClearResult,
  type PersonalStorageDeleteResult,
  type PersonalStorageGetResult,
  type PersonalStorageKeyList,
  type PersonalStorageSetResult,
  type PersonalStorageStatus,
  type UserPersonalStorageArtifact,
  type UserPersonalStorageSummary,
} from '@pinwall/shared';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { Db } from '../auth/passkeys.ts';
import type { DbDialect } from '../db/connect.ts';
import type { ArtifactRow, Database, UserRow } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { decodeCursor, encodeCursor } from '../lib/cursor.ts';
import { AppError, badRequest, conflict, forbidden, payloadTooLarge } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { getArtifact, holdArtifact } from './artifacts.ts';
import { holdProject, roleIn, scopeForUser, whereVisible } from './spaces.ts';
import { getCurrentVersion } from './versions.ts';

export interface PersonalStorageLimits {
  maxKeyBytes: number;
  maxValueBytes: number;
  maxKeysPerArtifact: number;
  maxBytesPerArtifact: number;
  maxBytesPerUser: number;
}

export const PERSONAL_STORAGE_LIMITS: PersonalStorageLimits = {
  maxKeyBytes: PERSONAL_STORAGE_MAX_KEY_BYTES,
  maxValueBytes: PERSONAL_STORAGE_MAX_VALUE_BYTES,
  maxKeysPerArtifact: PERSONAL_STORAGE_MAX_KEYS_PER_ARTIFACT,
  maxBytesPerArtifact: PERSONAL_STORAGE_MAX_BYTES_PER_ARTIFACT,
  maxBytesPerUser: PERSONAL_STORAGE_MAX_BYTES_PER_USER,
};

const KeyCursor = z.object({ k: z.string() });
const DEFAULT_KEYS_LIMIT = 100;
const MAX_KEYS_LIMIT = 200;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Matches any lone UTF-16 surrogate, which cannot be encoded as valid UTF-8. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isWellFormedString(text: string): boolean {
  return !LONE_SURROGATE.test(text);
}

/** Validates key UTF-8 length and well-formedness; throws 400 if invalid. */
function assertValidKey(key: string, limits: PersonalStorageLimits): number {
  if (key.length === 0 || key.includes('\u0000') || !isWellFormedString(key)) {
    throw badRequest(t('personalStorage.invalidKey'), { field: 'key' });
  }
  const bytes = utf8Bytes(key);
  if (bytes > limits.maxKeyBytes) {
    throw badRequest(t('personalStorage.keyTooLong', { max: limits.maxKeyBytes }), {
      field: 'key',
    });
  }
  return bytes;
}

/** Serializes a JSON value and enforces `maxValueBytes` (413 if too large). */
function serializeValue(
  value: JsonValue,
  limits: PersonalStorageLimits,
): { json: string; bytes: number } {
  const json = JSON.stringify(value);
  const bytes = utf8Bytes(json);
  if (bytes > limits.maxValueBytes) {
    throw payloadTooLarge(t('personalStorage.valueTooLarge', { max: limits.maxValueBytes }));
  }
  return { json, bytes };
}

/** Serializes concurrent personal-storage writes per user so quota and revision checks stay atomic. */
async function lockUser(
  trx: Transaction<Database>,
  dialect: DbDialect,
  userId: string,
): Promise<void> {
  if (dialect !== 'postgres') return;
  await trx
    .selectFrom('users')
    .select('id')
    .where('id', '=', userId)
    .forUpdate()
    .executeTakeFirst();
}

/**
 * Verifies inside an open transaction (in strict lock order: artifact -> project -> user -> grant)
 * that `user` still sees `artifactId`, that it is an HTML artifact, that `versionId` is its
 * current version, and that `user` has an active consent grant for that exact version.
 *
 * Locking order matches `deletion.ts`, `version-cleanup.ts` and `members.ts`:
 * - `holdArtifact` (FOR SHARE) serializes with version publish / deletion (`lockArtifact` FOR UPDATE).
 * - `holdProject` (FOR SHARE) + `roleIn` serializes with `removeMember` (`lockProject` FOR UPDATE).
 * - `lockUser` (FOR UPDATE on writes) or grant row FOR SHARE (on reads) serializes with
 *   `grantPersonalStorage`, `revokePersonalStorage` and `clearArtifactPersonalStorage`.
 */
async function assertAuthorizedCurrentHtmlInTrx(
  deps: AppDeps,
  trx: Transaction<Database>,
  dialect: DbDialect,
  user: UserRow,
  artifactId: string,
  versionId: string,
  o: { forWrite: boolean },
): Promise<{ artifact: ArtifactRow }> {
  const scope = scopeForUser(deps, user);
  const now = deps.clock.now();
  const artifact = await holdArtifact(trx, dialect, scope, artifactId, now);
  await holdProject(trx, dialect, deps.config.visibility, artifact.project_id);
  // Re-check membership after acquiring the project hold so a concurrent `removeMember` that
  // committed while waiting is observed on PostgreSQL READ COMMITTED.
  await roleIn(trx, scope, artifact.project_id);

  if (artifact.kind !== 'html') {
    throw forbidden(t('personalStorage.unsupported'), { reason: 'storage_unsupported' });
  }
  const current = await getCurrentVersion(trx, artifact);
  if (current.id !== versionId) {
    throw forbidden(t('personalStorage.notCurrentVersion'), { reason: 'not_current_version' });
  }
  if (o.forWrite) {
    await lockUser(trx, dialect, user.id);
  }
  const grant = await trx
    .selectFrom('artifact_storage_grants')
    .select('version_id')
    .where('user_id', '=', user.id)
    .where('artifact_id', '=', artifact.id)
    .$if(!o.forWrite && dialect === 'postgres', (qb) => qb.forShare())
    .executeTakeFirst();
  if (grant === undefined || grant.version_id !== current.id) {
    throw forbidden(t('personalStorage.notGranted'), { reason: 'storage_not_granted' });
  }
  return { artifact };
}

/** Reads consent and usage status for `artifact` inside `db` (a connection or open transaction). */
async function readPersonalStorageStatus(
  db: Db,
  user: UserRow,
  artifact: ArtifactRow,
  limits: PersonalStorageLimits,
): Promise<PersonalStorageStatus> {
  const current =
    artifact.current_version_id === null
      ? null
      : await db
          .selectFrom('versions')
          .select(['id', 'number'])
          .where('id', '=', artifact.current_version_id)
          .executeTakeFirst();
  const grant = await db
    .selectFrom('artifact_storage_grants')
    .leftJoin('versions', 'versions.id', 'artifact_storage_grants.version_id')
    .select([
      'artifact_storage_grants.version_id as version_id',
      'versions.number as version_number',
    ])
    .where('artifact_storage_grants.user_id', '=', user.id)
    .where('artifact_storage_grants.artifact_id', '=', artifact.id)
    .executeTakeFirst();
  const agg = await db
    .selectFrom('artifact_storage_entries')
    .select([
      sql<number>`count(*)`.as('entry_count'),
      sql<number>`coalesce(sum(byte_size), 0)`.as('used_bytes'),
    ])
    .where('user_id', '=', user.id)
    .where('artifact_id', '=', artifact.id)
    .executeTakeFirst();

  const supported = artifact.kind === 'html';
  const currentId = current?.id ?? null;
  const grantedId = grant?.version_id ?? null;

  return {
    artifact_id: artifact.id,
    supported,
    current_version_id: currentId,
    current_version_number: current?.number ?? null,
    granted_version_id: grantedId,
    granted_version_number: grant?.version_number ?? null,
    granted_for_current: supported && currentId !== null && grantedId === currentId,
    entry_count: Number(agg?.entry_count ?? 0),
    used_bytes: Number(agg?.used_bytes ?? 0),
    max_bytes: limits.maxBytesPerArtifact,
    max_keys: limits.maxKeysPerArtifact,
    max_value_bytes: limits.maxValueBytes,
  };
}

/**
 * Returns the signed-in user's personal storage consent and usage status on `artifactId`.
 */
export async function getPersonalStorageStatus(
  deps: AppDeps,
  user: UserRow,
  artifactId: string,
  limits: PersonalStorageLimits = PERSONAL_STORAGE_LIMITS,
): Promise<PersonalStorageStatus> {
  const { db } = deps.db;
  const scope = scopeForUser(deps, user);
  const artifact = await getArtifact(db, scope, artifactId, deps.clock.now());
  return readPersonalStorageStatus(db, user, artifact, limits);
}

/**
 * Records explicit user consent for `versionId` (must be the current version of an HTML artifact)
 * inside a locked transaction (artifact -> project -> user) so concurrent version publishes or
 * membership removals cannot leave a grant behind for an inaccessible project or stale version.
 */
export async function grantPersonalStorage(
  deps: AppDeps,
  user: UserRow,
  artifactId: string,
  versionId: string,
  limits: PersonalStorageLimits = PERSONAL_STORAGE_LIMITS,
): Promise<PersonalStorageStatus> {
  const { db, dialect } = deps.db;
  const scope = scopeForUser(deps, user);
  return db.transaction().execute(async (trx) => {
    const now = deps.clock.now();
    const artifact = await holdArtifact(trx, dialect, scope, artifactId, now);
    await holdProject(trx, dialect, deps.config.visibility, artifact.project_id);
    await roleIn(trx, scope, artifact.project_id);
    if (artifact.kind !== 'html') {
      throw forbidden(t('personalStorage.unsupported'), { reason: 'storage_unsupported' });
    }
    const current = await getCurrentVersion(trx, artifact);
    if (current.id !== versionId) {
      throw conflict(t('personalStorage.versionChanged'), { current_version_id: current.id });
    }
    await lockUser(trx, dialect, user.id);

    await trx
      .insertInto('artifact_storage_grants')
      .values({
        user_id: user.id,
        artifact_id: artifact.id,
        version_id: current.id,
        granted_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['user_id', 'artifact_id']).doUpdateSet({
          version_id: current.id,
          granted_at: now,
        }),
      )
      .execute();

    return readPersonalStorageStatus(trx, user, artifact, limits);
  });
}

/**
 * Revokes the signed-in user's personal storage consent for `artifactId`. Stored data stays
 * untouched until explicitly cleared. Works even if the user no longer sees the artifact so
 * they can always revoke lingering grants from Settings.
 */
export async function revokePersonalStorage(
  deps: AppDeps,
  user: UserRow,
  artifactId: string,
): Promise<void> {
  const { db, dialect } = deps.db;
  await db.transaction().execute(async (trx) => {
    await lockUser(trx, dialect, user.id);
    await trx
      .deleteFrom('artifact_storage_grants')
      .where('user_id', '=', user.id)
      .where('artifact_id', '=', artifactId)
      .execute();
  });
}

/**
 * Deletes all personal storage entries belonging to `user` for `artifactId` (never touching
 * other users' data). Works even if the artifact is no longer visible to `user`, so they can
 * always reclaim their own quota from Settings.
 */
export async function clearArtifactPersonalStorage(
  deps: AppDeps,
  user: UserRow,
  artifactId: string,
): Promise<PersonalStorageClearResult> {
  const { db, dialect } = deps.db;
  return db.transaction().execute(async (trx) => {
    await lockUser(trx, dialect, user.id);
    const agg = await trx
      .selectFrom('artifact_storage_entries')
      .select([
        sql<number>`count(*)`.as('cnt'),
        sql<number>`coalesce(sum(byte_size), 0)`.as('bytes'),
      ])
      .where('user_id', '=', user.id)
      .where('artifact_id', '=', artifactId)
      .executeTakeFirst();
    await trx
      .deleteFrom('artifact_storage_entries')
      .where('user_id', '=', user.id)
      .where('artifact_id', '=', artifactId)
      .execute();
    return {
      deleted_keys: Number(agg?.cnt ?? 0),
      freed_bytes: Number(agg?.bytes ?? 0),
    };
  });
}

/** Reads one key for `user` on the currently granted version of `artifactId`. */
export async function getPersonalStorageKey(
  deps: AppDeps,
  user: UserRow,
  artifactId: string,
  versionId: string,
  key: string,
  limits: PersonalStorageLimits = PERSONAL_STORAGE_LIMITS,
): Promise<PersonalStorageGetResult> {
  assertValidKey(key, limits);
  const { db, dialect } = deps.db;
  return db.transaction().execute(async (trx) => {
    const { artifact } = await assertAuthorizedCurrentHtmlInTrx(
      deps,
      trx,
      dialect,
      user,
      artifactId,
      versionId,
      { forWrite: false },
    );
    const row = await trx
      .selectFrom('artifact_storage_entries')
      .selectAll()
      .where('user_id', '=', user.id)
      .where('artifact_id', '=', artifact.id)
      .where('key', '=', key)
      .executeTakeFirst();
    if (row === undefined) return { found: false, key };
    return {
      found: true,
      key: row.key,
      value: JSON.parse(row.value_json) as JsonValue,
      revision: row.revision,
      byte_size: row.byte_size,
      updated_at: row.updated_at,
    };
  });
}

/** Lists keys in lexicographical order with optional case-sensitive literal prefix and cursor pagination. */
export async function listPersonalStorageKeys(
  deps: AppDeps,
  user: UserRow,
  artifactId: string,
  versionId: string,
  p: { prefix?: string; limit?: number; cursor?: string | null },
  limits: PersonalStorageLimits = PERSONAL_STORAGE_LIMITS,
): Promise<PersonalStorageKeyList> {
  if (
    p.prefix !== undefined &&
    (p.prefix.includes('\u0000') ||
      !isWellFormedString(p.prefix) ||
      utf8Bytes(p.prefix) > limits.maxKeyBytes)
  ) {
    throw badRequest(t('personalStorage.invalidKey'), { field: 'prefix' });
  }
  const limit = Math.min(Math.max(p.limit ?? DEFAULT_KEYS_LIMIT, 1), MAX_KEYS_LIMIT);
  const after = p.cursor != null ? decodeCursor(p.cursor, KeyCursor).k : null;
  const { db, dialect } = deps.db;

  return db.transaction().execute(async (trx) => {
    const { artifact } = await assertAuthorizedCurrentHtmlInTrx(
      deps,
      trx,
      dialect,
      user,
      artifactId,
      versionId,
      { forWrite: false },
    );

    let query = trx
      .selectFrom('artifact_storage_entries')
      .select(['key', 'revision', 'byte_size', 'updated_at'])
      .where('user_id', '=', user.id)
      .where('artifact_id', '=', artifact.id);
    if (p.prefix !== undefined && p.prefix.length > 0) {
      // `substr` + `=` matches by exact Unicode code points and is strictly case-sensitive with
      // no wildcard interpretation on both SQLite and PostgreSQL (unlike SQLite `LIKE`, which is
      // ASCII case-insensitive).
      const charLen = [...p.prefix].length;
      query = query.where(sql<boolean>`substr("key", 1, ${charLen}) = ${p.prefix}`);
    }
    if (after !== null) {
      query = query.where('key', '>', after);
    }
    const rows = await query
      .orderBy('key', 'asc')
      .limit(limit + 1)
      .execute();
    const items = rows.slice(0, limit).map((row) => ({
      key: row.key,
      revision: row.revision,
      byte_size: row.byte_size,
      updated_at: row.updated_at,
    }));
    const last = items.at(-1);
    const next_cursor =
      rows.length > limit && last !== undefined ? encodeCursor({ k: last.key }) : null;
    return { items, next_cursor };
  });
}

/**
 * Atomically writes or updates one key, enforcing authorization, optimistic revision check,
 * single-value size limit, per-(user, artifact) key and byte quotas, and per-user total byte quota.
 */
export async function setPersonalStorageKey(
  deps: AppDeps,
  user: UserRow,
  artifactId: string,
  versionId: string,
  input: { key: string; value: JsonValue; expectedRevision?: number },
  limits: PersonalStorageLimits = PERSONAL_STORAGE_LIMITS,
): Promise<PersonalStorageSetResult> {
  const keyBytes = assertValidKey(input.key, limits);
  const { json, bytes: valueBytes } = serializeValue(input.value, limits);
  const byteSize = keyBytes + valueBytes;
  const { db, dialect } = deps.db;

  return db.transaction().execute(async (trx) => {
    const now = deps.clock.now();
    const { artifact } = await assertAuthorizedCurrentHtmlInTrx(
      deps,
      trx,
      dialect,
      user,
      artifactId,
      versionId,
      { forWrite: true },
    );

    const existing = await trx
      .selectFrom('artifact_storage_entries')
      .select(['revision', 'byte_size'])
      .where('user_id', '=', user.id)
      .where('artifact_id', '=', artifact.id)
      .where('key', '=', input.key)
      .executeTakeFirst();

    const currentRevision = existing?.revision ?? 0;
    if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
      throw conflict(t('personalStorage.revisionConflict'), {
        current_revision: currentRevision,
      });
    }

    const artAgg = await trx
      .selectFrom('artifact_storage_entries')
      .select([
        sql<number>`count(*)`.as('cnt'),
        sql<number>`coalesce(sum(byte_size), 0)`.as('bytes'),
      ])
      .where('user_id', '=', user.id)
      .where('artifact_id', '=', artifact.id)
      .executeTakeFirst();
    const userAgg = await trx
      .selectFrom('artifact_storage_entries')
      .select(sql<number>`coalesce(sum(byte_size), 0)`.as('bytes'))
      .where('user_id', '=', user.id)
      .executeTakeFirst();

    const oldBytes = existing?.byte_size ?? 0;
    const nextArtKeys = Number(artAgg?.cnt ?? 0) + (existing === undefined ? 1 : 0);
    const nextArtBytes = Number(artAgg?.bytes ?? 0) - oldBytes + byteSize;
    const nextUserBytes = Number(userAgg?.bytes ?? 0) - oldBytes + byteSize;

    if (nextArtKeys > limits.maxKeysPerArtifact) {
      throw new AppError(
        'quota_exceeded',
        413,
        t('personalStorage.keysQuotaExceeded', { max: limits.maxKeysPerArtifact }),
      );
    }
    if (nextArtBytes > limits.maxBytesPerArtifact) {
      throw new AppError('quota_exceeded', 413, t('personalStorage.artifactQuotaExceeded'));
    }
    if (nextUserBytes > limits.maxBytesPerUser) {
      throw new AppError('quota_exceeded', 413, t('personalStorage.userQuotaExceeded'));
    }

    const nextRevision = currentRevision + 1;
    if (existing === undefined) {
      await trx
        .insertInto('artifact_storage_entries')
        .values({
          user_id: user.id,
          artifact_id: artifact.id,
          key: input.key,
          value_json: json,
          byte_size: byteSize,
          revision: nextRevision,
          updated_at: now,
        })
        .execute();
    } else {
      await trx
        .updateTable('artifact_storage_entries')
        .set({
          value_json: json,
          byte_size: byteSize,
          revision: nextRevision,
          updated_at: now,
        })
        .where('user_id', '=', user.id)
        .where('artifact_id', '=', artifact.id)
        .where('key', '=', input.key)
        .execute();
    }

    return {
      key: input.key,
      revision: nextRevision,
      byte_size: byteSize,
      updated_at: now,
    };
  });
}

/** Deletes one key for `user` on the currently granted version of `artifactId`. */
export async function deletePersonalStorageKey(
  deps: AppDeps,
  user: UserRow,
  artifactId: string,
  versionId: string,
  key: string,
  expectedRevision?: number,
  limits: PersonalStorageLimits = PERSONAL_STORAGE_LIMITS,
): Promise<PersonalStorageDeleteResult> {
  assertValidKey(key, limits);
  const { db, dialect } = deps.db;
  return db.transaction().execute(async (trx) => {
    const { artifact } = await assertAuthorizedCurrentHtmlInTrx(
      deps,
      trx,
      dialect,
      user,
      artifactId,
      versionId,
      { forWrite: true },
    );
    const existing = await trx
      .selectFrom('artifact_storage_entries')
      .select('revision')
      .where('user_id', '=', user.id)
      .where('artifact_id', '=', artifact.id)
      .where('key', '=', key)
      .executeTakeFirst();
    if (existing === undefined) {
      if (expectedRevision !== undefined) {
        throw conflict(t('personalStorage.revisionConflict'), { current_revision: 0 });
      }
      return { deleted: false };
    }
    if (expectedRevision !== undefined && expectedRevision !== existing.revision) {
      throw conflict(t('personalStorage.revisionConflict'), {
        current_revision: existing.revision,
      });
    }
    await trx
      .deleteFrom('artifact_storage_entries')
      .where('user_id', '=', user.id)
      .where('artifact_id', '=', artifact.id)
      .where('key', '=', key)
      .execute();
    return { deleted: true };
  });
}

/**
 * Lists every artifact where `user` holds stored data or an active storage grant, with per-artifact
 * and total quota usage for Settings. Artifacts the user can no longer view have their names and
 * project metadata redacted (`accessible: false`) while still allowing the user to clear their
 * own data and reclaim quota.
 */
export async function listUserPersonalStorage(
  deps: AppDeps,
  user: UserRow,
  limits: PersonalStorageLimits = PERSONAL_STORAGE_LIMITS,
): Promise<UserPersonalStorageSummary> {
  const { db } = deps.db;
  const scope = scopeForUser(deps, user);

  const [entryAggs, grants] = await Promise.all([
    db
      .selectFrom('artifact_storage_entries')
      .select([
        'artifact_id',
        sql<number>`count(*)`.as('entry_count'),
        sql<number>`coalesce(sum(byte_size), 0)`.as('used_bytes'),
        sql<number>`max(updated_at)`.as('updated_at'),
      ])
      .where('user_id', '=', user.id)
      .groupBy('artifact_id')
      .execute(),
    db
      .selectFrom('artifact_storage_grants')
      .leftJoin('versions', 'versions.id', 'artifact_storage_grants.version_id')
      .select([
        'artifact_storage_grants.artifact_id as artifact_id',
        'artifact_storage_grants.version_id as version_id',
        'artifact_storage_grants.granted_at as granted_at',
        'versions.number as version_number',
      ])
      .where('artifact_storage_grants.user_id', '=', user.id)
      .execute(),
  ]);

  const artifactIds = [
    ...new Set([...entryAggs.map((e) => e.artifact_id), ...grants.map((g) => g.artifact_id)]),
  ];
  if (artifactIds.length === 0) {
    return {
      total_bytes: 0,
      max_total_bytes: limits.maxBytesPerUser,
      total_keys: 0,
      artifact_count: 0,
      items: [],
    };
  }

  // Query only artifacts visible to `scope` so inaccessible artifacts never leak names or project info.
  const visibleRows = await whereVisible(
    db
      .selectFrom('artifacts')
      .innerJoin('projects', 'projects.id', 'artifacts.project_id')
      .leftJoin('versions', 'versions.id', 'artifacts.current_version_id')
      .select([
        'artifacts.id as id',
        'artifacts.name as name',
        'artifacts.kind as kind',
        'artifacts.project_id as project_id',
        'projects.name as project_name',
        'artifacts.current_version_id as current_version_id',
        'versions.number as current_version_number',
      ])
      .where('artifacts.id', 'in', artifactIds),
    scope,
    'artifacts.project_id',
  ).execute();
  const visibleMap = new Map(visibleRows.map((r) => [r.id, r]));
  const entryMap = new Map(entryAggs.map((e) => [e.artifact_id, e]));
  const grantMap = new Map(grants.map((g) => [g.artifact_id, g]));

  const items: UserPersonalStorageArtifact[] = artifactIds.map((artifactId) => {
    const vis = visibleMap.get(artifactId);
    const entry = entryMap.get(artifactId);
    const grant = grantMap.get(artifactId);
    const accessible = vis !== undefined;
    const currentId = accessible ? vis.current_version_id : null;
    const grantedId = grant?.version_id ?? null;
    return {
      artifact_id: artifactId,
      artifact_name: accessible ? vis.name : null,
      project_id: accessible ? vis.project_id : null,
      project_name: accessible ? vis.project_name : null,
      accessible,
      entry_count: Number(entry?.entry_count ?? 0),
      used_bytes: Number(entry?.used_bytes ?? 0),
      max_bytes: limits.maxBytesPerArtifact,
      updated_at:
        entry?.updated_at == null ? (grant?.granted_at ?? null) : Number(entry.updated_at),
      granted_version_id: grantedId,
      granted_version_number: accessible ? (grant?.version_number ?? null) : null,
      current_version_id: currentId,
      current_version_number: accessible ? (vis.current_version_number ?? null) : null,
      granted_for_current:
        accessible && vis.kind === 'html' && currentId !== null && grantedId === currentId,
    };
  });

  items.sort(
    (a, b) =>
      (b.updated_at ?? 0) - (a.updated_at ?? 0) || a.artifact_id.localeCompare(b.artifact_id),
  );

  const total_bytes = items.reduce((sum, i) => sum + i.used_bytes, 0);
  const total_keys = items.reduce((sum, i) => sum + i.entry_count, 0);

  return {
    total_bytes,
    max_total_bytes: limits.maxBytesPerUser,
    total_keys,
    artifact_count: items.length,
    items,
  };
}

/**
 * Revokes all personal storage grants for `userId` on artifacts of `projectId` inside the
 * transaction that removes their project membership.
 */
export async function revokeProjectPersonalStorageGrants(
  trx: Transaction<Database>,
  userId: string,
  projectId: string,
): Promise<void> {
  await trx
    .deleteFrom('artifact_storage_grants')
    .where('user_id', '=', userId)
    .where('artifact_id', 'in', (eb) =>
      eb.selectFrom('artifacts').select('id').where('project_id', '=', projectId),
    )
    .execute();
}

/**
 * Deletes all personal storage grants and entries belonging to `userId` (used during account space
 * purge).
 */
export async function clearAllUserPersonalStorage(db: Db, userId: string): Promise<void> {
  await db.deleteFrom('artifact_storage_grants').where('user_id', '=', userId).execute();
  await db.deleteFrom('artifact_storage_entries').where('user_id', '=', userId).execute();
}
