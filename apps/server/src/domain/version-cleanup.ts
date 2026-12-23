import { createHash, createHmac } from 'node:crypto';
import {
  VERSION_CLEANUP_KEEP_MAX,
  VERSION_CLEANUP_MAX_TARGETS,
  type VersionCleanupExecuteResult,
  type VersionCleanupImpact,
  type VersionCleanupPreview,
  type VersionCleanupProtected,
  type VersionCleanupProtectReason,
  type VersionCleanupTarget,
} from '@pinwall/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import type { AuthContext } from '../app.ts';
import type { Db } from '../auth/passkeys.ts';
import type { ArtifactRow, VersionRow } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { deriveKey, safeEqual } from '../lib/crypto.ts';
import { decodeCursor, encodeCursor } from '../lib/cursor.ts';
import { badRequest, conflict, gone, notFound } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { getArtifact, lockArtifact } from './artifacts.ts';
import {
  assertCanDelete,
  blobsOf,
  canDelete,
  grantTombstones,
  releaseBlobs,
  shareLinkTombstone,
} from './deletion.ts';
import { ARTIFACT_TOPIC } from './search.ts';
import { holdProject, roleIn, scopeForUser, seesAll } from './spaces.ts';
import { addTombstones } from './tombstones.ts';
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
  artifactId: string;
  userId: string;
  currentVersionId: string;
  targetVersionIds: readonly string[];
  allowOpenComments: boolean;
  allowPinnedShares: boolean;
  impactDigest: string;
}

function confirmationKey(deps: AppDeps): Buffer {
  const { secretKey } = deps.config;
  // Triggerable only by a misconfigured test harness/server omitting PINWALL_SECRET_KEY.
  if (secretKey === null) {
    throw new Error('secretKey is required for version cleanup confirmation tokens');
  }
  return deriveKey(secretKey, CONFIRM_PURPOSE);
}

function signConfirmationToken(deps: AppDeps, payload: TokenPayload): string {
  const sortedIds = [...payload.targetVersionIds].sort();
  const body = JSON.stringify([
    CONFIRM_VERSION,
    payload.artifactId,
    payload.userId,
    payload.currentVersionId,
    sortedIds,
    payload.allowOpenComments ? 1 : 0,
    payload.allowPinnedShares ? 1 : 0,
    payload.impactDigest,
  ]);
  const mac = createHmac('sha256', confirmationKey(deps)).update(body).digest('base64url');
  return `${CONFIRM_VERSION}.${mac}`;
}

/** Deduplicates version numbers, preserving newest-first order and checking bounds. */
function normalizeNumbers(numbers: readonly number[]): number[] {
  const seen = new Set<number>();
  for (const n of numbers) {
    if (!Number.isSafeInteger(n) || n < 1) {
      throw badRequest(t('version.cleanup.badNumbers'), { field: 'numbers' });
    }
    seen.add(n);
  }
  if (seen.size === 0 || seen.size > VERSION_CLEANUP_MAX_TARGETS) {
    throw badRequest(t('version.cleanup.badNumbers'), { field: 'numbers' });
  }
  return [...seen].sort((a, b) => b - a);
}

interface ImpactSnapshot {
  /** Returns counts for a version id loaded into this snapshot; throws on an invariant violation. */
  countsFor(versionId: string): VersionImpactCounts;
  /**
   * Computes a deterministic SHA-256 fingerprint over every comment (roots, replies, bodies,
   * edit/resolve state) and pinned share link (effective active state at `now`) belonging to
   * `selectedVersionIds`. Never exposes comment bodies or share tokens outside the server.
   */
  digestFor(selectedVersionIds: readonly string[]): string;
}

function requireCounts(
  counts: ReadonlyMap<string, VersionImpactCounts>,
  versionId: string,
): VersionImpactCounts {
  const entry = counts.get(versionId);
  if (entry === undefined) {
    throw new Error(`Missing version cleanup impact counts for version ${versionId}`);
  }
  return entry;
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
  if (versionIds.length === 0) {
    return {
      countsFor: (id) => requireCounts(counts, id),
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
    const entry = requireCounts(counts, row.version_id);
    if (row.status === 'open') entry.openThreads += 1;
    else entry.resolvedThreads += 1;
  }

  // Only pinned share links (`version_id` is non-null). Follow-latest links (`version_id` is null)
  // are never matched by `IN (...)` and are never touched by historical version cleanup.
  const shareRows = await db
    .selectFrom('share_links')
    .select(['id', 'version_id', 'revoked_at', 'expires_at', 'allow_comments'])
    .where('version_id', 'in', [...versionIds])
    .orderBy('version_id', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const annotatedShares = shareRows.map((row) => {
    const versionId = row.version_id;
    if (versionId === null) {
      throw new Error(`Pinned share link query returned null version_id for share ${row.id}`);
    }
    const active = row.revoked_at === null && (row.expires_at === null || row.expires_at > now);
    const entry = requireCounts(counts, versionId);
    entry.totalPinnedShares += 1;
    if (active) entry.activePinnedShares += 1;
    return { row, versionId, active };
  });

  return {
    countsFor: (id) => requireCounts(counts, id),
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
      for (const { row, versionId, active } of annotatedShares) {
        if (!selected.has(versionId)) continue;
        hash.update(
          JSON.stringify([
            versionId,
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
    const numbers = normalizeNumbers(input.numbers);
    const rows = await db
      .selectFrom('versions')
      .selectAll()
      .where('artifact_id', '=', artifact.id)
      .where('number', 'in', numbers)
      .orderBy('number', 'desc')
      .execute();
    const byNumber = new Map(rows.map((r) => [r.number, r]));
    for (const n of numbers) {
      if (!byNumber.has(n)) {
        const issued = n <= artifact.latest_number;
        throw issued ? gone(t('version.gone')) : notFound(t('version.notFound'));
      }
    }
    return { candidates: rows, totalVersions, nextCursor: null };
  }

  if (
    !Number.isSafeInteger(input.keepRecent) ||
    input.keepRecent < 1 ||
    input.keepRecent > VERSION_CLEANUP_KEEP_MAX
  ) {
    throw badRequest(t('version.cleanup.badKeepRecent'), { field: 'keep_recent' });
  }
  const limit = Math.min(Math.max(input.limit ?? 50, 1), VERSION_CLEANUP_MAX_TARGETS);

  // Determine the cutoff by counting surviving versions (never assuming consecutive numbers).
  const kept = await db
    .selectFrom('versions')
    .select(['id', 'number'])
    .where('artifact_id', '=', artifact.id)
    .orderBy('number', 'desc')
    .limit(input.keepRecent)
    .execute();
  // Triggered when the artifact has <= `keepRecent` surviving versions (nothing older to prune).
  if (kept.length < input.keepRecent) {
    return { candidates: [], totalVersions, nextCursor: null };
  }
  const oldestKept = kept[kept.length - 1];
  if (oldestKept === undefined) {
    throw new Error('Expected at least one kept version when kept.length >= keepRecent >= 1');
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
  const { db } = deps.db;
  const now = deps.clock.now();
  const scope = scopeForUser(deps, auth.user);
  const artifact = await getArtifact(db, scope, artifactId, now);
  const current = await getCurrentVersion(db, artifact);
  const role = await roleIn(db, scope, artifact.project_id);

  const { candidates, totalVersions, nextCursor } = await selectCandidates(db, artifact, input);
  const candidateIds = candidates.map((v) => v.id);
  const [snapshot, publishers] = await Promise.all([
    loadImpactSnapshot(db, candidateIds, now),
    getPublishers(db, candidates),
  ]);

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
    artifactId: artifact.id,
    userId: auth.user.id,
    currentVersionId: current.id,
    targetVersionIds,
    allowOpenComments: input.allowOpenComments,
    allowPinnedShares: input.allowPinnedShares,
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
  const numbers = normalizeNumbers(input.numbers);
  const { db, dialect } = deps.db;
  const scope = scopeForUser(deps, auth.user);

  const outcome = await db.transaction().execute(async (trx) => {
    const now = deps.clock.now();
    const artifact =
      (await lockArtifact(trx, dialect, scope, artifactId)) ??
      (await getArtifact(trx, scope, artifactId, now));
    await holdProject(trx, dialect, deps.config.visibility, artifact.project_id);
    const current = await getCurrentVersion(trx, artifact);

    // Check artifact-level deletion permission up front in team mode, and per-version below in personal mode.
    if (seesAll(scope)) {
      await assertCanDelete(trx, scope, auth, artifact.project_id, artifact.created_by);
    }

    const rows = await trx
      .selectFrom('versions')
      .selectAll()
      .where('artifact_id', '=', artifact.id)
      .where('number', 'in', numbers)
      .orderBy('number', 'desc')
      .execute();

    // If any version disappeared between preview and execution, refuse as a stale preview conflict.
    if (rows.length !== numbers.length) {
      throw conflict(t('version.cleanup.stalePreview'));
    }

    // Never allow bulk cleanup to delete the current version or the last surviving version.
    if (rows.some((v) => v.id === current.id)) {
      throw conflict(t('version.cleanup.currentProtected'));
    }

    const totalRow = await trx
      .selectFrom('versions')
      .select(sql<number>`count(*)`.as('cnt'))
      .where('artifact_id', '=', artifact.id)
      .executeTakeFirstOrThrow();
    const totalVersions = Number(totalRow.cnt);
    if (totalVersions - rows.length < 1) {
      throw conflict(t('version.cleanup.currentProtected'));
    }

    // Personal mode checks every targeted version before deleting any of them.
    if (!seesAll(scope)) {
      for (const v of rows) {
        await assertCanDelete(trx, scope, auth, artifact.project_id, v.created_by);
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

    if (!input.allowOpenComments && openThreadCount > 0) {
      throw conflict(t('version.cleanup.protectedOpenComments'));
    }
    if (!input.allowPinnedShares && activePinnedShareCount > 0) {
      throw conflict(t('version.cleanup.protectedPinnedShares'));
    }

    const expectedToken = signConfirmationToken(deps, {
      artifactId: artifact.id,
      userId: auth.user.id,
      currentVersionId: current.id,
      targetVersionIds: targetIds,
      allowOpenComments: input.allowOpenComments,
      allowPinnedShares: input.allowPinnedShares,
      impactDigest: snapshot.digestFor(targetIds),
    });
    if (!safeEqual(input.confirmationToken, expectedToken)) {
      throw conflict(t('version.cleanup.stalePreview'));
    }

    const target = { versionIds: targetIds };
    const shas = await blobsOf(trx, target);
    // Only per-version share links (`version_id IN targetIds`); follow-latest links have NULL version_id.
    const perVersionLinks = await trx
      .selectFrom('share_links')
      .select('token_hash')
      .where('version_id', 'in', targetIds)
      .execute();
    await addTombstones(
      trx,
      [...(await grantTombstones(trx, target, now)), ...perVersionLinks.map(shareLinkTombstone)],
      now,
    );
    await trx.deleteFrom('versions').where('id', 'in', targetIds).execute();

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
