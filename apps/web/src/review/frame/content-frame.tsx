import { RETURN_TO_REVIEW_KEYS } from '@pinwall/shared/protocol';
import { type CSSProperties, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../ui/cn.ts';
import { formatShortcut } from '../../ui/kbd.tsx';
import type { FrameBox } from './device.ts';
import { PointOverlay } from './point-overlay.tsx';
import { CONTENT_ALLOW, CONTENT_SANDBOX } from './sandbox.ts';
import type { FrameBridge, PickedAnchor, ViewerPin } from './use-frame-bridge.ts';

export { PointOverlay } from './point-overlay.tsx';

/** How long the return-to-review hint stays up each time focus enters the artifact. */
export const RETURN_HINT_MS = 3000;

/**
 * Names the shortcut back to the review controls, then hides so it does not keep covering the
 * artifact. Mounted while the artifact has focus, so each entry shows it again.
 */
function ReturnFocusHint() {
  const { t } = useTranslation();
  const [shown, setShown] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setShown(false), RETURN_HINT_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!shown) return null;
  return (
    <p
      role="status"
      className="pointer-events-none absolute right-2 bottom-2 max-w-[calc(100%-1rem)] rounded-md border border-border bg-surface px-2.5 py-1 text-fg-muted text-sm shadow-popover"
    >
      {t('web.shortcuts.returnFocus', { keys: formatShortcut(RETURN_TO_REVIEW_KEYS) })}
    </p>
  );
}

/**
 * The artifact in its sandboxed frame, sized and scaled by `box`. The wrapper
 * carries `data-annotator`; a thin bar runs along the top while a page loads;
 * when the page runs no annotator, the point overlay covers it, with its
 * comment-mode note shown unless `overlayNote` is false.
 */
export function ContentFrame({
  bridge,
  title,
  box,
  pins,
  mode,
  onPicked,
  onPinClicked,
  overlayNote = true,
  returnFocusHint = false,
  className,
}: {
  bridge: FrameBridge;
  title: string;
  box: FrameBox;
  pins: ViewerPin[];
  mode: 'browse' | 'comment';
  onPicked(p: PickedAnchor): void;
  onPinClicked(id: string): void;
  overlayNote?: boolean;
  returnFocusHint?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const frame = useRef<HTMLIFrameElement>(null);
  const [focused, setFocused] = useState(false);
  const frameRef = useCallback(
    (el: HTMLIFrameElement | null) => {
      frame.current = el;
      bridge.frameRef(el);
    },
    [bridge.frameRef],
  );
  useEffect(() => {
    if (!returnFocusHint) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () =>
      setFocused(frame.current !== null && document.activeElement === frame.current);
    // Window blur happens before the browser publishes the iframe as activeElement.
    const afterBlur = () => {
      clearTimeout(timer);
      timer = setTimeout(check, 0);
    };
    check();
    window.addEventListener('blur', afterBlur);
    window.addEventListener('focus', check);
    document.addEventListener('focusin', check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('blur', afterBlur);
      window.removeEventListener('focus', check);
      document.removeEventListener('focusin', check);
    };
  }, [returnFocusHint]);
  const frameSize: CSSProperties = box.framed
    ? {
        width: box.width,
        height: box.height,
        transform: box.scale === 1 ? undefined : `scale(${box.scale})`,
      }
    : { width: '100%', height: '100%' };
  return (
    <div
      data-annotator={bridge.annotator}
      className={cn('relative overflow-hidden', !box.framed && 'size-full', className)}
      style={
        box.framed ? { width: box.width * box.scale, height: box.height * box.scale } : undefined
      }
    >
      {bridge.src === '' ? null : (
        <iframe
          ref={frameRef}
          title={title}
          src={bridge.src}
          sandbox={CONTENT_SANDBOX}
          allow={CONTENT_ALLOW}
          referrerPolicy="no-referrer"
          onLoad={bridge.onFrameLoad}
          className="block origin-top-left border-0"
          // The page takes its `prefers-color-scheme` from this, so it follows the browser, as on
          // its raw link. A page without dark styles that paints no background still gets a white
          // canvas: the browser paints one where the schemes of the page and the frame differ.
          style={{ ...frameSize, colorScheme: 'light dark', backgroundColor: 'Canvas' }}
        />
      )}
      {returnFocusHint && focused && bridge.annotator === 'ready' ? <ReturnFocusHint /> : null}
      {bridge.annotator === 'missing' ? (
        <PointOverlay
          box={box}
          page={bridge.topPage}
          pins={pins}
          mode={mode}
          onPicked={onPicked}
          onPinClicked={onPinClicked}
          note={overlayNote}
        />
      ) : null}
      {bridge.loading ? (
        <div
          role="progressbar"
          aria-label={t('web.frame.loading')}
          className="pointer-events-none absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-accent-soft"
        >
          <div className="h-full w-2/5 animate-indeterminate bg-accent motion-reduce:w-full motion-reduce:animate-none motion-reduce:opacity-40" />
        </div>
      ) : null}
    </div>
  );
}
