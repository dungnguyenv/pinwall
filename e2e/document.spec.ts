import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { type Api, publishSite, setupAndSignIn } from './support/node-api.ts';
import { type RunningPinwall, startPinwall } from './support/pinwall-server.ts';

/*
 * Editing a Markdown document in the browser, walked against a server of its own: open it from
 * the review page, type, save, and read the new version back byte for byte; then the same while
 * someone else publishes.
 */

const PORT = Number(process.env.PINWALL_E2E_DOCUMENT_PORT ?? 18091);
const ORIGIN = `http://localhost:${PORT}`;
const PASSWORD = 'correct horse battery staple';

const FILE = 'README.md';
/** On Windows line endings, which a text field does not hold. */
const TEXT = '# Release plan\r\n\r\nThe first draft.\r\n\r\n- one\r\n- two\r\n';

test.use({ baseURL: ORIGIN });
test.describe.configure({ mode: 'serial' });

let pinwall: RunningPinwall | undefined;
let api: Api;

test.beforeAll(async () => {
  pinwall = await startPinwall({ port: PORT });
  api = await setupAndSignIn(pinwall.origin, pinwall.setupUrl, PASSWORD);
});

test.afterAll(async () => {
  await pinwall?.stop();
});

test.beforeEach(async ({ context }) => {
  const [name = '', value = ''] = api.cookie.split('=');
  await context.addCookies([{ name, value, url: ORIGIN }]);
});

/** The WCAG 2.1 A and AA violations on the page now: the rule and the elements. */
async function violations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  return results.violations.map((v) => ({
    id: v.id,
    targets: v.nodes.map((n) => n.target.join(' ')),
  }));
}

/** The document of version `n`, as the API returns it. */
async function documentOf(artifactId: string, n: number): Promise<string> {
  const read = await api.call<{ content: string }>(
    'GET',
    `/api/v1/artifacts/${artifactId}/versions/${n}/document`,
  );
  expect(read.status).toBe(200);
  return read.json.content;
}

const text = (page: Page) => page.getByRole('textbox', { name: 'Markdown source' });
const save = (page: Page) => page.getByRole('button', { name: 'Save', exact: true });

test('open a document, edit it, save it, and see the new version', async ({ page }) => {
  const made = await publishSite(api, { [FILE]: TEXT }, { name: 'Release plan' });
  await page.goto(`/a/${made.artifact_id}`);
  await page.getByRole('link', { name: 'Edit', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/a/${made.artifact_id}/edit$`));
  await expect(text(page)).toHaveValue(TEXT.replaceAll('\r', ''));
  await expect(save(page)).toBeDisabled();
  expect(await violations(page)).toEqual([]);

  await text(page).focus();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('- **three**');
  await page.getByRole('textbox', { name: 'What changed' }).fill('More steps');
  await save(page).click();

  await expect(page).toHaveURL(new RegExp(`/a/${made.artifact_id}$`));
  await expect(page.getByText('Saved as v2')).toBeVisible();
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('strong', { hasText: 'three' })).toBeVisible();
  expect(await documentOf(made.artifact_id, 2)).toBe(`${TEXT}- **three**`);
  const version = await api.call<{ source: string; message: string }>(
    'GET',
    `/api/v1/artifacts/${made.artifact_id}/versions/2`,
  );
  expect(version.json).toMatchObject({ source: 'edit', message: 'More steps' });
});

test('a version published meanwhile keeps the text, and is saved over only after asking', async ({
  page,
}) => {
  const made = await publishSite(api, { [FILE]: 'Mine\n' }, { name: 'Shared notes' });
  await page.goto(`/a/${made.artifact_id}/edit`);
  await text(page).fill('Mine and more\n');
  await expect(save(page)).toBeEnabled();

  await publishSite(
    api,
    { [FILE]: 'Theirs\n' },
    { artifact_id: made.artifact_id, expected_version_id: made.version_id },
  );
  await expect(page.getByRole('alert')).toContainText('The document is now at v2');
  await expect(text(page)).toHaveValue('Mine and more\n');
  expect(await violations(page)).toEqual([]);

  await save(page).click();
  const ask = page.getByRole('alertdialog', { name: 'Save on top of v2?' });
  await expect(ask).toBeVisible();
  expect(await documentOf(made.artifact_id, 2)).toBe('Theirs\n');
  await ask.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Saved as v3')).toBeVisible();
  expect(await documentOf(made.artifact_id, 3)).toBe('Mine and more\n');
});

/** The texts of the drafts this browser keeps. */
const drafts = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage)
      .filter((key) => key.startsWith('pinwall:document-draft'))
      .map((key) => JSON.parse(localStorage.getItem(key) ?? '').text as string),
  );

// Last: it ends the session the other walks use.
test('two tabs: each keeps its draft, and signing out in one deletes both', async ({
  page,
  context,
}) => {
  const made = await publishSite(api, { [FILE]: 'Plan\n' }, { name: 'Two tabs' });
  await page.goto(`/a/${made.artifact_id}/edit`);
  await text(page).fill('Of the first tab\n');
  await expect.poll(() => drafts(page)).toEqual(['Of the first tab\n']);

  const second = await context.newPage();
  await second.goto(`/a/${made.artifact_id}/edit`);
  await second.getByRole('button', { name: 'Restore my changes' }).click();
  await expect(text(second)).toHaveValue('Of the first tab\n');
  // The first tab stores its text again, so discarding here leaves it a copy.
  await expect.poll(() => drafts(second)).toHaveLength(2);
  await second.getByRole('button', { name: 'Cancel' }).click();
  await second.getByRole('button', { name: 'Discard changes' }).click();
  await expect(second).toHaveURL(new RegExp(`/a/${made.artifact_id}$`));
  expect(await drafts(second)).toEqual(['Of the first tab\n']);

  await second.goto('/');
  await second.getByRole('button', { name: 'Ada' }).click();
  await second.getByRole('menuitem', { name: 'Sign out' }).click();
  const ask = second.getByRole('alertdialog', {
    name: 'Sign out and delete your unsaved changes?',
  });
  await expect(ask).toBeVisible();
  expect(await violations(second)).toEqual([]);
  await ask.getByRole('button', { name: 'Sign out' }).click();
  await expect(second).toHaveURL(/\/signin/);
  await expect(page).toHaveURL(/\/signin/);
  expect(await drafts(page)).toEqual([]);
});
