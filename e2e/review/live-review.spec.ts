import { expect, type Page, test } from '@playwright/test';
import { apiCall, bootstrap, OWNER, publishInline } from '../support/in-page-api.ts';
import { reviewServer } from '../support/review-servers.ts';

declare global {
  interface Window {
    /** Set by the test on the review tab; a reload of the app would drop it. */
    __noReload?: boolean;
  }
}

/** The artifact of both versions: only the heading's color changes between them. */
const PAGE = (color: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Pricing</title>
  </head>
  <body>
    <h1 style="color:${color}">Pricing</h1>
    <p id="p">The plan costs <span id="price">10 USD per month</span> for everyone.</p>
  </body>
</html>
`;

test('the artifact can return focus to the review keyboard shortcuts', async ({
  page,
  context,
}) => {
  const api = await context.newPage();
  await bootstrap(api, reviewServer(test.info().project.name));
  const version = await publishInline(api, {
    'index.html': PAGE('#222222').replace('</body>', '<label>Coupon <input></label></body>'),
  });

  await page.goto(`/a/${version.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  const frame = page.frameLocator('iframe[sandbox]');
  const input = frame.getByRole('textbox', { name: 'Coupon' });
  const hint = page.getByText(/Return to review controls/);
  await expect(hint).not.toBeVisible();

  await input.click();
  await expect(hint).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(input).toBeFocused();

  // The hint leaves by itself while the artifact keeps focus; the shortcut still works.
  await expect(hint).not.toBeVisible();
  await expect(input).toBeFocused();

  await page.keyboard.press('Alt+Shift+KeyR');
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
  await input.click();
  await expect(hint).toBeVisible();
  await page.keyboard.press('Alt+Shift+KeyR');
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
  await expect(hint).not.toBeVisible();
  await page.keyboard.press('?');
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
});

test('a read-only share can be saved after login and opens the same version in review', async ({
  browser,
  page,
}) => {
  const owner = await browser.newPage();
  const server = reviewServer(test.info().project.name);
  let shareUrl: string;
  let artifactId: string;
  try {
    await bootstrap(owner, server);
    const v1 = await publishInline(owner, { 'index.html': PAGE('#222222') });
    artifactId = v1.artifact_id;
    await publishInline(
      owner,
      { 'index.html': PAGE('#c00000') },
      {
        artifact_id: artifactId,
        expected_version_id: v1.version_id,
      },
    );
    const share = await apiCall<{ viewer_url: string }>(
      owner,
      'POST',
      `/api/v1/artifacts/${artifactId}/share-links`,
      { version_id: v1.version_id },
    );
    expect(share.status).toBe(201);
    shareUrl = share.json.viewer_url;
  } finally {
    await owner.close();
  }

  await page.goto(shareUrl);
  await expect(
    page.frameLocator('iframe[sandbox]').getByRole('heading', { name: 'Pricing' }),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Sign in' }).click();
  await page.getByLabel('Password').fill(OWNER.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(shareUrl);
  const review = page.getByRole('link', { name: 'Open review' });
  await expect(review).toHaveAttribute('href', `/a/${artifactId}/v/1`);
  await page.getByRole('button', { name: 'Save share link' }).click();
  await page.getByRole('link', { name: 'View saved links' }).click();
  const saved = page.getByRole('main').getByRole('link', { name: 'Pricing' });
  await expect(saved).toHaveAttribute('href', shareUrl);
  await page.getByRole('button', { name: 'Remove saved link for Pricing' }).click();
  await expect(page.getByText('No saved share links')).toBeVisible();
});

test('an artifact external action can be configured, opened from the review controls and removed', async ({
  page,
}) => {
  await bootstrap(page, reviewServer(test.info().project.name));
  const version = await publishInline(page, { 'index.html': PAGE('#222222') });
  const href = 'https://example.test/request-review';
  await page.goto(`/a/${version.artifact_id}`);
  const configure = async () => {
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Configure external action…' }).click();
    return page.getByRole('dialog', { name: 'External action' });
  };
  const dialog = await configure();
  await dialog.getByRole('textbox', { name: 'Button label' }).fill('Request review');
  await dialog.getByRole('textbox', { name: 'Destination URL' }).fill(href);
  await dialog.getByRole('button', { name: 'Save action' }).click();

  const action = page.getByRole('link', { name: 'Request review' });
  await expect(action).toHaveAttribute('href', href);
  await expect(action).toHaveAttribute('target', '_blank');
  await expect(action).toHaveAttribute('rel', 'noopener noreferrer');

  await page.setViewportSize({ width: 360, height: 740 });
  await page.getByRole('button', { name: 'More actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Request review' })).toHaveAttribute(
    'href',
    href,
  );
  await page.keyboard.press('Escape');
  const editing = await configure();
  await editing.getByRole('button', { name: 'Remove action' }).click();
  await expect(editing).not.toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Request review' })).not.toBeVisible();
});

/** Collects the Content Security Policy reports the page logs to its console, frames included. */
function cspErrors(page: Page): string[] {
  const found: string[] = [];
  page.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) found.push(m.text());
  });
  return found;
}

test('a comment pinned on v1 follows the artifact to v2 and shows resolved in v2', async ({
  page,
  context,
}) => {
  // A second tab does the agent's part, so the review tab is never touched by it.
  const api = await context.newPage();
  await bootstrap(api, reviewServer(test.info().project.name));
  const v1 = await publishInline(api, { 'index.html': PAGE('#222222') });

  await page.goto(`/a/${v1.artifact_id}`);
  await page.evaluate(() => {
    window.__noReload = true;
  });
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();

  // Pin a comment on the price by selecting its words in comment mode.
  await page.getByRole('button', { name: 'Comment mode' }).click();
  await expect(page.getByRole('button', { name: 'Comment mode' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const frame = page.frameLocator('iframe[sandbox]');
  const box = await frame.locator('#price').boundingBox();
  if (box === null) throw new Error('The price is not on screen');
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.getByRole('textbox', { name: 'Comment' }).fill('Make the price bold');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();

  const card = page.locator('article[data-thread-id]', { hasText: 'Make the price bold' });
  const id = await card.getAttribute('data-thread-id');
  if (id === null) throw new Error('The thread card has no id');
  const pin = frame.locator(`pinwall-overlay [data-pin-id="${id}"]`);
  await expect(pin).toHaveText('1');
  const before = await page.locator('iframe[sandbox]').getAttribute('src');
  if (before === null) throw new Error('The review frame has no src');

  // v2 arrives through the API while the tab is open: the tab follows it without a reload.
  await publishInline(
    api,
    { 'index.html': PAGE('#c00000') },
    { artifact_id: v1.artifact_id, expected_version_id: v1.version_id },
  );
  await expect(page.getByRole('button', { name: 'Choose version, showing v2' })).toBeVisible();
  expect(await page.evaluate(() => window.__noReload)).toBe(true);
  await expect(page.locator('iframe[sandbox]')).not.toHaveAttribute('src', before);
  await expect(frame.locator('h1')).toHaveCSS('color', 'rgb(192, 0, 0)');

  // The pin is anchored on v2's page too.
  await expect(pin).toHaveText('1');
  await expect(card).not.toContainText("Couldn't find this");

  // The agent resolves the thread; the open tab says where.
  expect((await apiCall(api, 'POST', `/api/v1/comments/${id}/resolve`, {})).status).toBe(200);
  await expect(card).toContainText('Resolved in v2');
  await expect(pin).toHaveAttribute('data-resolved', /.*/);
  expect(await page.evaluate(() => window.__noReload)).toBe(true);

  // Comparing v1 with v2 lists the thread, marked as resolved by the change, and leads back to it.
  await page.goto(`/a/${v1.artifact_id}/compare`);
  const comments = page.getByRole('region', { name: 'Comments' });
  await comments.getByRole('radio', { name: /^Resolved/ }).click();
  const row = comments.getByRole('link', { name: 'Comment 1 on v1 by Ada' });
  await expect(row.locator('mark')).toHaveText('Resolved in v2');
  await row.click();
  await expect(page).toHaveURL(new RegExp(`/a/${v1.artifact_id}/v/1\\?comment=${id}$`));
  await expect(card).toHaveAttribute('aria-current', 'true');
  await expect(pin).toHaveText('1');
});

test('the review page fits a 360 px phone', async ({ page, context }) => {
  const csp = cspErrors(page);
  const api = await context.newPage();
  await bootstrap(api, reviewServer(test.info().project.name));
  const v1 = await publishInline(api, { 'index.html': PAGE('#222222') });

  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`/a/${v1.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(await fits()).toBe(true);

  await page.getByRole('button', { name: /^Comments(, \d+ open)?$/ }).click();
  await expect(page.getByRole('dialog', { name: 'Comments' })).toBeVisible();
  expect(await fits()).toBe(true);
  expect(csp).toEqual([]);
});

test('the compare page and its comments fit a 360 px phone', async ({ page, context }) => {
  const api = await context.newPage();
  await bootstrap(api, reviewServer(test.info().project.name));
  const v1 = await publishInline(api, { 'index.html': PAGE('#222222') });
  await publishInline(
    api,
    { 'index.html': PAGE('#c00000') },
    { artifact_id: v1.artifact_id, expected_version_id: v1.version_id },
  );

  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`/a/${v1.artifact_id}/compare`);
  await expect(page.getByRole('region', { name: 'v2' })).toBeVisible();
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(await fits()).toBe(true);

  await page.getByRole('button', { name: /^Comments, \d+ open$/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Comments' });
  await expect(sheet.getByRole('radiogroup', { name: 'Filter comments' })).toBeVisible();
  expect(await fits()).toBe(true);
});
