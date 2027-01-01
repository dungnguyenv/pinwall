/*
 * Text on the page that would be lost with it, because the browser would not keep it. The page
 * that holds it says so here, and what ends the session asks first, or waits.
 */

let holds: (() => boolean) | null = null;

/** `check` says, when asked, whether the page holds such text. Returns how to stop. */
export function watchText(check: () => boolean): () => void {
  holds = check;
  return () => {
    if (holds === check) holds = null;
  };
}

export function textAtRisk(): boolean {
  return holds?.() ?? false;
}
