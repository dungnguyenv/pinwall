import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { fx } from '../test/fixtures.ts';
import {
  artifactOpenModePrefKey,
  artifactPrimaryPath,
  canOpenStandalone,
  readArtifactOpenMode,
  resolveArtifactOpenMode,
  useArtifactOpenMode,
  useOpenModeSync,
  writeArtifactOpenMode,
} from './open-mode.ts';

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

test('isolates default open mode by user and artifact', () => {
  const htmlA = fx.artifact({ id: 'art_1', kind: 'html' });
  const htmlB = fx.artifact({ id: 'art_2', kind: 'html' });

  expect(resolveArtifactOpenMode('usr_1', htmlA)).toBe('review');
  writeArtifactOpenMode('usr_1', 'art_1', 'standalone');

  expect(localStorage.getItem(artifactOpenModePrefKey('usr_1', 'art_1'))).toBe('standalone');
  expect(resolveArtifactOpenMode('usr_1', htmlA)).toBe('standalone');
  expect(resolveArtifactOpenMode('usr_1', htmlB)).toBe('review');
  expect(resolveArtifactOpenMode('usr_2', htmlA)).toBe('review');
  expect(resolveArtifactOpenMode(null, htmlA)).toBe('review');
});

test('keeps standalone preference across new HTML versions and ignores non-HTML or versionless artifacts', () => {
  writeArtifactOpenMode('usr_1', 'art_1', 'standalone');

  const htmlV2 = fx.artifact({
    id: 'art_1',
    kind: 'html',
    current_version: fx.version({ id: 'ver_2', number: 2 }),
  });
  expect(canOpenStandalone(htmlV2)).toBe(true);
  expect(resolveArtifactOpenMode('usr_1', htmlV2)).toBe('standalone');
  expect(artifactPrimaryPath(htmlV2, 'standalone')).toBe('/a/art_1/run');

  const markdown = fx.artifact({
    id: 'art_1',
    kind: 'markdown',
    current_version: fx.version({ entry_path: 'README.md' }),
  });
  expect(canOpenStandalone(markdown)).toBe(false);
  expect(resolveArtifactOpenMode('usr_1', markdown)).toBe('review');
  expect(artifactPrimaryPath(markdown, 'standalone')).toBe('/a/art_1');

  const noVersion = fx.artifact({ id: 'art_1', kind: 'html', current_version: null });
  expect(canOpenStandalone(noVersion)).toBe(false);
  expect(resolveArtifactOpenMode('usr_1', noVersion)).toBe('review');
  expect(artifactPrimaryPath(noVersion, 'standalone')).toBe('/a/art_1');
});

test('ignores unknown values in localStorage and survives throwing storage', () => {
  localStorage.setItem(artifactOpenModePrefKey('usr_1', 'art_1'), 'raw');
  expect(readArtifactOpenMode('usr_1', 'art_1')).toBe('review');

  const blocked = () => {
    throw new DOMException('Blocked', 'SecurityError');
  };
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);

  const html = fx.artifact({ id: 'art_blocked', kind: 'html' });
  const { result } = renderHook(() => useArtifactOpenMode('usr_blocked', html));
  expect(result.current[0]).toBe('review');
  act(() => result.current[1]('standalone'));
  expect(result.current[0]).toBe('standalone');
});

test('shares a single set of global listeners and syncs on storage, focus and visibility', () => {
  const addWindow = vi.spyOn(window, 'addEventListener');
  const removeWindow = vi.spyOn(window, 'removeEventListener');
  const addDoc = vi.spyOn(document, 'addEventListener');
  const removeDoc = vi.spyOn(document, 'removeEventListener');

  const html = fx.artifact({ id: 'art_sync', kind: 'html' });
  const h1 = renderHook(() => useArtifactOpenMode('usr_1', html));
  const h2 = renderHook(() => useOpenModeSync());
  const h3 = renderHook(() => useOpenModeSync());

  expect(addWindow.mock.calls.filter(([type]) => type === 'storage')).toHaveLength(1);
  expect(addWindow.mock.calls.filter(([type]) => type === 'focus')).toHaveLength(1);
  expect(addDoc.mock.calls.filter(([type]) => type === 'visibilitychange')).toHaveLength(1);

  // Simulate another tab updating localStorage and firing a storage event.
  const key = artifactOpenModePrefKey('usr_1', 'art_sync');
  localStorage.setItem(key, 'standalone');
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'standalone' }));
  });
  expect(h1.result.current[0]).toBe('standalone');

  // Simulate returning focus after another tab cleared or changed the value.
  localStorage.setItem(key, 'review');
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(h1.result.current[0]).toBe('review');

  h1.unmount();
  h2.unmount();
  expect(removeWindow.mock.calls.filter(([type]) => type === 'storage')).toHaveLength(0);

  h3.unmount();
  expect(removeWindow.mock.calls.filter(([type]) => type === 'storage')).toHaveLength(1);
  expect(removeWindow.mock.calls.filter(([type]) => type === 'focus')).toHaveLength(1);
  expect(removeDoc.mock.calls.filter(([type]) => type === 'visibilitychange')).toHaveLength(1);
});
