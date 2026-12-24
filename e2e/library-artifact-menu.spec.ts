import { expect, test } from '@playwright/test';
import { type Api, publishSite, setupAndSignIn } from './support/node-api.ts';
import { type RunningPinwall, startPinwall } from './support/pinwall-server.ts';

const PORT = Number(process.env.PINWALL_E2E_LIBRARY_MENU_PORT ?? 18093);
const ORIGIN = `http://localhost:${PORT}`;
const PASSWORD = 'correct horse battery staple';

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

const HTML_PAGE = (title: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
  </head>
  <body>
    <h1>${title}</h1>
  </body>
</html>`;

async function signInBrowser(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/signin');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(`${ORIGIN}/`);
}

test('library three-dot menu works in grid and list views without triggering card navigation, and stays on the list after edits and deletes', async ({
  page,
  context,
}) => {
  await signInBrowser(page);

  const html = await publishSite(
    api,
    { 'index.html': HTML_PAGE('Budget Planner') },
    { name: 'Budget Planner' },
  );
  const md = await publishSite(
    api,
    { 'index.md': '# Release Notes\n\nSummary.' },
    { name: 'Release Notes' },
  );
  const toDelete = await publishSite(
    api,
    { 'index.html': HTML_PAGE('Temp Draft') },
    { name: 'Temp Draft' },
  );

  // Create a folder in the default project so Move… has a destination.
  const projects = await api.call<{ items: Array<{ id: string }> }>(
    'GET',
    '/api/v1/projects?archived=false',
  );
  const projectId = projects.json.items[0]?.id;
  if (!projectId) throw new Error('Expected default project');
  const createdFolder = await api.call('POST', `/api/v1/projects/${projectId}/folders`, {
    name: 'Archive Folder',
  });
  expect(createdFolder.status).toBe(201);

  await page.goto('/');
  const main = page.getByRole('main');
  await expect(main.getByRole('link', { name: /^Budget Planner/ })).toBeVisible();

  // Check both Grid and List views: menu trigger is separate from link, fits inside card/row, and never navigates.
  for (const view of ['Grid', 'List'] as const) {
    await page.getByRole('radio', { name: view }).click();
    const cardLink = main.getByRole('link', { name: /^Budget Planner/ });
    const trigger = main.getByRole('button', { name: 'More actions for Budget Planner' });
    await expect(trigger).toBeVisible();
    const linkBox = await cardLink.boundingBox();
    const triggerBox = await trigger.boundingBox();
    expect(linkBox).not.toBeNull();
    expect(triggerBox).not.toBeNull();
    if (linkBox && triggerBox && view === 'Grid') {
      // Trigger sits inside the card bounds horizontally and below the thumbnail area.
      expect(triggerBox.x + triggerBox.width).toBeLessThanOrEqual(linkBox.x + linkBox.width + 1);
      expect(triggerBox.y).toBeGreaterThan(linkBox.y + 40);
    }
    await trigger.click();
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(page).toHaveURL(`${ORIGIN}/`);
    await expect(menu.getByRole('menuitem', { name: 'Open standalone' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Copy review link' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Move…' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Edit tags…' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Delete artifact…' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /raw/i })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(page).toHaveURL(`${ORIGIN}/`);
  }

  // Open standalone from the library menu launches a new tab at /a/:id/run.
  await main.getByRole('button', { name: 'More actions for Budget Planner' }).click();
  const [standaloneTab] = await Promise.all([
    context.waitForEvent('page'),
    page.getByRole('menuitem', { name: 'Open standalone' }).click(),
  ]);
  await standaloneTab.waitForLoadState('domcontentloaded');
  expect(standaloneTab.url()).toBe(`${ORIGIN}/a/${html.artifact_id}/run`);
  await expect(
    standaloneTab.frameLocator('iframe[sandbox]').getByRole('heading', { name: 'Budget Planner' }),
  ).toBeVisible();
  await standaloneTab.close();

  // Markdown menu omits Open standalone.
  await main.getByRole('button', { name: 'More actions for Release Notes' }).click();
  await expect(page.getByRole('menuitem', { name: 'Open standalone' })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: 'Copy review link' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Edit tags… and Move… keep the user on All artifacts.
  await main.getByRole('button', { name: 'More actions for Budget Planner' }).click();
  await page.getByRole('menuitem', { name: 'Edit tags…' }).click();
  const tagsDialog = page.getByRole('dialog', { name: 'Edit tags' });
  await tagsDialog.getByRole('combobox').fill('finance');
  await page.keyboard.press('Enter');
  await tagsDialog.getByRole('button', { name: 'Save' }).click();
  await expect(tagsDialog).toHaveCount(0);
  await expect(page).toHaveURL(`${ORIGIN}/`);
  await expect(main.getByRole('link', { name: /^Budget Planner/ })).toContainText('finance');

  await main.getByRole('button', { name: 'More actions for Budget Planner' }).click();
  await page.getByRole('menuitem', { name: 'Move…' }).click();
  const moveDialog = page.getByRole('dialog', { name: 'Move artifact' });
  await moveDialog.getByRole('radio', { name: 'Archive Folder' }).click();
  await moveDialog.getByRole('button', { name: 'Move' }).click();
  await expect(moveDialog).toHaveCount(0);
  await expect(page).toHaveURL(`${ORIGIN}/`);
  await expect(main.getByRole('link', { name: /^Budget Planner/ })).toContainText('Archive Folder');

  // Delete artifact… requires confirmation, cancel keeps it, confirm deletes and stays on All artifacts.
  await main.getByRole('button', { name: 'More actions for Temp Draft' }).click();
  await page.getByRole('menuitem', { name: 'Delete artifact…' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete “Temp Draft”?' });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(main.getByRole('link', { name: /^Temp Draft/ })).toBeVisible();

  await main.getByRole('button', { name: 'More actions for Temp Draft' }).click();
  await page.getByRole('menuitem', { name: 'Delete artifact…' }).click();
  const confirmDelete = page.getByRole('alertdialog', { name: 'Delete “Temp Draft”?' });
  await confirmDelete.getByRole('button', { name: 'Delete artifact' }).click();
  await expect(confirmDelete).toHaveCount(0);
  await expect(page).toHaveURL(`${ORIGIN}/`);
  await expect(main.getByRole('link', { name: /^Temp Draft/ })).toHaveCount(0);
  expect(toDelete.artifact_id).toBeTruthy();

  // Review page sets Default open mode to Standalone; returning to library swaps link & menu item without reload.
  await page.goto(`/a/${html.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Default open mode…' }).click();
  const prefDialog = page.getByRole('dialog', { name: 'Default open mode' });
  await prefDialog.getByRole('radio', { name: /^Standalone/ }).click();
  await prefDialog.getByRole('button', { name: 'Save' }).click();
  await expect(prefDialog).toHaveCount(0);

  // Navigate back to All artifacts via sidebar link (no hard reload).
  await page.getByRole('link', { name: 'All artifacts' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/`);
  const budgetLink = main.getByRole('link', { name: /^Budget Planner/ });
  await expect(budgetLink).toHaveAttribute('href', `/a/${html.artifact_id}/run`);
  // Sidebar Recent link keeps its direct review URL unchanged.
  await expect(
    page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Budget Planner' }),
  ).toHaveAttribute('href', `/a/${html.artifact_id}`);

  // Clicking the card opens standalone in the current tab.
  await budgetLink.click();
  await expect(page).toHaveURL(`${ORIGIN}/a/${html.artifact_id}/run`);
  await expect(
    page.frameLocator('iframe[sandbox]').getByRole('heading', { name: 'Budget Planner' }),
  ).toBeVisible();

  // Back to library: menu first item is Open in review, and changing preference in another tab syncs back.
  await page.goto('/');
  await main.getByRole('button', { name: 'More actions for Budget Planner' }).click();
  const openInReview = page.getByRole('menuitem', { name: 'Open in review' });
  await expect(openInReview).toHaveAttribute('href', `/a/${html.artifact_id}`);
  await page.keyboard.press('Escape');

  const secondTab = await context.newPage();
  await secondTab.goto(`/a/${html.artifact_id}`);
  await expect(secondTab.locator('[data-annotator="ready"]')).toBeVisible();
  await secondTab.getByRole('button', { name: 'More actions' }).click();
  await secondTab.getByRole('menuitem', { name: 'Default open mode…' }).click();
  const secondDialog = secondTab.getByRole('dialog', { name: 'Default open mode' });
  await secondDialog.getByRole('radio', { name: /^Review/ }).click();
  await secondDialog.getByRole('button', { name: 'Save' }).click();
  await expect(secondDialog).toHaveCount(0);
  await secondTab.close();

  await page.bringToFront();
  await expect(main.getByRole('link', { name: /^Budget Planner/ })).toHaveAttribute(
    'href',
    `/a/${html.artifact_id}`,
  );

  // Markdown review page does not offer Default open mode….
  await page.goto(`/a/${md.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Default open mode…' })).toHaveCount(0);

  // Mobile viewport: menu trigger remains visible and tappable with no horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const mobileTrigger = main.getByRole('button', { name: 'More actions for Budget Planner' });
  await expect(mobileTrigger).toBeVisible();
  const hasHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(hasHorizontalOverflow).toBe(false);
  await mobileTrigger.click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(page).toHaveURL(`${ORIGIN}/`);
});
