import { expect, test } from '@playwright/test';
import { type Api, publishSite, setupAndSignIn } from './support/node-api.ts';
import { type RunningPinwall, startPinwall } from './support/pinwall-server.ts';

const PORT = Number(process.env.PINWALL_E2E_VERSION_CLEANUP_PORT ?? 18091);
const ORIGIN = `http://localhost:${PORT}`;
const PASSWORD = 'correct horse battery staple';

test.use({ baseURL: ORIGIN });

let pinwall: RunningPinwall | undefined;
let api: Api;

test.beforeAll(async () => {
  pinwall = await startPinwall({ port: PORT });
  api = await setupAndSignIn(pinwall.origin, pinwall.setupUrl, PASSWORD);
});

test.afterAll(async () => {
  await pinwall?.stop();
});

async function signInBrowser(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/signin');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(`${ORIGIN}/`);
}

test('manages and bulk-deletes historical versions from the version switcher dialog', async ({
  page,
}) => {
  await signInBrowser(page);

  const v1 = await publishSite(api, { 'index.html': '<h1>V1</h1>' }, { name: 'Cleanup Demo' });
  const v2 = await publishSite(
    api,
    { 'index.html': '<h1>V2</h1>' },
    { artifact_id: v1.artifact_id, expected_version_id: v1.version_id },
  );
  await publishSite(
    api,
    { 'index.html': '<h1>V3</h1>' },
    { artifact_id: v1.artifact_id, expected_version_id: v2.version_id },
  );

  const links = `/api/v1/artifacts/${v1.artifact_id}/share-links`;
  const follow = await api.call<{ link: { id: string } }>('POST', links, {});
  expect(follow.status).toBe(201);

  await page.goto(`/a/${v1.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();

  await page.getByRole('button', { name: /^Choose version/ }).click();
  await page.getByRole('menuitem', { name: 'Manage versions…' }).click();

  const dialog = page.getByRole('dialog', { name: 'Manage versions' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: /v3/i })).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /v2/i }).click();
  await dialog.getByRole('checkbox', { name: /v1/i }).click();
  await dialog.getByRole('button', { name: 'Review deletion (2)' }).click();

  await expect(dialog.getByText(/v2, v1/)).toBeVisible();
  // Pinning a link after the preview invalidates the whole batch.
  expect((await api.call('POST', links, { version_id: v1.version_id })).status).toBe(201);
  const remove = dialog.getByRole('button', { name: 'Delete 2 versions' });
  await remove.click();
  await expect(dialog.getByRole('alert')).toContainText('Refresh the preview');
  await expect(remove).toBeDisabled();
  await dialog.getByRole('button', { name: 'Refresh preview' }).click();
  await expect(dialog.getByText(/1 active pinned share link/)).toBeVisible();
  await expect(remove).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /I understand/ }).check();
  await remove.click();
  await expect(dialog).not.toBeVisible();
  const remaining = await api.call<{ items: { id: string }[] }>('GET', links);
  expect(remaining.json.items.map((link) => link.id)).toEqual([follow.json.link.id]);

  // Only v3 remains in the version menu.
  await page.getByRole('button', { name: /^Choose version/ }).click();
  await expect(page.getByRole('menuitemradio', { name: /^v3/ })).toBeVisible();
  await expect(page.getByRole('menuitemradio', { name: /^v2/ })).toHaveCount(0);
  await expect(page.getByRole('menuitemradio', { name: /^v1/ })).toHaveCount(0);
});
