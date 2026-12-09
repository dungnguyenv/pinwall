import { afterEach, expect, test, vi } from 'vitest';
import i18n, { chooseLanguage, showLanguage, startLanguage } from './i18n.ts';
import { addCatalog } from './test/language.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

/** The browser asks for `languages`, most wanted first. */
function browserPrefers(...languages: string[]) {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages);
}

/** A catalog that loads when the test says so, for what happens in between. */
function slowCatalog(catalog: object) {
  let arrive = () => {};
  const loaded = new Promise<object>((resolve) => {
    arrive = () => resolve(catalog);
  });
  return { load: () => loaded, arrive: () => arrive() };
}

test('the app starts in English when no catalog matches the browser', async () => {
  browserPrefers('de-DE');
  await startLanguage();
  expect(i18n.language).toBe('en');
  expect(document.documentElement.lang).toBe('en');
});

test("the app starts in the browser's language, with its strings already loaded", async () => {
  addCatalog();
  browserPrefers('de-AT', 'en');
  await startLanguage();
  expect(i18n.language).toBe('de');
  expect(i18n.t('web.settings.profile')).toBe('Profil');
  expect(document.documentElement.lang).toBe('de');
  expect(document.documentElement.dir).toBe('ltr');
});

test('a string the translation lacks shows in English, never as its key', async () => {
  addCatalog();
  await showLanguage('de');
  expect(i18n.t('web.profile.name')).toBe('Name');
  // Written as empty: not translated yet.
  expect(i18n.t('web.profile.save')).toBe('Save changes');
  // A server string in the file is not loaded.
  expect(i18n.t('auth.wrongPassword')).toBe('Wrong password.');
});

test("plurals follow the language's own rules", async () => {
  addCatalog();
  // Japanese has one plural form, so its catalog holds only _other.
  addCatalog('ja', async () => ({ 'web.artifact.comments_other': 'コメント {{count}} 件' }));

  await showLanguage('de');
  expect(i18n.t('web.artifact.comments', { count: 1 })).toBe('1 Kommentar');
  expect(i18n.t('web.artifact.comments', { count: 3 })).toBe('3 Kommentare');
  await showLanguage('ja');
  expect(i18n.t('web.artifact.comments', { count: 1 })).toBe('コメント 1 件');
  expect(i18n.t('web.artifact.comments', { count: 3 })).toBe('コメント 3 件');
});

test('a right-to-left language turns the page around', async () => {
  addCatalog('ar', async () => ({}));
  await showLanguage('ar');
  expect(document.documentElement.lang).toBe('ar');
  expect(document.documentElement.dir).toBe('rtl');
  await showLanguage('en');
  expect(document.documentElement.dir).toBe('ltr');
});

test("a person's choice is kept in this browser and wins over the browser's", async () => {
  addCatalog();
  browserPrefers('de');

  await chooseLanguage('en');
  expect(localStorage.getItem('pinwall:language')).toBe('en');
  await startLanguage();
  expect(i18n.language).toBe('en');

  // Back to following the browser.
  await chooseLanguage(null);
  expect(localStorage.getItem('pinwall:language')).toBe(null);
  expect(i18n.language).toBe('de');
});

test('a catalog that does not load leaves the app in English at start', async () => {
  addCatalog('de', () => Promise.reject(new Error('chunk gone')));
  browserPrefers('de');
  await startLanguage();
  expect(i18n.language).toBe('en');
});

test('choosing a language that does not load changes nothing', async () => {
  addCatalog('de', () => Promise.reject(new Error('chunk gone')));
  await expect(chooseLanguage('de')).rejects.toThrow('chunk gone');
  expect(i18n.language).toBe('en');
  expect(localStorage.getItem('pinwall:language')).toBe(null);
});

test('a later choice wins over an earlier one still loading', async () => {
  const german = slowCatalog({ 'web.settings.profile': 'Profil' });
  addCatalog('de', german.load);
  browserPrefers('en');

  const first = chooseLanguage('de');
  await chooseLanguage(null);
  german.arrive();
  await first;

  expect(i18n.language).toBe('en');
  expect(localStorage.getItem('pinwall:language')).toBe(null);
});
