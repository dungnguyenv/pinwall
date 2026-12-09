import { afterEach, expect, test, vi } from 'vitest';
import { addCatalog, FIXTURE_CATALOG } from '../test/language.ts';
import {
  availableLanguages,
  browserLanguage,
  chosenLanguage,
  languageName,
  loadCatalog,
  matchLanguage,
  storedLanguage,
  storeLanguage,
} from './language.ts';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

/** The browser asks for `languages`, most wanted first. */
function browserPrefers(...languages: string[]) {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages);
}

test('English and Simplified Chinese ship with the app', () => {
  expect(availableLanguages()).toEqual(['en', 'zh-Hans']);
});

test('a catalog beside English is available, after English', () => {
  addCatalog('fr', async () => ({}));
  addCatalog('de');
  expect(availableLanguages()).toEqual(['en', 'de', 'fr', 'zh-Hans']);
});

test.each([
  [['zh-CN'], 'zh-Hans'],
  [['zh'], 'zh-Hans'],
  [['zh-Hans-CN'], 'zh-Hans'],
  [['zh-hans-cn'], 'zh-Hans'],
  [['zh-Hans'], 'zh-Hans'],
  // Traditional Chinese is another script: English rather than characters the reader may not want.
  [['zh-TW'], undefined],
  [['zh-Hant'], undefined],
  [['en-GB'], 'en'],
  [['en'], 'en'],
  // Each preference in turn: Chinese, the second choice, before English, the third.
  [['de-DE', 'zh-CN', 'en'], 'zh-Hans'],
  [['fr', 'de'], undefined],
  // Tags that are not tags are passed over.
  [['', 'not a tag', 'zh'], 'zh-Hans'],
])('matchLanguage(%j) against en and zh-Hans is %j', (preferred, match) => {
  expect(matchLanguage(preferred, ['en', 'zh-Hans'])).toBe(match);
});

test('of several catalogs for a language, the same region wins, then the one without a region', () => {
  const available = ['en', 'pt', 'pt-PT'];
  expect(matchLanguage(['pt-PT'], available)).toBe('pt-PT');
  expect(matchLanguage(['pt-BR'], available)).toBe('pt');
  expect(matchLanguage(['pt'], available)).toBe('pt');
  expect(matchLanguage(['pt-AO'], ['en', 'pt-BR', 'pt-PT'])).toBe('pt-BR');
});

test("the browser's language is its best match among the catalogs, else English", () => {
  browserPrefers('de-AT', 'en');
  expect(browserLanguage()).toBe('en');
  addCatalog('de');
  expect(browserLanguage()).toBe('de');
  browserPrefers('ja');
  expect(browserLanguage()).toBe('en');
});

test('a stored choice wins over the browser while its catalog exists', () => {
  addCatalog('de');
  browserPrefers('de');
  storeLanguage('en');
  expect(storedLanguage()).toBe('en');
  expect(chosenLanguage()).toBe('en');

  // A language whose catalog is gone (or a value the app never wrote) is ignored.
  storeLanguage('fr');
  expect(storedLanguage()).toBe(null);
  expect(chosenLanguage()).toBe('de');
  localStorage.setItem('pinwall:language', 'x'.repeat(100));
  expect(storedLanguage()).toBe(null);

  storeLanguage(null);
  expect(localStorage.getItem('pinwall:language')).toBe(null);
});

test('without storage the browser decides', () => {
  addCatalog('de');
  browserPrefers('de');
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  });
  expect(storedLanguage()).toBe(null);
  expect(chosenLanguage()).toBe('de');
});

test('a catalog keeps only the strings the web app renders', async () => {
  addCatalog('de', async () => ({
    ...FIXTURE_CATALOG,
    'web.broken': 42,
    'web.blank': ' \n ',
    'mcp.tool.x': 'Werkzeug',
  }));
  const catalog = await loadCatalog('de');
  expect(catalog['web.settings.profile']).toBe('Profil');
  expect(catalog['app.name']).toBeUndefined();
  expect(Object.keys(catalog)).not.toContain('auth.wrongPassword');
  expect(Object.keys(catalog)).not.toContain('mcp.tool.x');
  expect(Object.keys(catalog)).not.toContain('web.broken');
  expect(Object.keys(catalog)).not.toContain('web.blank');
  await expect(loadCatalog('fr')).rejects.toThrow();
});

test('each language is named in its own language', () => {
  expect(languageName('en')).toBe('English');
  expect(languageName('de')).toBe('Deutsch');
  expect(languageName('zh-Hans')).toBe('简体中文');
  // French writes language names in lower case; first in a list, it takes a capital.
  expect(languageName('fr')).toBe('Français');
  expect(languageName('not a tag')).toBe('not a tag');
});
