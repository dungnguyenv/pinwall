import {
  type InfiniteData,
  type QueryClient,
  skipToken,
  type UseInfiniteQueryResult,
  type UseQueryResult,
  useInfiniteQuery,
  useQuery,
} from '@tanstack/react-query';
import { type ApiError, api } from './client.ts';
import {
  ContentGrant,
  VersionCleanupExecuteResult,
  VersionCleanupPreview,
  VersionList,
  VersionSummary,
} from './dto.ts';
import { qk } from './keys.ts';

/** Versions per page of the version list. */
const VERSION_PAGE_SIZE = 50;
/** A review grant is renewed this long before it expires. */
const RENEW_BEFORE_EXPIRY_MS = 300_000;
/** The shortest wait between two renewals, so a grant about to expire is not asked for in a loop. */
const MIN_RENEW_INTERVAL_MS = 60_000;

/** The review page of an artifact: its newest version, or version `n` when given. */
export function reviewPath(artifactId: string, n?: number | null): string {
  const base = `/a/${encodeURIComponent(artifactId)}`;
  return n === undefined || n === null ? base : `${base}/v/${n}`;
}

/** The raw files of an artifact's newest version, or of version `n` when given. */
export function rawPath(artifactId: string, n?: number | null): string {
  return `${reviewPath(artifactId, n)}/raw`;
}

/** The standalone run page of an artifact's current HTML version. */
export function runPath(artifactId: string): string {
  return `${reviewPath(artifactId)}/run`;
}

function listVersions(artifactId: string, cursor: string | null): Promise<VersionList> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/versions`, {
    query: { limit: VERSION_PAGE_SIZE, cursor },
    schema: VersionList,
  });
}

/** The versions of an artifact, the newest first, 50 at a time. */
export function useVersions(
  artifactId: string,
): UseInfiniteQueryResult<InfiniteData<VersionList>, ApiError> {
  return useInfiniteQuery<
    VersionList,
    ApiError,
    InfiniteData<VersionList>,
    ReturnType<typeof qk.versions>,
    string | null
  >({
    queryKey: qk.versions(artifactId),
    queryFn: ({ pageParam }) => listVersions(artifactId, pageParam),
    initialPageParam: null,
    getNextPageParam: (last) => last.next_cursor,
  });
}

/** Version `n` of an artifact, as the server describes it. */
export function getVersion(artifactId: string, n: number): Promise<VersionSummary> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/versions/${n}`, {
    schema: VersionSummary,
  });
}

/**
 * Version `n` read on its own, for a version the version list does not hold
 * (it reads 50 at a time); idle while `n` is null. A number is never reused,
 * so what was read stays true and is not read again.
 */
export function useVersion(
  artifactId: string,
  n: number | null,
): UseQueryResult<VersionSummary, ApiError> {
  return useQuery<VersionSummary, ApiError>({
    queryKey: qk.version(artifactId, n),
    queryFn: n === null ? skipToken : () => getVersion(artifactId, n),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * A short-lived content URL for version `n`. `review` is what the review
 * frame loads (and counts as opening the artifact); `raw` serves the stored
 * files as they are.
 */
export function getPreview(
  artifactId: string,
  n: number,
  mode: 'review' | 'raw',
): Promise<ContentGrant> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/versions/${n}/preview`, {
    query: { mode },
    schema: ContentGrant,
  });
}

/**
 * The grant the review frame loads version `n` from; idle while `n` is null.
 * It never goes stale by itself and is asked for again five minutes before it
 * expires (at least a minute apart), so a tab left open for a day keeps a
 * working URL. The frame's address changes each time: the page that shows it
 * decides when to load the new one.
 */
export function useReviewGrant(
  artifactId: string,
  n: number | null,
): UseQueryResult<ContentGrant, ApiError> {
  return useQuery<ContentGrant, ApiError>({
    queryKey: qk.preview(artifactId, n, 'review'),
    queryFn: n === null ? skipToken : () => getPreview(artifactId, n, 'review'),
    staleTime: Number.POSITIVE_INFINITY,
    // A tab in the background keeps renewing too: it is the one left open for hours.
    refetchIntervalInBackground: true,
    refetchInterval: (query) => {
      const grant = query.state.data;
      return grant ? grantRenewDelay(grant.expires_at) : false;
    },
  });
}

/**
 * How long until a content grant that expires at `expiresAt` (epoch ms) is
 * asked for again: five minutes before it expires, and at least a minute from now.
 */
export function grantRenewDelay(expiresAt: number, now: number = Date.now()): number {
  return Math.max(MIN_RENEW_INTERVAL_MS, expiresAt - now - RENEW_BEFORE_EXPIRY_MS);
}

/**
 * Restores version `n` as a new version on top of the one the caller saw
 * (`expectedVersionId`); a newer one fails with `version_conflict`.
 */
export function restoreVersion(
  artifactId: string,
  n: number,
  expectedVersionId: string,
): Promise<VersionSummary> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/versions/${n}/restore`, {
    method: 'POST',
    body: { expected_version_id: expectedVersionId },
    schema: VersionSummary,
  });
}

export function deleteVersion(artifactId: string, n: number): Promise<void> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/versions/${n}`, { method: 'DELETE' });
}

export function previewVersionCleanup(
  artifactId: string,
  body: {
    numbers?: number[];
    keep_recent?: number;
    allow_open_comments?: boolean;
    allow_pinned_shares?: boolean;
    limit?: number;
    cursor?: string;
  },
): Promise<VersionCleanupPreview> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/versions/cleanup-preview`, {
    method: 'POST',
    body,
    schema: VersionCleanupPreview,
  });
}

export function bulkDeleteVersions(
  artifactId: string,
  body: {
    numbers: number[];
    allow_open_comments: boolean;
    allow_pinned_shares: boolean;
    confirmation_token: string;
  },
): Promise<VersionCleanupExecuteResult> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/versions/bulk-delete`, {
    method: 'POST',
    body,
    schema: VersionCleanupExecuteResult,
  });
}

export function deleteArtifact(artifactId: string): Promise<void> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}`, { method: 'DELETE' });
}

/**
 * Reads again what a restored or deleted version changed: the artifact (its
 * current version), the version list, the threads, the share links and every artifact list. It
 * waits for the artifact and the versions, so a page that navigates next shows
 * the new current version at once instead of the old one for a moment.
 */
export async function refreshVersions(queryClient: QueryClient, artifactId: string): Promise<void> {
  void queryClient.invalidateQueries({ queryKey: qk.threads({ kind: 'artifact', artifactId }) });
  void queryClient.invalidateQueries({ queryKey: qk.shareLinks(artifactId) });
  void queryClient.invalidateQueries({ queryKey: qk.artifactLists });
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: qk.artifact(artifactId) }),
    queryClient.invalidateQueries({ queryKey: qk.versions(artifactId) }),
  ]);
}
