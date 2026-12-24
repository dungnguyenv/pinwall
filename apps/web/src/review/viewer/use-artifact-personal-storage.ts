import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import type { ArtifactSummary, ContentGrant, PersonalStorageStatus } from '../../api/dto.ts';
import { qk } from '../../api/keys.ts';
import {
  getPersonalStorageStatus,
  refreshPersonalStorage,
  usePersonalStorageStatus,
} from '../../api/personal-storage.ts';
import { type StorageBridge, useStorageBridge } from '../frame/use-storage-bridge.ts';

export interface ArtifactPersonalStorageOptions {
  artifact: ArtifactSummary;
  userId: string;
  /** The version number currently shown by the host, or null if none. */
  shownNumber: number | null;
  /** The review grant currently backing the host frame, or null before load. */
  heldGrant: { n: number; grant: ContentGrant } | null;
}

export interface ArtifactPersonalStorage {
  showingCurrent: boolean;
  alignedStatus: PersonalStorageStatus | undefined;
  bridge: StorageBridge;
  /** Aligned status when the host should render the trusted consent banner for the current version, else null. */
  consentBannerStatus: PersonalStorageStatus | null;
  /** True when the review menu should expose the Personal storage management item. */
  showMenuItem: boolean;
}

/**
 * Shared personal-storage host wiring for both the review viewer and the standalone run page:
 * status querying, strict `(artifactId, currentVersionId)` alignment, mutation refresh,
 * account-mismatch invalidation, and `useStorageBridge` binding.
 */
export function useArtifactPersonalStorage({
  artifact,
  userId,
  shownNumber,
  heldGrant,
}: ArtifactPersonalStorageOptions): ArtifactPersonalStorage {
  const queryClient = useQueryClient();
  const artifactId = artifact.id;
  const currentVersion = artifact.current_version;
  const isHtmlArtifact = artifact.kind === 'html';
  const showingCurrent =
    shownNumber !== null && currentVersion !== null && shownNumber === currentVersion.number;
  const activeCurrentVersionId =
    isHtmlArtifact && showingCurrent && heldGrant?.n === currentVersion.number
      ? currentVersion.id
      : null;
  const statusVersionId = isHtmlArtifact ? (currentVersion?.id ?? null) : null;

  const storageStatus = usePersonalStorageStatus(
    artifactId,
    userId,
    statusVersionId,
    isHtmlArtifact,
  );
  const loadStorageStatus = useCallback(
    () =>
      queryClient.fetchQuery({
        queryKey: qk.personalStorageStatus(artifactId, userId, statusVersionId),
        queryFn: () => getPersonalStorageStatus(userId, artifactId),
      }),
    [queryClient, artifactId, userId, statusVersionId],
  );
  const onStorageMutated = useCallback(
    () => refreshPersonalStorage(queryClient, artifactId),
    [queryClient, artifactId],
  );
  const onStorageAccountMismatch = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: qk.me }),
    [queryClient],
  );
  // Triggered while switching versions or refreshing after a publish, when cached status still
  // refers to an older current_version_id before the new version's status query settles.
  const alignedStatus =
    storageStatus.data !== undefined &&
    storageStatus.data.artifact_id === artifactId &&
    (statusVersionId === null || storageStatus.data.current_version_id === statusVersionId)
      ? storageStatus.data
      : undefined;

  const bridge = useStorageBridge({
    userId,
    artifactId,
    currentVersionId: activeCurrentVersionId,
    proof: activeCurrentVersionId !== null ? heldGrant?.grant.storage_proof : undefined,
    expiresAt: activeCurrentVersionId !== null ? heldGrant?.grant.expires_at : undefined,
    status: alignedStatus,
    loadStatus: loadStorageStatus,
    onMutated: onStorageMutated,
    onAccountMismatch: onStorageAccountMismatch,
  });

  const consentBannerStatus =
    bridge.consentPromptOpen &&
    alignedStatus !== undefined &&
    !alignedStatus.granted_for_current &&
    showingCurrent &&
    activeCurrentVersionId !== null
      ? alignedStatus
      : null;

  const showMenuItem =
    isHtmlArtifact &&
    alignedStatus !== undefined &&
    (alignedStatus.entry_count > 0 ||
      alignedStatus.granted_version_id !== null ||
      bridge.consentPromptOpen ||
      bridge.hasActivity);

  return {
    showingCurrent,
    alignedStatus,
    bridge,
    consentBannerStatus,
    showMenuItem,
  };
}
