import { isTranslatable } from '@pinwall/shared/i18n/translatable';
import { readText, writeText } from './storage.ts';

/** A catalog of strings by key, as i18next reads it. */
export type Catalog = Readonly<Record<string, string>>;

/** English: bundled with the app, and what every other language shows for a string it lacks. */
export const SOURCE_LANGUAGE = 'en';

/** Whether `name` is a BCP 47 tag written the canonical way, such as `zh-CN` (not `zh-cn`). */
function isCanonicalTag(name: string): boolean {
  try {
    return Intl.getCanonicalLocales(name)[0] === name;
  } catch {
    return false;
  }
}

/*
 * Every translation beside en.json, found when the app is built: each becomes a chunk of its own
 * that loads only for someone who reads that language, so adding a language is adding its file.
 * English is not among them: i18n.ts imports it, so it is in the app from the start. (The build
 * resolves an exclusion against this folder, so it names en.json by the same path.)
 */
const found = import.meta.glob<unknown>(
  ['../../../../packages/shared/src/i18n/*.json', '!../../../../packages/shared/src/i18n/en.json'],
  { import: 'default' },
);

const loaders = new Map<string, () => Promise<unknown>>(
  Object.entries(found).flatMap(([path, load]) => {
    const tag = path.slice(path.lastIndexOf('/') + 1, -'.json'.length);
    return isCanonicalTag(tag) && tag !== SOURCE_LANGUAGE ? [[tag, load]] : [];
  }),
);

/**
 * Adds a catalog for `tag` as if its file sat beside en.json, until the returned function takes
 * it away. For tests: no translation ships yet, so they bring a fixture of their own.
 */
export function registerCatalog(tag: string, load: () => Promise<unknown>): () => void {
  loaders.set(tag, load);
  return () => {
    if (loaders.get(tag) === load) loaders.delete(tag);
  };
}

/** The languages the app can show: English first, then each translation by tag. */
export function availableLanguages(): string[] {
  return [SOURCE_LANGUAGE, ...[...loaders.keys()].sort()];
}

/**
 * The strings of `tag`'s catalog that the web app renders. Anything else in the file (a string
 * only the server shows, a value that is not text) is left out, as `pnpm i18n:check` asks. So is a
 * string of only white space: like an empty one, it is a translation not written yet, and English
 * shows instead of a blank.
 */
export async function loadCatalog(tag: string): Promise<Catalog> {
  const load = loaders.get(tag);
  if (!load) throw new Error(`No catalog for ${tag}`);
  const data = await load();
  if (typeof data !== 'object' || data === null) return {};
  return Object.fromEntries(
    Object.entries(data).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && entry[1].trim() !== '' && isTranslatable(entry[0]),
    ),
  );
}

/** A tag's language, script and region, with the likely ones filled in: `zh` is `zh-Hans-CN`. */
function likelySubtags(tag: string): { language: string; script: string; region: string } | null {
  try {
    const locale = new Intl.Locale(tag).maximize();
    return { language: locale.language, script: locale.script ?? '', region: locale.region ?? '' };
  } catch {
    return null;
  }
}

/** Whether `tag` names a region of its own, as `zh-CN` does and `en` does not. */
function namesRegion(tag: string): boolean {
  try {
    return new Intl.Locale(tag).region !== undefined;
  } catch {
    return false;
  }
}

/**
 * The language in `available` that best serves a reader who prefers `preferred`, most wanted
 * first, as `navigator.languages` lists them; undefined when none does. Each preference is tried in
 * turn, so someone who prefers German, then Chinese, gets Chinese ahead of English when there is
 * no German. A language serves a preference when both have the same language and script once
 * the likely ones are filled in: `zh`, `zh-CN` and `zh-Hans-CN` are all Simplified Chinese and get
 * `zh-Hans`, while `zh-TW`, Traditional Chinese, does not. Of several, the one for the same region
 * wins, then the one that names no region: `en-GB` gets `en`.
 */
export function matchLanguage(
  preferred: readonly string[],
  available: readonly string[],
): string | undefined {
  const candidates = available.flatMap((tag) => {
    const subtags = likelySubtags(tag);
    return subtags ? [{ tag, ...subtags }] : [];
  });
  for (const wanted of preferred) {
    const want = likelySubtags(wanted);
    if (!want) continue;
    const same = candidates.filter((c) => c.language === want.language && c.script === want.script);
    const best =
      same.find((c) => c.region === want.region) ??
      same.find((c) => !namesRegion(c.tag)) ??
      same[0];
    if (best) return best.tag;
  }
  return undefined;
}

/** The language the browser asks for, of those the app has; English when it has none of them. */
export function browserLanguage(): string {
  const preferred = navigator.languages?.length ? navigator.languages : [navigator.language];
  return matchLanguage(preferred, availableLanguages()) ?? SOURCE_LANGUAGE;
}

/** Where this browser keeps the person's choice. Absent: follow the browser. */
const CHOICE_KEY = 'pinwall:language';
/** Longer than any tag a catalog has; a longer stored value is not one the app wrote. */
const MAX_TAG = 64;

/** The language the person chose in this browser, while the app still has it; else null. */
export function storedLanguage(): string | null {
  const stored = readText(CHOICE_KEY, { max: MAX_TAG });
  return stored !== null && availableLanguages().includes(stored) ? stored : null;
}

/** Keeps `tag` as this browser's choice; null goes back to following the browser. */
export function storeLanguage(tag: string | null): void {
  writeText(CHOICE_KEY, tag);
}

/** The language to show: the person's choice in this browser, else the browser's own. */
export function chosenLanguage(): string {
  return storedLanguage() ?? browserLanguage();
}

/**
 * `tag`'s name in its own language, as someone who reads it looks for it: "English", "Deutsch",
 * "简体中文". Capitalized the way the language capitalizes, since a list item starts a line;
 * the tag itself where the browser has no name for it.
 */
export function languageName(tag: string): string {
  let name: string | undefined;
  try {
    name = new Intl.DisplayNames([tag], { type: 'language' }).of(tag);
  } catch {
    return tag;
  }
  if (!name) return tag;
  const [first = '', ...rest] = name;
  return first.toLocaleUpperCase(tag) + rest.join('');
}
