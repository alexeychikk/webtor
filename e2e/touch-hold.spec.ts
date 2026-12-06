import { expect, test, type Page } from '@playwright/test';
import { fixtureMagnet } from './support/fixtures';

// Press and hold on touch (src/lib/player/touch-hold.ts) on e2e/fixtures/resume/movie.mkv (40 s):
// the right third plays at 2×, the left third rewinds at 2 s per second. Playwright has no touch
// hold, so the pointer events are dispatched (pointerType touch).

test.use({ hasTouch: true });

type Side = 'back' | 'middle' | 'forward';

const video = (page: Page) => page.getByTestId('video');
const prop = <K extends keyof HTMLVideoElement>(page: Page, k: K) =>
  video(page).evaluate((v: HTMLVideoElement, k) => v[k], k) as Promise<HTMLVideoElement[K]>;
const overlay = (page: Page) => page.getByTestId('hold-speed');

async function open(page: Page) {
  const magnet = await fixtureMagnet('resume');
  await page.goto(`./#magnet=${encodeURIComponent(magnet)}`);
  await expect(page.getByTestId('status')).toContainText('movie.mkv');
  await expect.poll(() => prop(page, 'currentTime'), { timeout: 30_000 }).toBeGreaterThan(0.5);
}

async function seekTo(page: Page, t: number) {
  await video(page).evaluate((v: HTMLVideoElement, t) => (v.currentTime = t), t);
  await expect.poll(() => prop(page, 'seeking')).toBe(false);
}

/** A touch pointer event at a side of the picture (well inside its third, above the centre). */
async function touch(page: Page, type: 'pointerdown' | 'pointerup', side: Side) {
  const box = (await page.getByTestId('screen').boundingBox())!;
  const fx = side === 'back' ? 0.12 : side === 'forward' ? 0.88 : 0.5;
  const x = box.x + box.width * fx;
  const y = box.y + box.height * 0.3;
  await page.evaluate(
    ({ type, x, y }) => {
      const target = document.elementFromPoint(x, y)!;
      const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y };
      target.dispatchEvent(
        new PointerEvent(type, { ...init, pointerId: 7, pointerType: 'touch', isPrimary: true }),
      );
    },
    { type, x, y },
  );
}

/** Counts `seeked` events on the video from now on (`window.__seeked`). */
async function countSeeks(page: Page) {
  await video(page).evaluate((v: HTMLVideoElement) => {
    const w = window as unknown as { __seeked: number };
    w.__seeked = 0;
    v.addEventListener('seeked', () => w.__seeked++);
  });
  return () => page.evaluate(() => (window as unknown as { __seeked: number }).__seeked);
}

test('a hold on the right plays at 2× until released; paused, it plays and pauses again', async ({
  page,
}) => {
  await open(page);
  const bar = page.getByTestId('controls');
  await expect(bar).toBeHidden({ timeout: 6_000 });

  await touch(page, 'pointerdown', 'forward');
  await expect.poll(() => prop(page, 'playbackRate')).toBe(2);
  await expect(overlay(page)).toHaveAttribute('data-side', 'forward');
  await expect(overlay(page)).toContainText('2×');
  const t0 = await prop(page, 'currentTime');
  await page.waitForTimeout(1000);
  // About 2 s of media in 1 s (loose: a busy machine plays slower).
  expect((await prop(page, 'currentTime')) - t0).toBeGreaterThan(1.3);
  await touch(page, 'pointerup', 'forward');
  expect(await prop(page, 'playbackRate')).toBe(1);
  await expect(overlay(page)).toHaveCount(0);
  // A hold is no tap: the controls stayed hidden, no seek streak, still playing.
  await page.waitForTimeout(500);
  await expect(bar).toBeHidden();
  await expect(page.getByTestId('seek-streak')).toHaveCount(0);
  expect(await prop(page, 'paused')).toBe(false);

  // Paused: the hold plays it at 2×, the release pauses it again.
  await video(page).evaluate((v: HTMLVideoElement) => v.pause());
  await touch(page, 'pointerdown', 'forward');
  await expect.poll(() => prop(page, 'paused')).toBe(false);
  expect(await prop(page, 'playbackRate')).toBe(2);
  await page.waitForTimeout(500);
  await touch(page, 'pointerup', 'forward');
  expect(await prop(page, 'paused')).toBe(true);
  expect(await prop(page, 'playbackRate')).toBe(1);
});

test('a hold on the left rewinds at 2 s per second, then plays on (or stays paused); stops at 0', async ({
  page,
}) => {
  await open(page);
  // Played from the start: the media behind the playhead is buffered (no restarts on the way back).
  await expect.poll(() => prop(page, 'currentTime'), { timeout: 20_000 }).toBeGreaterThan(7);
  const seeks = await countSeeks(page);

  await touch(page, 'pointerdown', 'back');
  await expect(overlay(page)).toHaveAttribute('data-side', 'back');
  await expect(overlay(page)).toContainText('2×');
  expect(await prop(page, 'paused')).toBe(true);
  expect(await prop(page, 'playbackRate')).toBe(1);
  const t0 = await prop(page, 'currentTime');
  await page.waitForTimeout(1500);
  const t1 = await prop(page, 'currentTime');
  // ~3 s back in 1.5 s, in steps that each show a frame (one seek each).
  expect(t0 - t1).toBeGreaterThan(2);
  expect(t0 - t1).toBeLessThan(4);
  expect(await seeks()).toBeGreaterThanOrEqual(4);
  await touch(page, 'pointerup', 'back');
  await expect(overlay(page)).toHaveCount(0);
  await expect.poll(() => prop(page, 'paused')).toBe(false);
  await expect.poll(() => prop(page, 'currentTime')).toBeGreaterThan(t1 + 0.3);
  expect(await prop(page, 'currentTime')).toBeLessThan(t1 + 3);
  await expect(page.getByTestId('controls')).toBeHidden({ timeout: 6_000 });

  // Paused: it stays paused; a long hold ends at 0.
  await video(page).evaluate((v: HTMLVideoElement) => v.pause());
  await seekTo(page, 1.5);
  await touch(page, 'pointerdown', 'back');
  await expect.poll(() => prop(page, 'currentTime')).toBe(0);
  await page.waitForTimeout(300);
  expect(await prop(page, 'currentTime')).toBe(0);
  await touch(page, 'pointerup', 'back');
  await page.waitForTimeout(300);
  expect(await prop(page, 'paused')).toBe(true);
  expect(await prop(page, 'currentTime')).toBe(0);
});

test('a hold in the middle does nothing; a slow tap on a side still toggles the controls', async ({
  page,
}) => {
  await open(page);
  const bar = page.getByTestId('controls');
  await expect(bar).toBeHidden({ timeout: 6_000 });

  // The middle: its tap shows the controls at once, holding changes nothing.
  await touch(page, 'pointerdown', 'middle');
  await expect(bar).toBeVisible();
  await page.waitForTimeout(800);
  await touch(page, 'pointerup', 'middle');
  await expect(overlay(page)).toHaveCount(0);
  expect(await prop(page, 'playbackRate')).toBe(1);
  expect(await prop(page, 'paused')).toBe(false);
  await expect(bar).toBeHidden({ timeout: 6_000 });

  // A side tap held past the double-tap window but released before a hold: a plain tap, on release
  // (timed in the page: a round trip per event could make it a hold).
  const box = (await page.getByTestId('screen').boundingBox())!;
  const shownBeforeUp = await page.evaluate(
    async ({ x, y }) => {
      const target = document.elementFromPoint(x, y)!;
      const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y };
      const send = (type: string) =>
        target.dispatchEvent(
          new PointerEvent(type, { ...init, pointerId: 8, pointerType: 'touch', isPrimary: true }),
        );
      send('pointerdown');
      await new Promise((resolve) => setTimeout(resolve, 380));
      const shown = document.querySelector('[data-testid="controls"]')!.classList.contains('shown');
      send('pointerup');
      return shown;
    },
    { x: box.x + box.width * 0.88, y: box.y + box.height * 0.3 },
  );
  expect(shownBeforeUp).toBe(false);
  await expect(bar).toBeVisible();
  await expect(overlay(page)).toHaveCount(0);
  expect(await prop(page, 'playbackRate')).toBe(1);
});
