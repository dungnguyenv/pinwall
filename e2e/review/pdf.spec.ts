import { expect, type Frame, type Page, test } from '@playwright/test';
import { bootstrap, publishUpload } from '../support/in-page-api.ts';
import { makePdf } from '../support/pdf.ts';
import { reviewServer } from '../support/review-servers.ts';

/** Two pages: Latin text in Helvetica, then Chinese text in a font the PDF does not embed. */
const PDF = makePdf([{ text: 'Hello Pinwall' }, { text: '你好世界', cjk: true }]);

const VIEW_ONLY = 'PDFs are view-only: no pins or comments.';
const PDF_FORMAT = 'PDF · View only';

/** Errors the page and its frames report: uncaught exceptions and console errors. */
function pageErrors(page: Page): string[] {
  const found: string[] = [];
  page.on('pageerror', (error) => found.push(`${error.name}: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') found.push(message.text());
  });
  return found;
}

/** The review frame, as a Frame of its own, once it shows a document of the grant. */
async function contentFrame(page: Page): Promise<Frame> {
  const handle = await page.locator('iframe[sandbox]').elementHandle();
  const frame = await handle?.contentFrame();
  if (!frame) throw new Error('The review frame has no document');
  return frame;
}

test.beforeEach(async ({ page }) => {
  await bootstrap(page, reviewServer(test.info().project.name));
});

test('a PDF shows read-only in the review frame, its text selectable, Chinese text too', async ({
  page,
}) => {
  const errors = pageErrors(page);
  const pdf = await publishUpload(page, { 'report.pdf': PDF });
  await page.goto('/');
  const artifact = page.locator(`main a[href="/a/${pdf.artifact_id}"]`);
  await expect(page.getByRole('radio', { name: 'Grid' })).toBeChecked();
  await expect(artifact.getByText(PDF_FORMAT)).toBeVisible();
  await page.getByRole('radio', { name: 'List' }).click();
  await expect(page.getByRole('radio', { name: 'List' })).toBeChecked();
  await expect(artifact.getByText(PDF_FORMAT)).toBeVisible();
  await artifact.click();
  const format = page.locator('main header').getByText(PDF_FORMAT, { exact: true });
  await expect(format).toBeVisible();
  const viewer = page.frameLocator('iframe[sandbox]');

  // The first page is drawn on its canvas, with its text in the text layer over it.
  const first = viewer.locator('.page[data-page-number="1"]');
  await expect(first.locator('canvas')).toBeVisible();
  await expect(first.locator('.textLayer')).toContainText('Hello Pinwall');
  await expect(viewer.getByText('1 / 2', { exact: true })).toBeVisible();

  // The text can be selected, as in any page.
  await first.locator('.textLayer span', { hasText: 'Hello Pinwall' }).click({ clickCount: 3 });
  const frame = await contentFrame(page);
  expect(await frame.evaluate(() => getSelection()?.toString() ?? '')).toContain('Hello Pinwall');

  // The second page renders when it scrolls into view; its text needs the packed character maps.
  await viewer.locator('[data-scroll]').evaluate((el) => el.scrollTo(0, el.scrollHeight));
  const second = viewer.locator('.page[data-page-number="2"]');
  await expect(second.locator('canvas')).toBeVisible();
  await expect(second.locator('.textLayer')).toContainText('你好世界');
  await expect(viewer.getByText('2 / 2', { exact: true })).toBeVisible();

  // Zoom leaves fitting to width; Fit to width brings it back.
  const fit = viewer.getByRole('button', { name: 'Fit to width' });
  await expect(fit).toHaveAttribute('aria-pressed', 'true');
  await viewer.getByRole('button', { name: 'Zoom in' }).click();
  await expect(fit).toHaveAttribute('aria-pressed', 'false');
  await fit.click();
  await expect(fit).toHaveAttribute('aria-pressed', 'true');

  // The review screen takes no comments on it, and says so; no overlay covers the viewer.
  await expect(page.getByRole('button', { name: 'Comment mode' })).toBeDisabled();
  await expect(page.getByText(VIEW_ONLY)).toBeVisible();
  await expect(page.locator('[data-point-overlay]')).toHaveCount(0);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();

  // PDF.js parsed the file in a worker of its own, started from the frame's opaque origin.
  expect(page.workers().some((worker) => worker.url().startsWith('blob:'))).toBe(true);

  await page.setViewportSize({ width: 320, height: 720 });
  await expect(format).toBeInViewport({ ratio: 1 });
  const version = page.getByRole('button', { name: 'Choose version, showing v1' });
  await expect
    .poll(async () => {
      const formatBox = await format.boundingBox();
      const versionBox = await version.boundingBox();
      return (
        formatBox !== null && versionBox !== null && formatBox.y >= versionBox.y + versionBox.height
      );
    })
    .toBe(true);
  expect(errors).toEqual([]);
});

test('from a PDF back to an HTML page of the same version, comments come back', async ({
  page,
}) => {
  const site = await publishUpload(page, {
    'index.html':
      '<!doctype html><html lang="en"><head><title>Report</title></head>' +
      '<body><p id="intro">The report is <a id="to-pdf" href="report.pdf">here</a>.</p></body></html>',
    'report.pdf': PDF,
  });
  await page.goto(`/a/${site.artifact_id}`);
  const toggle = page.getByRole('button', { name: 'Comment mode' });
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await expect(toggle).toBeEnabled();

  const viewer = page.frameLocator('iframe[sandbox]');
  await viewer.locator('#to-pdf').click();
  await expect(viewer.locator('.page[data-page-number="1"] .textLayer')).toContainText(
    'Hello Pinwall',
  );
  await expect(toggle).toBeDisabled();
  await expect(page.getByText(VIEW_ONLY)).toBeVisible();

  const frame = await contentFrame(page);
  await frame.evaluate(() => history.back());
  await expect(viewer.locator('#intro')).toBeVisible();
  await expect(toggle).toBeEnabled();
  await expect(page.getByText(VIEW_ONLY)).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
});

test('a PDF that cannot be read says so instead of showing an empty frame', async ({ page }) => {
  const broken = await publishUpload(page, { 'broken.pdf': Buffer.from('%PDF-1.4\nnot really') });
  await page.goto(`/a/${broken.artifact_id}`);
  const viewer = page.frameLocator('iframe[sandbox]');
  await expect(
    viewer.getByText("This PDF can't be shown here. The file may be damaged."),
  ).toBeVisible();
  await expect(viewer.getByRole('button', { name: 'Zoom in' })).toBeHidden();
});
