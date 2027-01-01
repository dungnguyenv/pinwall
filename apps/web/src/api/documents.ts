import { skipToken, type UseQueryResult, useQuery } from '@tanstack/react-query';
import { type ApiError, api, isApiError } from './client.ts';
import { PublishResult, type SaveDocumentRequest, VersionDocument } from './dto.ts';
import { qk } from './keys.ts';

/** How often a read the server is too busy for is asked for again before the page says so. */
const BUSY_RETRIES = 2;
/** The longest wait before one of those, whatever the server asks for. */
const BUSY_WAIT_MAX_MS = 10_000;

/** The entry page of version `n` as Markdown, with its line endings and byte order mark. */
export function getDocument(artifactId: string, n: number): Promise<VersionDocument> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/versions/${n}/document`, {
    schema: VersionDocument,
  });
}

/** How long the server asks to wait after a 429, in milliseconds. */
export function busyWait(error: unknown): number {
  const seconds = isApiError(error) ? error.details?.retry_after_seconds : undefined;
  return typeof seconds === 'number' ? Math.min(seconds * 1000, BUSY_WAIT_MAX_MS) : 1000;
}

/**
 * The document of version `n`; idle while `n` is null. A version never changes, so it is read
 * once, and not kept once the editor is closed: it can be megabytes. The server reads only a few
 * files at a time for one person, and their agent may be reading some: that passes, so it is
 * tried again before anyone hears of it.
 */
export function useDocument(
  artifactId: string,
  n: number | null,
): UseQueryResult<VersionDocument, ApiError> {
  return useQuery<VersionDocument, ApiError>({
    queryKey: qk.document(artifactId, n),
    queryFn: n === null ? skipToken : () => getDocument(artifactId, n),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    retry: (failures, error) =>
      failures < BUSY_RETRIES && (error.status === 429 || error.status > 499 || error.status === 0),
    retryDelay: (_failures, error) => busyWait(error),
  });
}

/**
 * Saves the document as a new version on top of `expected_version_id`; a newer one fails with
 * `version_conflict`. A session that ended is the caller's to handle: the page holds text that
 * is not saved yet, and must not go away.
 */
export function saveDocument(
  artifactId: string,
  body: SaveDocumentRequest,
): Promise<PublishResult> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/document`, {
    method: 'POST',
    body,
    schema: PublishResult,
    redirectOn401: false,
  });
}
