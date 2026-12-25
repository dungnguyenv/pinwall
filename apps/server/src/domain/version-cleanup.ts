import { createHash, createHmac } from 'node:crypto';
import type {
  VersionCleanupExecuteResult,
  VersionCleanupImpact,
  VersionCleanupPreview,
  VersionCleanupProtected,
  VersionCleanupProtectReason,
  VersionCleanupTarget,
} from '@pinwall/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import type { AuthContext } from '../app.ts';
import type { Db } from '../auth/passkeys.ts';
import type { ArtifactRow, VersionRow } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { deriveKey, safeEqual } from '../lib/crypto.ts';
import { decodeCursor, encodeCursor } from '../lib/cursor.ts';
import { conflict, gone, notFound } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { getArtifact, lockArtifact } from './artifacts.ts';
import { assertDeleteAllowed, canDelete, releaseBlobs, removeVersions } from './deletion.ts';
import { ARTIFACT_TOPIC } from './search.ts';
import {
  holdRoleIn,
  type ProjectRole,
  roleIn,
  scopeForUser,
  seesAll,
  type ViewerScope,
} from './spaces.ts';
import { getCurrentVersion, getPublishers, publisherOf } from './versions.ts';

const CleanupCursor = z.object({ n: z.number().int() });

const CONFIRM_PURPOSE = 'version-cleanup-confirmation';
const CONFIRM_VERSION = 'vc1';

export type PreviewCleanupInput =
  | {
      mode: 'versions';
      numbers: readonly number[];
      allowOpenComments: boolean;
      allowPinnedShares: boolean;
    }
  | {
      mode: 'keep_recent';
      keepRecent: number;
      allowOpenComments: boolean;
      allowPinnedShares: boolean;
      limit?: number;
      cursor?: string | null;
    };

export interface ExecuteCleanupInput {
  numbers: readonly number[];
  allowOpenComments: boolean;
  allowPinnedShares: boolean;
  confirmationToken: string;
}

interface VersionImpactCounts {
  openThreads: number;
  resolvedThreads: number;
  activePinnedShares: number;
  totalPinnedShares: number;
}

interface TokenPayload {
  artifact: ArtifactRow;
  scope: ViewerScope;
  role: ProjectRole;
  totalVersions: number;
  uniqueBlobBytes: number;
  targetVersionIds: readonly string[];
  input: PreviewCleanupInput | ExecuteCleanupInput;
  impactDigest: string;
}

/** Both callers load targets newest first. Bind the surviving count as well as the high-water
 * mark: deleting v2 after previewing v1 with keep_recent=2 on [v3,v2,v1] leaves v3 current. */
function signConfirmationToken(deps: AppDeps, payload: TokenPayload): string {
  const { secretKey } = deps.config;
  // A SQLite test context built from loadConfig before ensureSecretKey can have a null secret.
  if (secretKey === null) throw new Error('Missing instance secret key');
  const { artifact, scope, input } = payload;
  const body = JSON.stringify([
    CONFIRM_VERSION,
    artifact.id,
    artifact.project_id,
    scope.user.id,
    scope.admin,
    payload.role,
    artifact.current_version_id,
    artifact.latest_number,
    payload.totalVersions,
    payload.uniqueBlobBytes,
    payload.targetVersionIds,
    input.allowOpenComments,
    input.allowPinnedShares,
    payload.impactDigest,
  ]);
  const mac = createHmac('sha256', deriveKey(secretKey, CONFIRM_PURPOSE))
    .update(body)
    .digest('base64url');
  return `${CONFIRM_VERSION}.${mac}`;
}

interface ImpactSnapshot {
  countsFor(versionId: string): VersionImpactCounts;
  /**
   * Computes a deterministic SHA-256 fingerprint over every comment (roots, replies, bodies,
   * edit/resolve state) and pinned share link (effective active state at `now`) belonging to
   * `selectedVersionIds`. Never exposes comment bodies or share tokens outside the server.
   */
  digestFor(selectedVersionIds: readonly string[]): string;
}

/**
 * Loads all comments (roots and replies) and pinned share links for `versionIds` in two queries,
 * producing both per-version counts and a deterministic impact fingerprint for any subset of those
 * versions.
 */
async function loadImpactSnapshot(
  db: Db,
  versionIds: readonly string[],
  now: number,
): Promise<ImpactSnapshot> {
  const counts = new Map<string, VersionImpactCounts>();
  for (const id of versionIds) {
    counts.set(id, {
      openThreads: 0,
      resolvedThreads: 0,
      activePinnedShares: 0,
      totalPinnedShares: 0,
    });
  }
  // `counts` is pre-populated for every id in `versionIds` and every query below filters by
  // `version_id IN (versionIds)`, so lookup for any member version id is always defined.
  const countsFor = (versionId: string): VersionImpactCounts =>
    counts.get(versionId) as VersionImpactCounts;

  // keep_recent=3 on a two-version artifact has no candidates for the IN clauses.
  if (versionIds.length === 0) {
    return {
      countsFor,
      digestFor: () => createHash('sha256').update('empty').digest('base64url'),
    };
  }

  const commentRows = await db
    .selectFrom('comments')
    .select([
      'id',
      'version_id',
      'parent_id',
      'status',
      'updated_at',
      'edited_at',
      'resolved_at',
      'resolved_by',
      'resolved_in_version_id',
      'body',
    ])
    .where('version_id', 'in', [...versionIds])
    .orderBy('version_id', 'asc')
    .orderBy('id', 'asc')
    .execute();

  for (const row of commentRows) {
    // Only thread roots (`parent_id === null`) contribute to open/resolved thread counts; replies
    // are still hashed into `digestFor` below.
    if (row.parent_id !== null) continue;
    const entry = countsFor(row.version_id);
    if (row.status === 'open') entry.openThreads += 1;
    else entry.resolvedThreads += 1;
  }

  // Only pinned share links (`version_id` is non-null). Follow-latest links (`version_id` is null)
  // never match `IN (non-null ids)` and are never touched by historical version cleanup.
  const shareRows = await db
    .selectFrom('share_links')
    .select(['id', 'version_id', 'revoked_at', 'expires_at', 'allow_comments'])
    .where('version_id', 'in', [...versionIds])
    .$narrowType<{ version_id: string }>()
    .orderBy('version_id', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const annotatedShares = shareRows.map((row) => {
    const active = row.revoked_at === null && (row.expires_at === null || row.expires_at > now);
    const entry = countsFor(row.version_id);
    entry.totalPinnedShares += 1;
    if (active) entry.activePinnedShares += 1;
    return { row, active };
  });

  return {
    countsFor,
    digestFor(selectedVersionIds: readonly string[]): string {
      const selected = new Set(selectedVersionIds);
      const hash = createHash('sha256');
      hash.update('c:');
      for (const row of commentRows) {
        if (!selected.has(row.version_id)) continue;
        hash.update(
          JSON.stringify([
            row.version_id,
            row.id,
            row.parent_id,
            row.status,
            row.updated_at,
            row.edited_at,
            row.resolved_at,
            row.resolved_by,
            row.resolved_in_version_id,
            row.body,
          ]),
        );
        hash.update('\n');
      }
      hash.update('s:');
      for (const { row, active } of annotatedShares) {
        if (!selected.has(row.version_id)) continue;
        hash.update(
          JSON.stringify([
            row.version_id,
            row.id,
            row.revoked_at,
            row.expires_at,
            row.allow_comments,
            active ? 1 : 0,
          ]),
        );
        hash.update('\n');
      }
      return hash.digest('base64url');
    },
  };
}

/**
 * Total bytes of stored blobs referenced ONLY by `targetVersionIds` and no other surviving version.
 * Uses a single version-id-bounded subquery (at most `2 * VERSION_CLEANUP_MAX_TARGETS` bind
 * parameters) so versions with up to 10,000 files never exceed SQLite/Postgres parameter limits.
 */
async function computeUniqueBlobBytes(
  db: Db,
  targetVersionIds: readonly string[],
): Promise<number> {
  // Selecting only the current version leaves no targets for the IN clauses.
  if (targetVersionIds.length === 0) return 0;
  const ids = [...targetVersionIds];
  const targetShas = db
    .selectFrom('version_files')
    .select('sha256')
    .distinct()
    .where('version_id', 'in', ids)
    .as('target_shas');
  const row = await db
    .selectFrom(targetShas)
    .innerJoin('blobs', 'blobs.sha256', 'target_shas.sha256')
    .select(sql<number>`coalesce(sum(blobs.size), 0)`.as('bytes'))
    .where(({ exists, not, selectFrom }) =>
      not(
        exists(
          selectFrom('version_files as other_vf')
            .select(sql.lit(1).as('one'))
            .whereRef('other_vf.sha256', '=', 'target_shas.sha256')
            .where('other_vf.version_id', 'not in', ids),
        ),
      ),
    )
    .executeTakeFirstOrThrow();
  return Number(row.bytes);
}

/**
 * Loads the candidate versions for a preview: either explicit numbers (404/410 if missing/deleted)
 * or the surviving versions older than the newest `keepRecent` surviving versions, paginated by
 * version number descending.
 */
async function selectCandidates(
  db: Db,
  artifact: ArtifactRow,
  input: PreviewCleanupInput,
): Promise<{ candidates: VersionRow[]; totalVersions: number; nextCursor: string | null }> {
  const totalRow = await db
    .selectFrom('versions')
    .select(sql<number>`count(*)`.as('cnt'))
    .where('artifact_id', '=', artifact.id)
    .executeTakeFirstOrThrow();
  const totalVersions = Number(totalRow.cnt);

  if (input.mode === 'versions') {
    const numbers = [...new Set(input.numbers)];
    const rows = await db
      .selectFrom('versions')
      .selectAll()
      .where('artifact_id', '=', artifact.id)
      .where('number', 'in', numbers)
      .orderBy('number', 'desc')
      .execute();
    // For [1, 3] on an artifact that only has v2, v1 is gone and v3 never existed.
    const byNumber = new Set(rows.map((r) => r.number));
    for (const n of numbers) {
      if (!byNumber.has(n)) {
        const issued = n <= artifact.latest_number;
        throw issued ? gone(t('version.gone')) : notFound(t('version.notFound'));
      }
    }
    return { candidates: rows, totalVersions, nextCursor: null };
  }

  const limit = input.limit ?? 50;

  // Determine the cutoff by counting surviving versions (never assuming consecutive numbers).
  // Undefined when fewer than `keepRecent` versions exist (e.g. 2 surviving versions with keepRecent=3).
  const oldestKept = await db
    .selectFrom('versions')
    .select('number')
    .where('artifact_id', '=', artifact.id)
    .orderBy('number', 'desc')
    .offset(input.keepRecent - 1)
    .limit(1)
    .executeTakeFirst();
  if (oldestKept === undefined) {
    return { candidates: [], totalVersions, nextCursor: null };
  }

  let query = db
    .selectFrom('versions')
    .selectAll()
    .where('artifact_id', '=', artifact.id)
    .where('number', '<', oldestKept.number);
  if (input.cursor != null) {
    const before = decodeCursor(input.cursor, CleanupCursor).n;
    query = query.where('number', '<', before);
  }
  const rows = await query
    .orderBy('number', 'desc')
    .limit(limit + 1)
    .execute();
  const candidates = rows.slice(0, limit);
  const last = candidates.at(-1);
  const nextCursor =
    rows.length > limit && last !== undefined ? encodeCursor({ n: last.number }) : null;
  return { candidates, totalVersions, nextCursor };
}

/**
 * Strictly read-only preview of deleting historical versions of `artifactId`.
 * Returns the deterministic target batch, protected versions and reasons, impact counts and
 * storage sizes, optional pagination cursor, and an HMAC `confirmation_token` bound to this exact
 * preview state for atomic execution.
 */
export async function previewVersionCleanup(
  deps: AppDeps,
  auth: AuthContext,
  artifactId: string,
  input: PreviewCleanupInput,
): Promise<VersionCleanupPreview> {
  const { db, dialect } = deps.db;
  // A concurrent publish must not split the count, cutoff and impact across different snapshots.
  const read = db.transaction().setAccessMode('read only');
  const snapshot = dialect === 'postgres' ? read.setIsolationLevel('repeatable read') : read;
  return snapshot.execute((trx) => previewIn(trx, deps, auth, artifactId, input));
}

async function previewIn(
  db: Db,
  deps: AppDeps,
  auth: AuthContext,
  artifactId: string,
  input: PreviewCleanupInput,
): Promise<VersionCleanupPreview> {
  const now = deps.clock.now();
  const scope = scopeForUser(deps, auth.user);
  const artifact = await getArtifact(db, scope, artifactId, now);
  const current = await getCurrentVersion(db, artifact);
  const role = await roleIn(db, scope, artifact.project_id);

  const { candidates, totalVersions, nextCursor } = await selectCandidates(db, artifact, input);
  const candidateIds = candidates.map((v) => v.id);
  const snapshot = await loadImpactSnapshot(db, candidateIds, now);
  const publishers = await getPublishers(db, candidates);

  const targets: VersionCleanupTarget[] = [];
  const protectedVersions: VersionCleanupProtected[] = [];
  const targetVersionIds: string[] = [];

  for (const v of candidates) {
    const c = snapshot.countsFor(v.id);
    const reasons: VersionCleanupProtectReason[] = [];
    if (v.id === current.id) reasons.push('current');
    const publishedBy = seesAll(scope) ? artifact.created_by : v.created_by;
    if (!canDelete(scope, role, auth, publishedBy)) reasons.push('forbidden');
    if (!input.allowOpenComments && c.openThreads > 0) reasons.push('open_comments');
    if (!input.allowPinnedShares && c.activePinnedShares > 0) reasons.push('pinned_shares');

    if (reasons.length > 0) {
      protectedVersions.push({
        id: v.id,
        number: v.number,
        title: v.title,
        created_at: v.created_at,
        reasons,
        open_thread_count: c.openThreads,
        active_pinned_share_count: c.activePinnedShares,
      });
      continue;
    }

    targetVersionIds.push(v.id);
    targets.push({
      id: v.id,
      number: v.number,
      title: v.title,
      created_at: v.created_at,
      file_count: v.file_count,
      total_bytes: v.total_bytes,
      open_thread_count: c.openThreads,
      resolved_thread_count: c.resolvedThreads,
      active_pinned_share_count: c.activePinnedShares,
      total_pinned_share_count: c.totalPinnedShares,
      publisher: publisherOf(publishers, v),
    });
  }

  const uniqueBlobBytes = await computeUniqueBlobBytes(db, targetVersionIds);
  const impact: VersionCleanupImpact = {
    version_count: targets.length,
    quota_bytes: targets.reduce((sum, item) => sum + item.total_bytes, 0),
    unique_blob_bytes: uniqueBlobBytes,
    open_thread_count: targets.reduce((sum, item) => sum + item.open_thread_count, 0),
    total_thread_count: targets.reduce(
      (sum, item) => sum + item.open_thread_count + item.resolved_thread_count,
      0,
    ),
    active_pinned_share_count: targets.reduce(
      (sum, item) => sum + item.active_pinned_share_count,
      0,
    ),
    total_pinned_share_count: targets.reduce((sum, item) => sum + item.total_pinned_share_count, 0),
  };

  const confirmationToken = signConfirmationToken(deps, {
    artifact,
    scope,
    role,
    totalVersions,
    uniqueBlobBytes,
    targetVersionIds,
    input,
    impactDigest: snapshot.digestFor(targetVersionIds),
  });

  return {
    artifact_id: artifact.id,
    current_version_id: current.id,
    current_version_number: current.number,
    total_versions: totalVersions,
    targets,
    protected: protectedVersions,
    impact,
    next_cursor: nextCursor,
    confirmation_token: confirmationToken,
  };
}

/**
 * Atomically deletes a previously previewed batch of historical versions inside one locked
 * transaction. Pre-checks the entire batch (existence, non-current, non-last, per-version
 * authorization, protection flags, and confirmation token matching current state and impact)
 * before deleting any row, so concurrent publishes, new comments/shares, revocations or partial
 * permission failures never partially delete versions.
 */
export async function executeVersionCleanup(
  deps: AppDeps,
  auth: AuthContext,
  artifactId: string,
  input: ExecuteCleanupInput,
): Promise<VersionCleanupExecuteResult> {
  const numbers = [...new Set(input.numbers)];
  const { db, dialect } = deps.db;
  const scope = scopeForUser(deps, auth.user);

  const outcome = await db.transaction().execute(async (trx) => {
    const artifact =
      (await lockArtifact(trx, dialect, scope, artifactId)) ??
      (await getArtifact(trx, scope, artifactId, deps.clock.now()));
    const role = await holdRoleIn(trx, dialect, scope, artifact.project_id);
    const now = deps.clock.now();
    const current = await getCurrentVersion(trx, artifact);
    if (seesAll(scope)) assertDeleteAllowed(scope, role, auth, artifact.created_by);

    const rows = await trx
      .selectFrom('versions')
      .selectAll()
      .where('artifact_id', '=', artifact.id)
      .where('number', 'in', numbers)
      .orderBy('number', 'desc')
      .execute();

    // A concurrent cleanup may already have deleted v1 from a batch of [1, 2].
    if (rows.length !== numbers.length) {
      throw conflict(t('version.cleanup.stalePreview'));
    }

    // A request including the current version (even when it is the only one) cannot proceed.
    if (rows.some((v) => v.id === current.id)) {
      throw conflict(t('version.cleanup.currentProtected'));
    }

    const totalRow = await trx
      .selectFrom('versions')
      .select(sql<number>`count(*)`.as('cnt'))
      .where('artifact_id', '=', artifact.id)
      .executeTakeFirstOrThrow();
    const totalVersions = Number(totalRow.cnt);

    // Personal mode checks every targeted version before deleting any of them.
    if (!seesAll(scope)) {
      for (const v of rows) {
        assertDeleteAllowed(scope, role, auth, v.created_by);
      }
    }

    const targetIds = rows.map((v) => v.id);
    const snapshot = await loadImpactSnapshot(trx, targetIds, now);
    let openThreadCount = 0;
    let activePinnedShareCount = 0;
    for (const id of targetIds) {
      const c = snapshot.countsFor(id);
      openThreadCount += c.openThreads;
      activePinnedShareCount += c.activePinnedShares;
    }

    // A reviewer may have opened a thread or pinned a new link after preview.
    if (!input.allowOpenComments && openThreadCount > 0) {
      throw conflict(t('version.cleanup.protectedOpenComments'));
    }
    if (!input.allowPinnedShares && activePinnedShareCount > 0) {
      throw conflict(t('version.cleanup.protectedPinnedShares'));
    }

    const expectedToken = signConfirmationToken(deps, {
      artifact,
      scope,
      role,
      totalVersions,
      uniqueBlobBytes: await computeUniqueBlobBytes(trx, targetIds),
      targetVersionIds: targetIds,
      input,
      impactDigest: snapshot.digestFor(targetIds),
    });
    // Even editing a reply without changing the thread count invalidates the preview.
    if (!safeEqual(input.confirmationToken, expectedToken)) {
      throw conflict(t('version.cleanup.stalePreview'));
    }

    const shas = await removeVersions(trx, targetIds, now);
    return {
      shas,
      deletedNumbers: rows.map((v) => v.number),
      quotaBytesFreed: rows.reduce((sum, v) => sum + v.total_bytes, 0),
      openThreadCount,
      activePinnedShareCount,
    };
  });

  await releaseBlobs(deps, outcome.shas);
  for (const number of outcome.deletedNumbers) {
    deps.events.publish(ARTIFACT_TOPIC(artifactId), {
      type: 'version.deleted',
      artifact_id: artifactId,
      number,
    });
  }

  return {
    deleted_numbers: outcome.deletedNumbers,
    deleted_count: outcome.deletedNumbers.length,
    quota_bytes_freed: outcome.quotaBytesFreed,
    open_thread_count: outcome.openThreadCount,
    active_pinned_share_count: outcome.activePinnedShareCount,
  };
}
