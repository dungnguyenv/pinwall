export const BOM = '\uFEFF';
/** The line endings Markdown knows. */
export const EOL = /\r\n?|\n/g;

/** `text` with every line ending as `\n`. */
export function toLf(text: string): string {
  return text.replace(EOL, '\n');
}

/** The line ending `text` uses most; `\n` when it has none. */
export function lineEndingOf(text: string): string {
  const counts = new Map<string, number>();
  for (const [ending] of text.matchAll(EOL)) counts.set(ending, (counts.get(ending) ?? 0) + 1);
  let best = '\n';
  for (const [ending, count] of counts) if (count > (counts.get(best) ?? 0)) best = ending;
  return best;
}

/** What a text box shows of `source`: no BOM, and `\n` line endings, the only ones it can hold. */
export function toEditable(source: string): string {
  return toLf(source.startsWith(BOM) ? source.slice(BOM.length) : source);
}

/**
 * `source` changed the way a text box changed `toEditable(source)` into `edited`. The BOM and the
 * line endings outside the change stay as they are; new lines get `ending`, by default the one the
 * file uses most.
 */
export function applyTextEdit(source: string, edited: string, ending?: string): string {
  const bom = source.startsWith(BOM) ? BOM : '';
  const text = source.slice(bom.length);
  const before = toLf(text);
  const after = toLf(edited);
  if (before === after) return source;
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < shorter - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail++;
  }

  const eol = ending ?? lineEndingOf(text);
  const result =
    text.slice(0, offsetIn(text, head)) +
    after.slice(head, after.length - tail).replaceAll('\n', eol) +
    text.slice(offsetIn(text, before.length - tail));
  // A lone CR kept beside a kept LF would read as one line ending; then all are written alike.
  return bom + (toLf(result) === after ? result : after.replaceAll('\n', eol));
}

/** Where position `at` of `toLf(text)` is in `text`. */
function offsetIn(text: string, at: number): number {
  let shift = 0;
  for (const match of text.matchAll(/\r\n/g)) {
    if (match.index - shift >= at) break;
    shift++;
  }
  return at + shift;
}

const encoder = new TextEncoder();

/** The size of `text` as the file it is saved as. */
export function byteLength(text: string): number {
  return encoder.encode(text).length;
}
