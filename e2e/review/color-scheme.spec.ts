import { expect, type Locator, type Page, test } from '@playwright/test';
import { bootstrap, publishInline } from '../support/in-page-api.ts';
import { reviewServer } from '../support/review-servers.ts';

// A browser whose own setting is dark. Playwright's `colorScheme` would not do: it sets the
// preference of every frame, whatever the page around the frame says, so it is off here.
test.use({
  colorScheme: null,
  launchOptions: { args: ['--blink-settings=preferredColorScheme=0'] },
});

const HEAD = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Page</title>';

/** Has a light and a dark look, and leaves the choice to the browser. */
const BOTH = `${HEAD}<style>
  :root { color-scheme: light dark }
  body { background: rgb(250, 240, 230) }
  @media (prefers-color-scheme: dark) { body { background: rgb(10, 20, 30) } }
</style><p>Both</p>`;

/** Knows nothing of dark mode and paints no background: black text on the browser's canvas. */
const PLAIN = `${HEAD}<p>Plain</p>`;

/** The color the screen shows near the lower right corner of `el`, away from any text. */
async function shownColor(page: Page, el: Locator): Promise<number[]> {
  const box = await el.boundingBox();
  if (box === null) throw new Error('The element is not shown');
  const clip = { x: box.x + box.width - 40, y: box.y + box.height - 40, width: 1, height: 1 };
  const png = (await page.screenshot({ clip })).toString('base64');
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const context = new OffscreenCanvas(1, 1).getContext('2d') as OffscreenCanvasRenderingContext2D;
    context.drawImage(image, 0, 0);
    return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }, png);
}

test('a page follows a dark browser in review, and one without dark styles stays readable', async ({
  page,
}) => {
  await bootstrap(page, reviewServer(test.info().project.name));
  const both = await publishInline(page, { 'index.html': BOTH });
  const plain = await publishInline(page, { 'index.html': PLAIN });
  expect(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(true);

  const frame = page.locator('iframe[sandbox]');
  await page.goto(`/a/${both.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await expect(frame.contentFrame().getByText('Both')).toBeVisible();
  expect(await shownColor(page, frame)).toEqual([10, 20, 30]);

  // As on its raw link: the browser keeps the canvas of such a page white.
  await page.goto(`/a/${plain.artifact_id}`);
  await expect(page.locator('[data-annotator="ready"]')).toBeVisible();
  await expect(frame.contentFrame().getByText('Plain')).toBeVisible();
  expect(await shownColor(page, frame)).toEqual([255, 255, 255]);
});
