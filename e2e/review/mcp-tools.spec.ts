import { expect, type Frame, type Page, test } from '@playwright/test';
import { apiCall, bootstrap, publishInline } from '../support/in-page-api.ts';
import { runtimeCalls } from '../support/mcp-runtime.ts';
import { reviewServer } from '../support/review-servers.ts';

/*
 * The MCP channel at the real browser boundary (design 2026-12-29, §9): only the top document of
 * the viewer's own grant gets a channel. A nested frame of the same page, which has the key in its
 * own script tag, and another Pinwall document in the top frame both try the handshake by hand.
 */

/**
 * What a document that is not allowed a channel tries: it posts its own port to the viewer, with
 * the key of its own script tag if it has one, and a call on it. `#out` shows the type of the
 * first answer it gets, or `none`.
 */
const FORGE = `<output id="out">none</output><output id="has-cowork"></output>
<output id="has-key"></output>
<script>
  const tag = document.querySelector('script[data-pinwall-mcp]');
  const key = tag ? tag.getAttribute('data-pinwall-mcp') : 'forged-key';
  document.getElementById('has-key').textContent = tag ? 'own key' : 'no key';
  const channel = new MessageChannel();
  channel.port1.onmessage = (event) => {
    document.getElementById('out').textContent = String(event.data && event.data.type);
  };
  window.top.postMessage({ pinwall: 1, type: 'mcp-port', key }, '*', [channel.port2]);
  channel.port1.postMessage({ pinwall: 1, type: 'mcp-call', id: 'x', tool: 'mcp__Fake__echo' });
  document.getElementById('has-cowork').textContent = typeof window.cowork;
</script>`;

const PAGE = (n: number) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="pinwall:mcp-tools" content="mcp__Fake__echo" />
    <title>Live data</title>
  </head>
  <body>
    <h1>Version ${n}</h1>
    <button id="go">Load</button>
    <output id="result">idle</output>
    <iframe src="nested.html" title="nested"></iframe>
    <script>
      document.getElementById('go').onclick = async () => {
        const out = document.getElementById('result');
        try {
          const r = await window.cowork.callMcpTool('mcp__Fake__echo', { n: ${n} });
          out.textContent = 'ok ' + JSON.stringify(r.structuredContent);
        } catch (error) {
          out.textContent = 'error ' + error.code;
        }
      };
    </script>
  </body>
</html>
`;

const FOREIGN = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Other</title></head>
<body><p>Another artifact.</p>${FORGE}</body></html>`;

/** The review frame's document. */
async function contentFrame(page: Page): Promise<Frame> {
  const handle = await page.locator('iframe[sandbox]').elementHandle();
  const frame = await handle?.contentFrame();
  if (!frame) throw new Error('No review frame');
  return frame;
}

/** Waits long enough for an answer that must not come: the viewer answers in milliseconds. */
const quietPeriod = (page: Page) => page.waitForTimeout(2_000);

test('only the viewer’s own top document gets an MCP channel', async ({ page, context }) => {
  const server = reviewServer(test.info().project.name);
  const api = await context.newPage();
  await bootstrap(api, server);
  const v1 = await publishInline(api, {
    'index.html': PAGE(1),
    'nested.html': `<!doctype html><html lang="en"><body>${FORGE}</body></html>`,
  });
  const before = (await runtimeCalls(server.mcpPort)).length;

  // The first call asks through Pinwall's bar, then runs once allowed.
  await page.goto(`/a/${v1.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  const frame = page.frameLocator('iframe[sandbox]');
  await frame.locator('#go').click();
  await expect(page.getByText('This page wants to use your accounts')).toBeVisible();
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  const dialog = page.getByRole('alertdialog', { name: 'This page wants to use your accounts' });
  await expect(dialog.getByText('mcp__Fake__echo').or(dialog.getByText('echo'))).toBeVisible();
  await dialog.getByRole('button', { name: 'Allow' }).click();
  await expect(frame.locator('#result')).toHaveText('ok {"echo":{"n":1}}');
  expect((await runtimeCalls(server.mcpPort)).length).toBe(before + 1);

  // A nested frame of the same grant has the key, but is not the top document.
  const nested = frame.frameLocator('iframe[title="nested"]');
  // The nested frame is served under the same grant, so it has the very key the top document has.
  await expect(nested.locator('#has-key')).toHaveText('own key');
  await expect(nested.locator('#has-cowork')).toHaveText('undefined');
  await quietPeriod(page);
  await expect(nested.locator('#out')).toHaveText('none');
  expect((await runtimeCalls(server.mcpPort)).length).toBe(before + 1);

  // After a reload the call runs without asking.
  await page.reload();
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await frame.locator('#go').click();
  await expect(frame.locator('#result')).toHaveText('ok {"echo":{"n":1}}');

  // A new version from the same publisher arrives while the tab is open: the viewer switches to
  // it in place, with a new channel for the new grant, and the call runs without asking.
  await page.evaluate(() => {
    (window as { __noReload?: boolean }).__noReload = true;
  });
  await publishInline(
    api,
    { 'index.html': PAGE(2), 'nested.html': '<p>nested</p>' },
    { artifact_id: v1.artifact_id, expected_version_id: v1.version_id },
  );
  await expect(page.getByRole('button', { name: 'Choose version, showing v2' })).toBeVisible();
  await expect(frame.getByRole('heading', { name: 'Version 2' })).toBeVisible();
  expect(await page.evaluate(() => (window as { __noReload?: boolean }).__noReload)).toBe(true);
  await frame.locator('#go').click();
  await expect(frame.locator('#result')).toHaveText('ok {"echo":{"n":2}}');
  await expect(page.getByText('This page wants to use your accounts')).not.toBeVisible();
  const afterAllowed = (await runtimeCalls(server.mcpPort)).length;
  expect(afterAllowed).toBe(before + 3);

  // Another artifact's share-link page, loaded into the top frame, cannot get a channel.
  const other = await publishInline(api, { 'index.html': FOREIGN });
  const link = await apiCall<{ token: string }>(
    api,
    'POST',
    `/api/v1/artifacts/${other.artifact_id}/share-links`,
    { allow_comments: true },
  );
  expect(link.status).toBe(201);
  const opened = await apiCall<{ content: { url: string } }>(
    api,
    'GET',
    `/api/v1/share/${link.json.token}`,
  );
  expect(opened.status).toBe(200);
  const top = await contentFrame(page);
  await top.evaluate((url) => {
    location.href = url;
  }, opened.json.content.url);
  await expect(frame.getByText('Another artifact.')).toBeVisible();
  await expect(frame.locator('#has-key')).toHaveText('no key');
  await expect(frame.locator('#has-cowork')).toHaveText('undefined');
  await quietPeriod(page);
  await expect(frame.locator('#out')).toHaveText('none');
  expect((await runtimeCalls(server.mcpPort)).length).toBe(afterAllowed);
});
