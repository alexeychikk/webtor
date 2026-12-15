import { expect, test, type Page } from '@playwright/test';
import { fixtureMagnet } from './support/fixtures';
import { openMenu, selectSubtitle } from './support/player';

// Container fullscreen at a tablet size with touch (ADR 0008 "Fullscreen layout", the iPad report "the picture shifts
// down a few seconds in"): the video is the whole screen element, the picture is letterboxed in it,
// and nothing the player does (controls hiding, menus, subtitles) or a viewport change (Safari's
// overlay hiding, rotation) moves it off-centre. The ASS canvas stays on the picture.

test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true });

const video = (page: Page) => page.getByTestId('video');
const canvas = (page: Page) => page.getByTestId('ass-canvas');

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Layout {
  viewport: Box;
  screen: Box;
  video: Box;
  /** Where `object-fit: contain` draws the picture inside the video element. */
  picture: Box;
  canvas: Box | null;
}

const layout = (page: Page): Promise<Layout> =>
  page.evaluate(() => {
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    const screen = document.querySelector('[data-testid="screen"]')!;
    const v = document.querySelector<HTMLVideoElement>('[data-testid="video"]')!;
    const c = document.querySelector('[data-testid="ass-canvas"]');
    const vb = box(v);
    const scale = Math.min(vb.width / v.videoWidth, vb.height / v.videoHeight);
    const w = v.videoWidth * scale;
    const h = v.videoHeight * scale;
    return {
      viewport: { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight },
      screen: box(screen),
      video: vb,
      picture: { x: vb.x + (vb.width - w) / 2, y: vb.y + (vb.height - h) / 2, width: w, height: h },
      canvas: c ? box(c) : null,
    };
  });

const near = (a: Box, b: Box, tolerance = 1) =>
  Math.abs(a.x - b.x) <= tolerance &&
  Math.abs(a.y - b.y) <= tolerance &&
  Math.abs(a.width - b.width) <= tolerance &&
  Math.abs(a.height - b.height) <= tolerance;

/** The screen fills the viewport, the video fills the screen, the ASS canvas sits on the picture. */
async function expectFilled(page: Page) {
  await expect
    .poll(async () => {
      const l = await layout(page);
      const ok =
        near(l.screen, l.viewport) &&
        near(l.video, l.screen) &&
        (l.canvas === null || near(l.canvas, l.picture, 2));
      return ok ? 'filled' : JSON.stringify(l);
    })
    .toBe('filled');
  return layout(page);
}

async function expectStill(page: Page, before: Layout) {
  const after = await expectFilled(page);
  expect(near(after.video, before.video), JSON.stringify({ before, after })).toBe(true);
  if (before.canvas && after.canvas) expect(near(after.canvas, before.canvas)).toBe(true);
}

/** A touch tap on the picture (left half, above the centre): shows the controls (3 s in fullscreen). */
async function tap(page: Page) {
  await page.evaluate(() => {
    const x = window.innerWidth * 0.4;
    const y = window.innerHeight * 0.3;
    const target = document.elementFromPoint(x, y)!;
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y };
    for (const type of ['pointerdown', 'pointerup']) {
      target.dispatchEvent(
        new PointerEvent(type, { ...init, pointerId: 9, pointerType: 'touch', isPrimary: true }),
      );
    }
  });
}

/** sample.mkv is 12 s: back to its start, playing, so the controls can auto-hide again. */
async function playFromStart(page: Page) {
  await video(page).evaluate(async (v: HTMLVideoElement) => {
    v.currentTime = 0.5;
    await v.play();
  });
}

/** Playing, the controls hide (3 s after a touch, 1 s after anything else in fullscreen). */
async function expectControlsHide(page: Page) {
  const { width, height } = page.viewportSize()!;
  await page.mouse.move(width * 0.4, height * 0.3);
  await playFromStart(page);
  await expect(page.getByTestId('controls')).toBeHidden({ timeout: 10_000 });
  await expect(page.getByTestId('screen')).toHaveClass(/idle/);
}

/**
 * A new viewport size while fullscreen. Chromium refuses to resize a fullscreen window, so there the
 * viewport is emulated (what the page sees is the same: a resize of the layout viewport).
 */
async function resizeViewport(
  page: Page,
  browserName: string,
  size: { width: number; height: number },
) {
  if (browserName !== 'chromium') return page.setViewportSize(size);
  // Kept attached: a detached session drops its override.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    ...size,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

const viewportMeta = (page: Page) =>
  page.evaluate(() => document.querySelector<HTMLMetaElement>('meta[name="viewport"]')!.content);

test('container fullscreen keeps the picture centred and still, at a tablet size with touch', async ({
  page,
  browserName,
}) => {
  const magnet = await fixtureMagnet('sample.mkv');
  await page.goto(`./#magnet=${encodeURIComponent(magnet)}`);
  await expect
    .poll(() => video(page).evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(0.3);
  await selectSubtitle(page, { label: 'Russian · ASS' });
  await expect(canvas(page)).toBeVisible({ timeout: 20_000 });

  const windowed = await layout(page);
  const windowedMeta = await viewportMeta(page);
  expect(windowedMeta).not.toContain('viewport-fit');

  await page.keyboard.press('f');
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute('data-testid')))
    .toBe('screen');
  // iPad: the page keeps the whole screen when Safari's status bar and overlay hide.
  await expect.poll(() => viewportMeta(page)).toContain('viewport-fit=cover');

  await tap(page);
  await expect(page.getByTestId('controls')).toBeVisible();
  const shown = await expectFilled(page);
  // Contain: the picture is centred and touches two opposite edges of the screen.
  expect(shown.picture.x - shown.screen.x).toBeCloseTo(
    shown.screen.x + shown.screen.width - (shown.picture.x + shown.picture.width),
    0,
  );
  expect(shown.picture.y - shown.screen.y).toBeCloseTo(
    shown.screen.y + shown.screen.height - (shown.picture.y + shown.picture.height),
    0,
  );
  expect(
    Math.abs(shown.picture.width - shown.screen.width) < 1 ||
      Math.abs(shown.picture.height - shown.screen.height) < 1,
  ).toBe(true);

  // The controls auto-hide (3 s after a touch) and come back: the picture stays.
  await expectControlsHide(page);
  await expectStill(page, shown);
  await tap(page);
  await expect(page.getByTestId('controls')).toBeVisible();
  await expectStill(page, shown);

  // A menu opening and closing (its trigger again: Escape would leave fullscreen in WebKit).
  await openMenu(page, 'subtitles');
  await expectStill(page, shown);
  await page.getByTestId('subtitles').click();
  await expect(page.locator('[data-player-menu]')).toHaveCount(0);
  await expectStill(page, shown);

  // Text cues instead of the canvas.
  await selectSubtitle(page, { label: 'English · SRT' });
  await expect(canvas(page)).toHaveCount(0);
  await expectStill(page, shown);
  await expectControlsHide(page);
  await expectStill(page, shown);
  await selectSubtitle(page, { label: 'Russian · ASS' });
  await expect(canvas(page)).toBeVisible({ timeout: 20_000 });
  await expectStill(page, shown);

  // The viewport changes under the fullscreen element (Safari's overlay going, a rotation):
  // the picture re-centres in the new size, the canvas follows it.
  for (const size of [
    { width: 1024, height: 744 },
    { width: 768, height: 1024 },
    { width: 1024, height: 768 },
  ]) {
    await resizeViewport(page, browserName, size);
    await expect
      .poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]))
      .toEqual([size.width, size.height]);
    const resized = await expectFilled(page);
    expect(resized.screen.width).toBeCloseTo(size.width, 0);
    expect(resized.screen.height).toBeCloseTo(size.height, 0);
    expect(resized.picture.y - resized.screen.y).toBeCloseTo(
      resized.screen.y + resized.screen.height - (resized.picture.y + resized.picture.height),
      0,
    );
  }
  expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(true);

  // Leaving fullscreen: the windowed layout and the page's viewport meta are as before.
  await page.keyboard.press('f');
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect.poll(() => viewportMeta(page)).toBe(windowedMeta);
  await expect.poll(async () => near((await layout(page)).video, windowed.video)).toBe(true);
});
