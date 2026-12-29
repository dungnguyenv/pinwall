import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

/** How long a grouped call waits for the other events of its batch. */
export const GROUP_WAIT_MS = 250;

/**
 * Groups calls that come in a burst, such as the `version.deleted` events of one bulk deletion:
 * the first call starts a wait of `GROUP_WAIT_MS`, and `run` is called once at its end for every
 * call made meanwhile. Later calls do not extend the wait, so a long burst still runs now and
 * then, and always once after its last call. `run` may change on every render; the latest one is
 * called. Unmounting drops what is waiting.
 */
export function useGrouped(run: () => void): () => void {
  const latest = useRef(run);
  useLayoutEffect(() => {
    latest.current = run;
  });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    },
    [],
  );
  return useCallback(() => {
    if (timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      latest.current();
    }, GROUP_WAIT_MS);
  }, []);
}
