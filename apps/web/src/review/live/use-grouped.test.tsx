import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { GROUP_WAIT_MS, useGrouped } from './use-grouped.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test('a burst runs once, with the latest callback, and the next burst runs again', () => {
  const first = vi.fn();
  const latest = vi.fn();
  const { result, rerender } = renderHook(({ run }) => useGrouped(run), {
    initialProps: { run: first },
  });
  for (let i = 0; i < 100; i++) result.current();
  rerender({ run: latest });
  expect(latest).not.toHaveBeenCalled();
  vi.advanceTimersByTime(GROUP_WAIT_MS);
  expect(latest).toHaveBeenCalledTimes(1);
  expect(first).not.toHaveBeenCalled();

  result.current();
  vi.advanceTimersByTime(GROUP_WAIT_MS);
  expect(latest).toHaveBeenCalledTimes(2);
});

test('calls that keep coming do not put the run off, and the last one is always followed by a run', () => {
  const run = vi.fn();
  const { result } = renderHook(() => useGrouped(run));
  const step = GROUP_WAIT_MS / 2;
  // At 0, 1/2, 1 and 3/2 waits: the first two share a run, and so do the last two.
  for (let i = 0; i < 4; i++) {
    result.current();
    vi.advanceTimersByTime(step);
  }
  expect(run).toHaveBeenCalledTimes(2);
  result.current();
  vi.advanceTimersByTime(GROUP_WAIT_MS);
  expect(run).toHaveBeenCalledTimes(3);
});

test('unmounting drops a waiting run', () => {
  const run = vi.fn();
  const { result, unmount } = renderHook(() => useGrouped(run));
  result.current();
  unmount();
  vi.advanceTimersByTime(GROUP_WAIT_MS);
  expect(run).not.toHaveBeenCalled();
});
