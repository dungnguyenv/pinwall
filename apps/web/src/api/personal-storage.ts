import { type QueryClient, skipToken, useQuery } from '@tanstack/react-query';
import { type ApiError, api } from './client.ts';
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

export function getPersonalStorageStatus(artifactId: string): Promise<PersonalStorageStatus> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/status`, {
    schema: PersonalStorageStatus,
  });
}

export function usePersonalStorageStatus(artifactId: string, enabled = true) {
  return useQuery<PersonalStorageStatus, ApiError>({
    queryKey: qk.personalStorageStatus(artifactId),
    queryFn: enabled ? () => getPersonalStorageStatus(artifactId) : skipToken,
  });
}

export function grantPersonalStorage(
  artifactId: string,
  versionId: string,
): Promise<PersonalStorageStatus> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/grant`, {
    method: 'POST',
    body: { version_id: versionId },
    schema: PersonalStorageStatus,
  });
}

export function revokePersonalStorage(artifactId: string): Promise<void> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/grant`, {
    method: 'DELETE',
  });
}

export function clearArtifactPersonalStorage(
  artifactId: string,
): Promise<PersonalStorageClearResult> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage`, {
    method: 'DELETE',
    schema: PersonalStorageClearResult,
  });
}

export function getPersonalStorageKey(artifactId: string, versionId: string, key: string) {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/get`, {
    method: 'POST',
    body: { version_id: versionId, key },
    schema: PersonalStorageGetResult,
  });
}

export function setPersonalStorageKey(
  artifactId: string,
  versionId: string,
  key: string,
  value: unknown,
  expectedRevision?: number,
) {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/set`, {
    method: 'POST',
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
  artifactId: string,
  versionId: string,
  key: string,
  expectedRevision?: number,
) {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/delete`, {
    method: 'POST',
    body: {
      version_id: versionId,
      key,
      ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
    },
    schema: PersonalStorageDeleteResult,
  });
}

export function listPersonalStorageKeys(
  artifactId: string,
  versionId: string,
  opts: { prefix?: string; limit?: number; cursor?: string } = {},
) {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/personal-storage/keys`, {
    query: {
      version_id: versionId,
      prefix: opts.prefix,
      limit: opts.limit,
      cursor: opts.cursor,
    },
    schema: PersonalStorageKeyList,
  });
}

export function getMyPersonalStorage(): Promise<UserPersonalStorageSummary> {
  return api('/me/personal-storage', {
    schema: UserPersonalStorageSummary,
  });
}

export function useMyPersonalStorage() {
  return useQuery<UserPersonalStorageSummary, ApiError>({
    queryKey: qk.myPersonalStorage,
    queryFn: getMyPersonalStorage,
    refetchOnMount: 'always',
  });
}

export function refreshPersonalStorage(queryClient: QueryClient, artifactId?: string): void {
  void queryClient.invalidateQueries({ queryKey: qk.myPersonalStorage });
  if (artifactId !== undefined) {
    void queryClient.invalidateQueries({ queryKey: qk.personalStorageStatus(artifactId) });
  }
}
