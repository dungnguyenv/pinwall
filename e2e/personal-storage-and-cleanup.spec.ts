import { expect, test } from '@playwright/test';
import { type Api, publishSite, setupAndSignIn } from './support/node-api.ts';
import { type RunningPinwall, startPinwall } from './support/pinwall-server.ts';

const PORT = Number(process.env.PINWALL_E2E_STORAGE_PORT ?? 18091);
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

const INDEX_HTML = (label: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="pinwall-storage" content="1" />
    <title>${label}</title>
  </head>
  <body>
    <h1>${label}</h1>
    <div id="status">init</div>
    <button id="check-denied" type="button">Check Denied</button>
    <button id="request-and-save" type="button">Request And Save</button>
    <button id="read-now" type="button">Read Now</button>
    <a id="to-page2" href="page2.html">Go to page 2</a>
    <script>
      const out = document.getElementById('status');
      const s = window.pinwall && window.pinwall.storage;
      document.getElementById('check-denied').addEventListener('click', async () => {
        try {
          await s.get('progress');
          out.textContent = 'unexpected-ok';
        } catch (err) {
          out.textContent = 'err:' + (err && err.code);
        }
      });
      document.getElementById('request-and-save').addEventListener('click', async () => {
        const granted = await s.requestAccess();
        if (!granted) { out.textContent = 'declined'; return; }
        const res = await s.set('progress', { score: 7, empty: null }, { expectedRevision: 0 });
        out.textContent = 'saved:rev' + res.revision;
      });
      document.getElementById('read-now').addEventListener('click', async () => {
        try {
          const got = await s.get('progress');
          out.textContent = got.found ? 'read:' + JSON.stringify(got.value) + ':rev' + got.revision : 'missing';
        } catch (err) {
          out.textContent = 'err:' + (err && err.code);
        }
      });
    </script>
  </body>
</html>`;

const PAGE2_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="pinwall-storage" content="1" />
    <title>Page 2</title>
  </head>
  <body>
    <h1>Page 2</h1>
    <div id="p2-status">loading</div>
    <button id="p2-read-write" type="button">Read And Update</button>
    <script>
      const out = document.getElementById('p2-status');
      const s = window.pinwall && window.pinwall.storage;
      document.getElementById('p2-read-write').addEventListener('click', async () => {
        const got = await s.get('progress');
        const missing = await s.get('does-not-exist');
        const upd = await s.set('progress', { score: 9, empty: null, fromPage2: true }, { expectedRevision: got.revision });
        out.textContent = JSON.stringify({
          prev: got.value,
          missingFound: missing.found,
          nextRev: upd.revision
        });
      });
    </script>
  </body>
</html>`;

async function signInBrowser(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/signin');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(`${ORIGIN}/`);
}

test('real multi-page sandboxed iframe personal storage persists across navigation, reload, new version re-consent, and clears in Settings', async ({
  page,
}) => {
  await signInBrowser(page);

  const v1 = await publishSite(
    api,
    {
      'index.html': INDEX_HTML('Storage App v1'),
      'page2.html': PAGE2_HTML,
    },
    { name: 'Multi-page Storage App' },
  );

  await page.goto(`/a/${v1.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  const frame = page.frameLocator('iframe[sandbox]');

  // 1. Before consent, direct read fails with permission_required and surfaces host consent banner.
  await frame.getByRole('button', { name: 'Check Denied' }).click();
  await expect(frame.locator('#status')).toHaveText('err:permission_required');

  // 2. Host consent banner lets the user explicitly allow v1; saving then succeeds.
  await page.getByRole('button', { name: 'Allow for v1' }).click();
  await frame.getByRole('button', { name: 'Request And Save' }).click();
  await expect(frame.locator('#status')).toHaveText('saved:rev1');

  // 3. Navigate inside the sandboxed iframe to page2.html (same artifact multi-page).
  await frame.getByRole('link', { name: 'Go to page 2' }).click();
  await expect(frame.getByRole('heading', { name: 'Page 2' })).toBeVisible();
  await frame.getByRole('button', { name: 'Read And Update' }).click();
  await expect(frame.locator('#p2-status')).toHaveText(
    JSON.stringify({ prev: { score: 7, empty: null }, missingFound: false, nextRev: 2 }),
  );

  // 4. Reload the entire page and confirm persisted value survives reload.
  await page.reload();
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await frame.getByRole('button', { name: 'Read Now' }).click();
  await expect(frame.locator('#status')).toHaveText(
    'read:{"score":9,"empty":null,"fromPage2":true}:rev2',
  );

  // 5. Publish v2 -> new version must NOT read old saved data until re-consented.
  await publishSite(
    api,
    { 'index.html': INDEX_HTML('Storage App v2'), 'page2.html': PAGE2_HTML },
    { artifact_id: v1.artifact_id, expected_version_id: v1.version_id },
  );
  await page.goto(`/a/${v1.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await expect(frame.getByRole('heading', { name: 'Storage App v2' })).toBeVisible();

  await frame.getByRole('button', { name: 'Read Now' }).click();
  await expect(frame.locator('#status')).toHaveText('err:permission_required');
  await expect(page.getByText(/Allow personal storage for v2\?/)).toBeVisible();
  await page.getByRole('button', { name: 'Allow for v2' }).click();

  await frame.getByRole('button', { name: 'Read Now' }).click();
  await expect(frame.locator('#status')).toHaveText(
    'read:{"score":9,"empty":null,"fromPage2":true}:rev2',
  );

  // 6. Settings -> Personal storage shows the artifact and clears only own data after confirmation.
  await page.goto('/settings/storage');
  await expect(page.getByRole('link', { name: 'Multi-page Storage App' })).toBeVisible();
  await page.getByRole('button', { name: 'Clear my data…' }).first().click();
  const confirm = page.getByRole('alertdialog');
  await confirm.getByRole('button', { name: 'Clear my data' }).click();
  await expect(confirm).not.toBeVisible();
});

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
  await dialog.getByRole('button', { name: 'Delete 2 versions' }).click();
  await expect(dialog).not.toBeVisible();

  // Only v3 remains in the version menu.
  await page.getByRole('button', { name: /^Choose version/ }).click();
  await expect(page.getByRole('menuitemradio', { name: /^v3/ })).toBeVisible();
  await expect(page.getByRole('menuitemradio', { name: /^v2/ })).toHaveCount(0);
  await expect(page.getByRole('menuitemradio', { name: /^v1/ })).toHaveCount(0);
});
