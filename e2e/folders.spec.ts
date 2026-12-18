import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { type Api, publishSite, setupAndSignIn } from './support/node-api.ts';
import { type RunningPinwall, startPinwall } from './support/pinwall-server.ts';
import { makeSite } from './support/site.ts';

/*
 * Folders inside a project, walked in a browser against a server of its own, so the walk does
 * not depend on the owner account web-shell.spec.ts sets up: make a folder, upload into it, move
 * an artifact out to the top, delete the folder, and find every artifact still there. Then move an
 * artifact to a folder of another project, with its address and versions kept.
 */

const PORT = Number(process.env.PINWALL_E2E_FOLDERS_PORT ?? 18088);
const ORIGIN = `http://localhost:${PORT}`;
const PASSWORD = 'correct horse battery staple';
const PROJECT = 'Folders walk';
const FOLDER = 'Design docs';

test.use({ baseURL: ORIGIN });
test.describe.configure({ mode: 'serial' });

let pinwall: RunningPinwall | undefined;
let api: Api;
let siteDir: string | undefined;

test.beforeAll(async () => {
  pinwall = await startPinwall({ port: PORT });
  api = await setupAndSignIn(pinwall.origin, pinwall.setupUrl, PASSWORD);
  siteDir = await mkdtemp(join(tmpdir(), 'pinwall-e2e-folders-'));
  await makeSite(siteDir);
});

test.afterAll(async () => {
  await pinwall?.stop();
  if (siteDir) await rm(siteDir, { recursive: true, force: true });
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

interface Listed {
  items: { name: string; folder: { name: string } | null }[];
}

test('make a folder, upload into it, move an artifact out, delete it: nothing is lost', async ({
  page,
  context,
}) => {
  // The browser uses the session the API signed in with.
  const [name = '', value = ''] = api.cookie.split('=');
  await context.addCookies([{ name, value, url: ORIGIN }]);

  // A project with one page at its top, published as an agent does.
  const made = await api.call<{ id: string }>('POST', '/api/v1/projects', { name: PROJECT });
  expect(made.status).toBe(201);
  const projectId = made.json.id;
  await publishSite(
    api,
    { 'index.html': '<!doctype html><title>Top page</title><h1>Top</h1>' },
    {
      project_id: projectId,
    },
  );

  await page.goto(`/projects/${projectId}`);
  await expect(page.getByRole('heading', { level: 1, name: PROJECT })).toBeVisible();

  // Make a folder.
  await page.getByRole('button', { name: 'New folder' }).click();
  const newFolder = page.getByRole('dialog', { name: 'New folder' });
  await newFolder.getByLabel('Name').fill(FOLDER);
  await newFolder.getByRole('button', { name: 'Create folder' }).click();
  const folders = page.getByRole('list', { name: 'Folders' });
  const tile = folders.getByRole('link', { name: new RegExp(`^${FOLDER}`) });
  await expect(tile).toContainText('0 artifacts');
  expect(await violations(page)).toEqual([]);

  // Open it, and upload a folder of files into it.
  await tile.click();
  await expect(page.getByRole('heading', { level: 1, name: FOLDER })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText(PROJECT);
  await expect(page.getByText('This folder is empty')).toBeVisible();
  expect(await violations(page)).toEqual([]);
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  const upload = page.getByRole('dialog', { name: `Upload to ${PROJECT} / ${FOLDER}` });
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    upload.getByRole('button', { name: 'Choose a folder' }).click(),
  ]);
  await chooser.setFiles(siteDir as string);
  await expect(page.getByText('Published “E2E Site” v1')).toBeVisible();
  const inFolder = page.getByRole('list', { name: 'Artifacts' });
  await expect(inFolder.getByRole('link', { name: /^E2E Site/ })).toBeVisible();

  // An agent publishes into the same folder by name, in any case.
  await publishSite(
    api,
    { 'index.html': '<!doctype html><title>Agent page</title><h1>A</h1>' },
    {
      project_id: projectId,
      folder: 'design DOCS',
    },
  );
  await page.reload();
  await expect(inFolder.getByRole('link')).toHaveCount(2);

  // Move the uploaded page out, to the top of the project, from its review page.
  await inFolder.getByRole('link', { name: /^E2E Site/ }).click();
  const breadcrumb = page.getByRole('navigation', { name: 'Breadcrumb' });
  await expect(breadcrumb.getByRole('link', { name: FOLDER })).toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Move…' }).click();
  const move = page.getByRole('dialog', { name: 'Move artifact' });
  await expect(move.getByRole('radio', { name: FOLDER })).toBeChecked();
  await move.getByRole('radio', { name: 'Top of the project' }).check();
  await move.getByRole('button', { name: 'Move' }).click();
  await expect(page.getByText(`Moved to the top of ${PROJECT}`)).toBeVisible();
  await expect(breadcrumb.getByRole('link', { name: FOLDER })).toHaveCount(0);

  // Delete the folder: the agent's page in it moves to the top too.
  await breadcrumb.getByRole('link', { name: PROJECT }).click();
  await folders.getByRole('link', { name: new RegExp(`^${FOLDER}`) }).click();
  await page.getByRole('button', { name: 'Folder options' }).click();
  await page.getByRole('menuitem', { name: 'Delete folder' }).click();
  const confirm = page.getByRole('alertdialog', { name: `Delete “${FOLDER}”?` });
  await expect(confirm).toContainText(`Its 1 artifact moves to the top of ${PROJECT}.`);
  await confirm.getByRole('button', { name: 'Delete folder' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}$`));
  await expect(page.getByRole('list', { name: 'Folders' })).toHaveCount(0);
  const top = page.getByRole('list', { name: 'Artifacts' });
  for (const title of ['Top page', 'E2E Site', 'Agent page']) {
    await expect(top.getByRole('link', { name: new RegExp(`^${title}`) })).toBeVisible();
  }

  // Every artifact is still there, at the top of the project.
  const listed = await api.call<Listed>('GET', `/api/v1/artifacts?project_id=${projectId}`);
  expect(listed.json.items.map((a) => [a.name, a.folder]).sort()).toEqual([
    ['Agent page', null],
    ['E2E Site', null],
    ['Top page', null],
  ]);
});

test('move an artifact to a folder of another project: its address and versions stay', async ({
  page,
  context,
}) => {
  const [name = '', value = ''] = api.cookie.split('=');
  await context.addCookies([{ name, value, url: ORIGIN }]);
  const project = async (projectName: string) =>
    (await api.call<{ id: string }>('POST', '/api/v1/projects', { name: projectName })).json.id;
  const from = await project('Drafts');
  const to = await project('Launch');
  await api.call('POST', `/api/v1/projects/${to}/folders`, { name: 'Plans' });
  await publishSite(
    api,
    { 'index.html': '<!doctype html><title>Roadmap</title><h1>Roadmap</h1>' },
    { project_id: from },
  );
  const listed = await api.call<{ items: { id: string; current_version: { id: string } }[] }>(
    'GET',
    `/api/v1/artifacts?project_id=${from}`,
  );
  const [artifact] = listed.json.items;
  if (artifact === undefined) throw new Error('Nothing was published');

  await page.goto(`/a/${artifact.id}`);
  const breadcrumb = page.getByRole('navigation', { name: 'Breadcrumb' });
  await expect(breadcrumb.getByRole('link', { name: 'Drafts' })).toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Move…' }).click();
  const move = page.getByRole('dialog', { name: 'Move artifact' });
  await move.getByRole('combobox', { name: 'Project' }).click();
  await page.getByRole('option', { name: 'Launch', exact: true }).click();
  await move.getByRole('radio', { name: 'Plans' }).check();
  expect(await violations(page)).toEqual([]);
  await move.getByRole('button', { name: 'Move' }).click();
  await expect(page.getByText('Moved to “Plans” in Launch')).toBeVisible();
  await expect(breadcrumb.getByRole('link', { name: 'Launch' })).toBeVisible();
  await expect(breadcrumb.getByRole('link', { name: 'Plans' })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/a/${artifact.id}$`));

  const after = await api.call<{
    project_id: string;
    folder: { name: string } | null;
    current_version: { id: string };
  }>('GET', `/api/v1/artifacts/${artifact.id}`);
  expect(after.json).toMatchObject({
    project_id: to,
    folder: { name: 'Plans' },
    current_version: { id: artifact.current_version.id },
  });
});
