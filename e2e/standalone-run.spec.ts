import { expect, test } from '@playwright/test';
import { type Api, publishSite, setupAndSignIn } from './support/node-api.ts';
import { type RunningPinwall, startPinwall } from './support/pinwall-server.ts';

const PORT = Number(process.env.PINWALL_E2E_STANDALONE_PORT ?? 18092);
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

const STORAGE_APP_HTML = (label: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="pinwall-storage" content="1" />
    <title>${label}</title>
  </head>
  <body>
    <h1>${label}</h1>
    <div id="status">init</div>
    <div id="count">0</div>
    <div id="last-key">none</div>
    <button id="inc" type="button">Increment</button>
    <button id="save-standalone" type="button">Save Standalone</button>
    <button id="save-review" type="button">Save Review</button>
    <button id="read-now" type="button">Read Now</button>
    <button id="request-and-read" type="button">Request And Read</button>
    <script>
      const status = document.getElementById('status');
      const countEl = document.getElementById('count');
      const lastKeyEl = document.getElementById('last-key');
      let count = 0;
      const s = window.pinwall && window.pinwall.storage;

      window.addEventListener('keydown', (e) => {
        lastKeyEl.textContent = (e.altKey ? 'Alt+' : '') + (e.shiftKey ? 'Shift+' : '') + e.key;
      });

      document.getElementById('inc').addEventListener('click', () => {
        count += 1;
        countEl.textContent = String(count);
      });

      async function saveValue(payload) {
        try {
          const ok = await s.requestAccess();
          if (!ok) { status.textContent = 'declined'; return; }
          const cur = await s.get('progress');
          const rev = cur.found ? cur.revision : 0;
          const res = await s.set('progress', payload, { expectedRevision: rev });
          status.textContent = 'saved:rev' + res.revision;
        } catch (err) {
          status.textContent = 'err:' + (err && err.code);
        }
      }

      document.getElementById('save-standalone').addEventListener('click', () => {
        void saveValue({ from: 'standalone', step: 1 });
      });

      document.getElementById('save-review').addEventListener('click', () => {
        void saveValue({ from: 'review', step: 2 });
      });

      document.getElementById('read-now').addEventListener('click', async () => {
        try {
          const got = await s.get('progress');
          status.textContent = got.found
            ? 'read:' + JSON.stringify(got.value) + ':rev' + got.revision
            : 'missing';
        } catch (err) {
          status.textContent = 'err:' + (err && err.code);
        }
      });

      document.getElementById('request-and-read').addEventListener('click', async () => {
        try {
          const ok = await s.requestAccess();
          if (!ok) { status.textContent = 'declined'; return; }
          const got = await s.get('progress');
          status.textContent = got.found
            ? 'reconsented:' + JSON.stringify(got.value) + ':rev' + got.revision
            : 'missing';
        } catch (err) {
          status.textContent = 'err:' + (err && err.code);
        }
      });
    </script>
  </body>
</html>`;

const PLAIN_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Plain Interactive App</title>
  </head>
  <body>
    <h1>Plain Interactive App</h1>
    <div id="clicks">0</div>
    <button id="tap" type="button">Tap</button>
    <script>
      let n = 0;
      document.getElementById('tap').addEventListener('click', () => {
        n += 1;
        document.getElementById('clicks').textContent = String(n);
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

test('opens standalone from menu, shares personal storage with review viewer, re-consents on v2, and keeps /raw and non-HTML boundaries intact', async ({
  page,
  context,
}) => {
  await signInBrowser(page);

  const app = await publishSite(
    api,
    { 'index.html': STORAGE_APP_HTML('Standalone App v1') },
    { name: 'Standalone Storage App' },
  );
  const md = await publishSite(
    api,
    { 'index.md': '# Notes\n\nPlain markdown document.' },
    { name: 'Markdown Doc' },
  );

  // 1. Open from the review viewer's More actions menu into a new tab at stable `/a/:id/run`.
  await page.goto(`/a/${app.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).click();

  const [standalonePage] = await Promise.all([
    context.waitForEvent('page'),
    page.getByRole('menuitem', { name: 'Open standalone' }).click(),
  ]);
  await standalonePage.waitForLoadState('domcontentloaded');
  expect(standalonePage.url()).toBe(`${ORIGIN}/a/${app.artifact_id}/run`);

  const standaloneIframe = standalonePage.locator('iframe[sandbox]');
  await expect(standaloneIframe).toBeVisible();
  const standaloneFrame = standalonePage.frameLocator('iframe[sandbox]');
  await expect(standaloneFrame.getByRole('heading', { name: 'Standalone App v1' })).toBeVisible();

  // 2. Clean viewport, strict sandbox, no shell/comments/shortcuts, and no double scrollbars.
  await expect(standalonePage.getByRole('navigation')).toHaveCount(0);
  await expect(standalonePage.getByRole('button', { name: 'More actions' })).toHaveCount(0);
  await expect(standalonePage.getByRole('region', { name: 'Comments' })).toHaveCount(0);
  await expect(standalonePage.getByText(/Allow personal storage/)).toHaveCount(0);

  const sandboxAttr = await standaloneIframe.getAttribute('sandbox');
  expect(sandboxAttr).toContain('allow-scripts');
  expect(sandboxAttr).not.toContain('allow-same-origin');
  expect(sandboxAttr).not.toContain('allow-top-navigation');

  const viewport = standalonePage.viewportSize();
  const box = await standaloneIframe.boundingBox();
  if (viewport === null || box === null) {
    throw new Error('Expected non-null viewport and standalone iframe bounding box');
  }
  expect(Math.round(box.width)).toBe(viewport.width);
  expect(Math.round(box.height)).toBe(viewport.height);

  const hasHostOverflow = await standalonePage.evaluate(
    () => document.documentElement.scrollHeight > document.documentElement.clientHeight,
  );
  expect(hasHostOverflow).toBe(false);

  // Keyboard shortcuts belong to the artifact, never triggering review full screen or shortcuts dialog.
  await standaloneFrame.getByRole('button', { name: 'Increment' }).focus();
  await standalonePage.keyboard.press('?');
  await expect(standaloneFrame.locator('#last-key')).toHaveText('?');
  await expect(standalonePage.getByRole('dialog')).toHaveCount(0);

  // 3. Grant and write in standalone -> read in review viewer without re-prompt -> write in review -> reload standalone and read.
  await standaloneFrame.getByRole('button', { name: 'Save Standalone' }).click();
  await expect(standalonePage.getByText(/Allow personal storage for v1\?/)).toBeVisible();
  await standalonePage.getByRole('button', { name: 'Allow for v1' }).click();
  await expect(standaloneFrame.locator('#status')).toHaveText('saved:rev1');

  await page.reload();
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  const reviewFrame = page.frameLocator('iframe[sandbox]');
  await reviewFrame.getByRole('button', { name: 'Read Now' }).click();
  await expect(reviewFrame.locator('#status')).toHaveText(
    'read:{"from":"standalone","step":1}:rev1',
  );
  await expect(page.getByText(/Allow personal storage for v1\?/)).toHaveCount(0);

  await reviewFrame.getByRole('button', { name: 'Save Review' }).click();
  await expect(reviewFrame.locator('#status')).toHaveText('saved:rev2');

  await standalonePage.reload();
  await expect(standaloneFrame.getByRole('heading', { name: 'Standalone App v1' })).toBeVisible();
  await standaloneFrame.getByRole('button', { name: 'Read Now' }).click();
  await expect(standaloneFrame.locator('#status')).toHaveText(
    'read:{"from":"review","step":2}:rev2',
  );
  await expect(standalonePage.getByText(/Allow personal storage for v1\?/)).toHaveCount(0);

  // 4. Publish v2 live -> standalone switches to v2, blocks read until re-consent, then reads preserved data.
  await publishSite(
    api,
    { 'index.html': STORAGE_APP_HTML('Standalone App v2') },
    { artifact_id: app.artifact_id, expected_version_id: app.version_id },
  );
  await expect(standaloneFrame.getByRole('heading', { name: 'Standalone App v2' })).toBeVisible({
    timeout: 15_000,
  });
  await standaloneFrame.getByRole('button', { name: 'Read Now' }).click();
  await expect(standaloneFrame.locator('#status')).toHaveText('err:permission_required');

  await standaloneFrame.getByRole('button', { name: 'Request And Read' }).click();
  await expect(standalonePage.getByText(/Allow personal storage for v2\?/)).toBeVisible();
  await standalonePage.getByRole('button', { name: 'Allow for v2' }).click();
  await expect(standaloneFrame.locator('#status')).toHaveText(
    'reconsented:{"from":"review","step":2}:rev2',
  );
  await standalonePage.close();

  // 5. Historical version and non-HTML artifacts do not offer Open standalone; direct /run on Markdown refuses cleanly.
  await page.goto(`/a/${app.artifact_id}/v/1`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Open standalone' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.goto(`/a/${md.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Open standalone' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.goto(`/a/${md.artifact_id}/run`);
  await expect(page.getByText('Standalone view is for HTML pages')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);

  // 6. `/raw` remains untouched and injects neither the storage SDK nor the annotator.
  await page.goto(`/a/${app.artifact_id}/raw`);
  await expect(page.getByRole('heading', { name: 'Standalone App v2' })).toBeVisible();
  const rawProbe = await page.evaluate(() => ({
    hasPinwallGlobal: 'pinwall' in window,
    hasStorageScript: document.querySelector('script[data-pinwall-storage]') !== null,
    hasAnnotatorScript: document.querySelector('script[data-pinwall-annotator]') !== null,
  }));
  expect(rawProbe).toEqual({
    hasPinwallGlobal: false,
    hasStorageScript: false,
    hasAnnotatorScript: false,
  });
});

test('redirects signed-out direct /run visits back after sign-in, runs plain HTML without prompts, and stays usable after declining storage', async ({
  browser,
}) => {
  const plain = await publishSite(
    api,
    { 'index.html': PLAIN_HTML },
    { name: 'Plain Standalone HTML' },
  );
  const declinable = await publishSite(
    api,
    { 'index.html': STORAGE_APP_HTML('Declinable Storage App') },
    { name: 'Declinable App' },
  );

  const freshContext = await browser.newContext({ baseURL: ORIGIN });
  const page = await freshContext.newPage();
  try {
    // 1. Signed-out visit to `/a/:id/run` redirects to sign-in and returns to `/a/:id/run`.
    await page.goto(`/a/${plain.artifact_id}/run`);
    await expect(page).toHaveURL(
      new RegExp(`/signin\\?return_to=${encodeURIComponent(`/a/${plain.artifact_id}/run`)}$`),
    );
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${ORIGIN}/a/${plain.artifact_id}/run`);

    // 2. Plain HTML without storage meta runs cleanly with no storage prompt and working interactions.
    const plainFrame = page.frameLocator('iframe[sandbox]');
    await expect(plainFrame.getByRole('heading', { name: 'Plain Interactive App' })).toBeVisible();
    await expect(page.getByText(/Allow personal storage/)).toHaveCount(0);
    await plainFrame.getByRole('button', { name: 'Tap' }).click();
    await expect(plainFrame.locator('#clicks')).toHaveText('1');

    // 3. Declining personal storage keeps the page clean and usable; reloading lets the user allow later.
    await page.goto(`/a/${declinable.artifact_id}/run`);
    const appFrame = page.frameLocator('iframe[sandbox]');
    await expect(appFrame.getByRole('heading', { name: 'Declinable Storage App' })).toBeVisible();

    await appFrame.getByRole('button', { name: 'Save Standalone' }).click();
    await expect(page.getByText(/Allow personal storage for v1\?/)).toBeVisible();
    await page.getByRole('button', { name: 'Decline' }).click();
    await expect(appFrame.locator('#status')).toHaveText('declined');
    await expect(page.getByText(/Allow personal storage/)).toHaveCount(0);

    // Page stays fully interactive after declining, with no persistent overlay.
    await appFrame.getByRole('button', { name: 'Increment' }).click();
    await expect(appFrame.locator('#count')).toHaveText('1');

    // Reloading lets the user prompt again and allow personal storage.
    await page.reload();
    await expect(appFrame.getByRole('heading', { name: 'Declinable Storage App' })).toBeVisible();
    await appFrame.getByRole('button', { name: 'Save Standalone' }).click();
    await expect(page.getByText(/Allow personal storage for v1\?/)).toBeVisible();
    await page.getByRole('button', { name: 'Allow for v1' }).click();
    await expect(appFrame.locator('#status')).toHaveText('saved:rev1');
  } finally {
    await freshContext.close();
  }
});
