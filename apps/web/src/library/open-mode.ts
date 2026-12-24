import { useCallback, useSyncExternalStore } from 'react';
import type { ArtifactSummary } from '../api/dto.ts';
import { reviewPath, runPath } from '../api/versions.ts';
import { readText, writePref } from '../lib/storage.ts';

export type ArtifactOpenMode = 'review' | 'standalone';

const KEY_PREFIX = 'pinwall:artifact-open-mode:';
const OPEN_MODES: readonly ArtifactOpenMode[] = ['review', 'standalone'];

/** Each person keeps a separate browser preference per artifact. */
export function artifactOpenModePrefKey(userId: string, artifactId: string): string {
  return `${KEY_PREFIX}${userId}:${artifactId}`;
}

/** Only HTML artifacts with a current version can open at `/a/:id/run`. */
export function canOpenStandalone(
  artifact: Pick<ArtifactSummary, 'kind' | 'current_version'>,
): boolean {
  return artifact.kind === 'html' && artifact.current_version !== null;
}

/**
 * In-memory fallback used only when localStorage rejects writes (e.g. Safari private mode
 * or blocked site data) so changing the mode in review still reflects on navigation back.
 */
const memoryPrefs = new Map<string, ArtifactOpenMode>();
const listeners = new Set<() => void>();
let revision = 0;

function emitChange(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
  // `event.key === null` occurs on `localStorage.clear()` in another tab.
  if (event.key === null || event.key.startsWith(KEY_PREFIX)) emitChange();
}

function onVisibilityChange(): void {
  if (document.visibilityState === 'visible') emitChange();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', emitChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', emitChange);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}

function getSnapshot(): number {
  return revision;
}

/**
 * Reads the stored open mode for `userId` and `artifactId`.
 * Returns `'review'` when signed out or when localStorage contains an unknown string.
 */
export function readArtifactOpenMode(
  userId: string | null | undefined,
  artifactId: string,
): ArtifactOpenMode {
  if (!userId) return 'review';
  const key = artifactOpenModePrefKey(userId, artifactId);
  const stored = readText(key, { max: 16 });
  if (stored !== null) {
    memoryPrefs.delete(key);
    return OPEN_MODES.find((mode) => mode === stored) ?? 'review';
  }
  return memoryPrefs.get(key) ?? 'review';
}

/** Persists `mode` for `userId` and `artifactId` in this browser and notifies subscribers. */
export function writeArtifactOpenMode(
  userId: string,
  artifactId: string,
  mode: ArtifactOpenMode,
): void {
  const key = artifactOpenModePrefKey(userId, artifactId);
  writePref(key, mode);
  if (readText(key, { max: 16 }) === mode) memoryPrefs.delete(key);
  else memoryPrefs.set(key, mode);
  emitChange();
}

/**
 * Effective open mode for `artifact`: non-HTML artifacts and artifacts with no current
 * version always resolve to `'review'` so library cards never point to an invalid `/run` URL.
 */
export function resolveArtifactOpenMode(
  userId: string | null | undefined,
  artifact: Pick<ArtifactSummary, 'id' | 'kind' | 'current_version'>,
): ArtifactOpenMode {
  if (!canOpenStandalone(artifact)) return 'review';
  return readArtifactOpenMode(userId, artifact.id);
}

/** Primary click target for an artifact in the library under `mode`. */
export function artifactPrimaryPath(
  artifact: Pick<ArtifactSummary, 'id' | 'kind' | 'current_version'>,
  mode: ArtifactOpenMode,
): string {
  return mode === 'standalone' && canOpenStandalone(artifact)
    ? runPath(artifact.id)
    : reviewPath(artifact.id);
}

/**
 * Subscribes a view to open-mode preference updates across this tab and other tabs,
 * sharing a single set of window/document listeners across all subscribers.
 */
export function useOpenModeSync(): number {
  return useSyncExternalStore(subscribe, getSnapshot);
}

/** Reads and updates the signed-in user's default open mode for one artifact. */
export function useArtifactOpenMode(
  userId: string,
  artifact: Pick<ArtifactSummary, 'id' | 'kind' | 'current_version'>,
): [ArtifactOpenMode, (mode: ArtifactOpenMode) => void] {
  useOpenModeSync();
  const mode = resolveArtifactOpenMode(userId, artifact);
  const setMode = useCallback(
    (next: ArtifactOpenMode) => {
      writeArtifactOpenMode(userId, artifact.id, next);
    },
    [userId, artifact.id],
  );
  return [mode, setMode];
}
