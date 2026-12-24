import { useCallback, useSyncExternalStore } from 'react';
import type { ArtifactSummary } from '../api/dto.ts';
import { reviewPath, runPath } from '../api/versions.ts';
import { readText, writePref } from '../lib/storage.ts';
import { artifactFormat } from './artifact-format.tsx';

export type ArtifactOpenMode = 'review' | 'standalone';

export interface WriteOpenModeResult {
  /** True when written to browser storage; false when kept for this tab only. */
  persisted: boolean;
}

const KEY_PREFIX = 'pinwall:artifact-open-mode:';
const OPEN_MODES: readonly ArtifactOpenMode[] = ['review', 'standalone'];

/** Each person keeps a separate browser preference per artifact. */
export function artifactOpenModePrefKey(userId: string, artifactId: string): string {
  return `${KEY_PREFIX}${userId}:${artifactId}`;
}

/**
 * Only artifacts whose current version is a real HTML entry (`.html`/`.htm`) can open
 * standalone. The server stores non-Markdown files such as PDFs or CSVs with `kind: 'html'`,
 * so `entry_path` must also resolve to `'html'` via `artifactFormat`.
 */
export function canOpenStandalone(
  artifact: Pick<ArtifactSummary, 'kind' | 'current_version'>,
): boolean {
  return (
    artifact.kind === 'html' &&
    artifact.current_version !== null &&
    artifactFormat(artifact.current_version.entry_path) === 'html'
  );
}

/**
 * Session-only overrides kept only when `localStorage.setItem` fails (e.g. private mode or
 * `QuotaExceededError` while `getItem` still returns an older value). Updated only on writes
 * and cross-tab `storage` events; never mutated during render.
 */
const sessionOverrides = new Map<string, ArtifactOpenMode>();
const listeners = new Set<() => void>();
let revision = 0;

function emitChange(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
  // `event.key === null` occurs on `localStorage.clear()` in another tab.
  if (event.key === null) {
    sessionOverrides.clear();
    emitChange();
    return;
  }
  if (event.key.startsWith(KEY_PREFIX)) {
    sessionOverrides.delete(event.key);
    emitChange();
  }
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
 * Reads the effective stored open mode for `userId` and `artifactId` without mutating any state.
 * Returns `'review'` when signed out or when localStorage contains an unknown string.
 */
export function readArtifactOpenMode(
  userId: string | null | undefined,
  artifactId: string,
): ArtifactOpenMode {
  if (!userId) return 'review';
  const key = artifactOpenModePrefKey(userId, artifactId);
  const override = sessionOverrides.get(key);
  if (override !== undefined) return override;
  const stored = readText(key, { max: 16 });
  return OPEN_MODES.find((mode) => mode === stored) ?? 'review';
}

/**
 * Persists `mode` for `userId` and `artifactId` in browser storage when available, falling back
 * to a tab-local override when `localStorage.setItem` rejects the write, and notifies subscribers.
 */
export function writeArtifactOpenMode(
  userId: string,
  artifactId: string,
  mode: ArtifactOpenMode,
): WriteOpenModeResult {
  const key = artifactOpenModePrefKey(userId, artifactId);
  const persisted = writePref(key, mode);
  if (persisted) sessionOverrides.delete(key);
  else sessionOverrides.set(key, mode);
  emitChange();
  return { persisted };
}

/**
 * Effective open mode for `artifact`: non-HTML artifacts (including PDFs and other single files)
 * and artifacts with no current version always resolve to `'review'`.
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
): [ArtifactOpenMode, (mode: ArtifactOpenMode) => WriteOpenModeResult] {
  useOpenModeSync();
  const mode = resolveArtifactOpenMode(userId, artifact);
  const setMode = useCallback(
    (next: ArtifactOpenMode) => writeArtifactOpenMode(userId, artifact.id, next),
    [userId, artifact.id],
  );
  return [mode, setMode];
}
