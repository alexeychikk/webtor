import { expect, test, type Page } from '@playwright/test';
import { fixtureMagnet } from './support/fixtures';

// iPadOS suspends a hidden tab: back on it, the MediaSource may be closed, the element failed or
// the buffer evicted (ManagedMediaSource), and after a reload the resumed start once played with a
// frozen picture while the time ran on (ADR 0003 "Background" and "Frozen picture"). The page's
// visibility is faked here (`document.visibilityState` + `visibilitychange`).
// e2e/fixtures/resume: movie.mkv (40 s) opens first.

const video = (page: Page) => page.getByTestId('video');
const currentTime = (page: Page) => video(page).evaluate((v: HTMLVideoElement) => v.currentTime);
const src = (page: Page) => video(page).evaluate((v: HTMLVideoElement) => v.src);
const frames = (page: Page) =>
  video(page).evaluate((v: HTMLVideoElement) => v.getVideoPlaybackQuality().totalVideoFrames);

async function open(page: Page, playedTo = 3) {
  const magnet = await fixtureMagnet('resume');
  await page.goto(`./#magnet=${encodeURIComponent(magnet)}`);
  await expect(page.getByTestId('status')).toContainText('movie.mkv');
  await expect.poll(() => currentTime(page), { timeout: 30_000 }).toBeGreaterThan(playedTo);
}

async function setVisible(page: Page, visible: boolean) {
  await page.evaluate((on) => {
    const state = on ? 'visible' : 'hidden';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => !on });
    document.dispatchEvent(new Event('visibilitychange'));
  }, visible);
}

/** The playhead moves on from at least `from` and the picture with it. */
async function playsOnFrom(page: Page, from: number) {
  await expect.poll(() => currentTime(page), { timeout: 30_000 }).toBeGreaterThan(from);
  const t = await currentTime(page);
  const f = await frames(page);
  await expect.poll(() => currentTime(page), { timeout: 20_000 }).toBeGreaterThan(t + 1.5);
  expect(await frames(page)).toBeGreaterThan(f + 10);
  await expect(page.getByTestId('error')).toHaveCount(0);
}

/** Every SourceBuffer the page adds, in `window.__sourceBuffers`. */
async function trackSourceBuffers(page: Page) {
  await page.addInitScript(() => {
    const all: SourceBuffer[] = [];
    Object.assign(window, { __sourceBuffers: all });
    const add = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (this: MediaSource, mime: string) {
      const sb = add.call(this, mime);
      all.push(sb);
      return sb;
    };
  });
}

test('a MediaSource closed in the background: back on the page, the file plays on from there', async ({
  page,
}) => {
  await open(page);
  const before = await src(page);
  const t = await currentTime(page);
  await setVisible(page, false);
  await video(page).evaluate((v: HTMLVideoElement) => {
    v.removeAttribute('src');
    v.load();
  });
  // Longer than a failure waits for the element's error (`ELEMENT_ERROR_WAIT_MS`).
  await page.waitForTimeout(1500);
  await expect(page.getByTestId('error')).toHaveCount(0);
  await setVisible(page, true);
  await expect.poll(() => src(page)).toMatch(/^blob:/);
  expect(await src(page)).not.toBe(before);
  await playsOnFrom(page, t - 1);
});

test('an element error in the background: back on the page, the file plays on from there', async ({
  page,
}) => {
  await open(page);
  const before = await src(page);
  const t = await currentTime(page);
  await setVisible(page, false);
  await video(page).evaluate((v: HTMLVideoElement) => {
    Object.defineProperty(v, 'error', {
      configurable: true,
      get: () => ({ code: 2, message: 'network error while suspended' }),
    });
    v.dispatchEvent(new Event('error'));
    Reflect.deleteProperty(v, 'error');
  });
  await page.waitForTimeout(500);
  await expect(page.getByTestId('error')).toHaveCount(0);
  await setVisible(page, true);
  await expect.poll(() => src(page)).not.toBe(before);
  await playsOnFrom(page, t - 1);
});

test('media evicted in the background is appended again, and play goes on', async ({ page }) => {
  await trackSourceBuffers(page);
  await open(page);
  await video(page).evaluate((v: HTMLVideoElement) => v.pause());
  const t = await currentTime(page);
  await setVisible(page, false);
  // What a ManagedMediaSource may do to a hidden page: evict everything.
  await page.evaluate(async () => {
    const all = (window as unknown as { __sourceBuffers: SourceBuffer[] }).__sourceBuffers;
    const live = all.filter((sb) => {
      try {
        return sb.buffered.length >= 0;
      } catch {
        return false;
      }
    });
    for (const sb of live) {
      while (sb.updating)
        await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
      sb.remove(0, Infinity);
      await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
    }
  });
  expect(await video(page).evaluate((v: HTMLVideoElement) => v.buffered.length)).toBe(0);
  await setVisible(page, true);
  await video(page).evaluate((v: HTMLVideoElement) => void v.play());
  await playsOnFrom(page, t + 0.5);
});

test('a frozen picture opens the file again at the playhead, and it plays on', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('webtor:freeze-frames', '1'));
  // Before the watchdog's 2 s.
  await open(page, 0.2);
  const before = await src(page);
  // Reported (after a seek in place that didn't help): the count went down.
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('webtor:freeze-frames')), {
      timeout: 20_000,
    })
    .toBe('0');
  await expect.poll(() => src(page)).not.toBe(before);
  // Reopened where it froze (at least 2 s in), not at the start.
  await playsOnFrom(page, 2);
});

test('a picture that keeps freezing ends in the error card', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('webtor:freeze-frames', '9'));
  await open(page);
  await expect(page.getByTestId('error')).toBeVisible({ timeout: 45_000 });
  await expect(page.getByTestId('error')).toContainText('froze');
  await expect(page.getByTestId('retry')).toBeVisible();
});

test('a reload resumes at the saved position with a moving picture', async ({ page }) => {
  const frozen: string[] = [];
  page.on('console', (m) => {
    if (/picture frozen/.test(m.text())) frozen.push(m.text());
  });
  await open(page);
  await video(page).evaluate((v: HTMLVideoElement) => (v.currentTime = 20));
  await expect.poll(() => currentTime(page), { timeout: 20_000 }).toBeGreaterThan(21);
  await page.reload();
  await expect(page.getByTestId('status')).toContainText('movie.mkv');
  await playsOnFrom(page, 20);
  // It played from the start of the resume, not after the frozen-picture reopen.
  expect(frozen).toEqual([]);
});
