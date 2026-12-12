import { test, type Browser, type Page } from '@playwright/test';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The page runs a script within `ms`: false once its web process hung. */
const answers = (page: Page, ms = 5000) =>
  Promise.race([page.evaluate(() => true).catch(() => true), sleep(ms).then(() => false)]);

/** Rejects once the page stops answering (checked every 2 s), else resolves once `done()`. */
async function hung(page: Page, done: () => boolean): Promise<void> {
  while (!done()) {
    await sleep(2000);
    if (!done() && !(await answers(page))) throw new Error('the page stopped answering');
  }
}

/**
 * Runs `steps` on `page`, and once more on a page of a new context if WebKit's web process hung
 * meanwhile: its main thread then sleeps on a lock for good (ADR 0003 "Web process hangs"), so no
 * script runs and no player can recover. Any other failure fails the test. `steps` sets up its page
 * itself (init scripts too): the new page shares nothing with `page`.
 */
export async function onLivePage(
  page: Page,
  browser: Browser,
  steps: (page: Page) => Promise<void>,
) {
  let done = false;
  try {
    const run = steps(page);
    run.catch(() => {});
    await Promise.race([run, hung(page, () => done)]).finally(() => (done = true));
  } catch (err) {
    if (await answers(page)) throw err;
    test.info().annotations.push({ type: 'web process hung', description: String(err) });
    const { viewport, userAgent, deviceScaleFactor, hasTouch, isMobile } = test.info().project.use;
    const context = await browser.newContext({
      baseURL: test.info().project.use.baseURL,
      viewport,
      userAgent,
      deviceScaleFactor,
      hasTouch,
      isMobile,
    });
    try {
      await steps(await context.newPage());
    } finally {
      await context.close();
    }
  }
}
