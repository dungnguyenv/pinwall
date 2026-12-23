import { PERSONAL_STORAGE_USER_HEADER } from '@pinwall/shared';
import { type QueryClient, skipToken, useQuery } from '@tanstack/react-query';
import { ApiError, api } from './client.ts';
import {
  PersonalStorageClearResult,
  PersonalStorageDeleteResult,
  PersonalStorageGetResult,
  PersonalStorageKeyList,
  PersonalStorageSetResult,
  PersonalStorageStatus,
  UserPersonalStorageSummary,
} from './dto.ts';
import { qk } from './keys.ts';

function userHeaders(userId: string): Record<string, string> {
  return { [PERSONAL_STORAGE_USER_HEADER]: userId };
}

/** True when the server rejected a personal-storage call because another tab switched accounts. */
export function isAccountMismatchError(err: unknown): boolean {
  return (
    err instanceof ApiError && err.status === 403 && err.details?.reason === 'account_mismatch'
  );
}

export function getPersonalStorageStatus(
  userId: string,
  artifactId: string,
): Promise<PersonalStorageStatus> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/status`, {
    headers: userHeaders(userId),
    schema: PersonalStorageStatus,
  });
}

export function usePersonalStorageStatus(
  artifactId: string,
  userId: string,
  versionId: string | null,
  enabled = true,
) {
  return useQuery<PersonalStorageStatus, ApiError>({
    queryKey: qk.personalStorageStatus(artifactId, userId, versionId),
    queryFn: enabled ? () => getPersonalStorageStatus(userId, artifactId) : skipToken,
  });
}

export function grantPersonalStorage(
  userId: string,
  artifactId: string,
  versionId: string,
): Promise<PersonalStorageStatus> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/grant`, {
    method: 'POST',
    headers: userHeaders(userId),
    body: { version_id: versionId },
    schema: PersonalStorageStatus,
  });
}

export function revokePersonalStorage(userId: string, artifactId: string): Promise<void> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/grant`, {
    method: 'DELETE',
    headers: userHeaders(userId),
  });
}

export function clearArtifactPersonalStorage(
  userId: string,
  artifactId: string,
): Promise<PersonalStorageClearResult> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage`, {
    method: 'DELETE',
    headers: userHeaders(userId),
    schema: PersonalStorageClearResult,
  });
}

export function getPersonalStorageKey(
  userId: string,
  artifactId: string,
  versionId: string,
  key: string,
) {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/get`, {
    method: 'POST',
    headers: userHeaders(userId),
    body: { version_id: versionId, key },
    schema: PersonalStorageGetResult,
  });
}

export function setPersonalStorageKey(
  userId: string,
  artifactId: string,
  versionId: string,
  key: string,
  value: unknown,
  expectedRevision?: number,
) {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/set`, {
    method: 'POST',
    headers: userHeaders(userId),
    body: {
      version_id: versionId,
      key,
      value,
      ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
    },
    schema: PersonalStorageSetResult,
  });
}

export function deletePersonalStorageKey(
  userId: string,
  artifactId: string,
  versionId: string,
  key: string,
  expectedRevision?: number,
) {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/delete`, {
    method: 'POST',
    headers: userHeaders(userId),
    body: {
      version_id: versionId,
      key,
      ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
    },
    schema: PersonalStorageDeleteResult,
  });
}

export function listPersonalStorageKeys(
  userId: string,
  artifactId: string,
  versionId: string,
  opts: { prefix?: string; limit?: number; cursor?: string } = {},
) {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/keys`, {
    headers: userHeaders(userId),
    query: {
      version_id: versionId,
      prefix: opts.prefix,
      limit: opts.limit,
      cursor: opts.cursor,
    },
    schema: PersonalStorageKeyList,
  });
}

export function getMyPersonalStorage(userId: string): Promise<UserPersonalStorageSummary> {
  return api('/me/personal-storage', {
    headers: userHeaders(userId),
    schema: UserPersonalStorageSummary,
  });
}

export function useMyPersonalStorage(userId: string | undefined) {
  return useQuery<UserPersonalStorageSummary, ApiError>({
    queryKey: userId === undefined ? qk.myPersonalStorageAll : qk.myPersonalStorage(userId),
    queryFn: userId === undefined ? skipToken : () => getMyPersonalStorage(userId),
    refetchOnMount: 'always',
  });
}

/**
 * Synchronously writes an authoritative `PersonalStorageStatus` returned by the server into the
 * cache slot for `(artifactId, userId, current_version_id)` so the viewer UI and bridge stay in
 * lockstep without waiting on an async refetch.
 */
export function setPersonalStorageStatusCache(
  queryClient: QueryClient,
  userId: string,
  status: PersonalStorageStatus,
): void {
  queryClient.setQueryData(
    qk.personalStorageStatus(status.artifact_id, userId, status.current_version_id),
    status,
  );
  void queryClient.invalidateQueries({ queryKey: qk.myPersonalStorageAll });
}

export function refreshPersonalStorage(queryClient: QueryClient, artifactId?: string): void {
  void queryClient.invalidateQueries({ queryKey: qk.myPersonalStorageAll });
  if (artifactId !== undefined) {
    void queryClient.invalidateQueries({ queryKey: qk.personalStorageStatusPrefix(artifactId) });
  }
}
