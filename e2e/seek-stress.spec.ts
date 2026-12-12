import { expect, test, type Page } from '@playwright/test';
import { FIXTURE_BASE, fixtureMagnet, relayStack } from './support/fixtures';
import { selectAudio, selectSubtitle, wakeControls } from './support/player';

// Repeated seeking (ADR 0003 "Seek guard"): streaks of forward and backward seeks through every
// control, under iPad-like limits (Safari's SourceBuffer quota, a short buffer-ahead, a tight piece
// window) and a slow web seed, with recoveries forced in the middle. After every step the playhead
// is on the intended target (never 0 unless asked), the video plays on from there, no error card
// and no spinner is left, and the selected embedded subtitle track still shows its cue.
// e2e/fixtures/resume/movie.mkv: 40 s, embedded:4 "English" = one 1 s cue every 2 s ("English <i>"
// from 2i to 2i + 1 s).
//
// `SEEK_STRESS=<n>` repeats the core streak n times (e.g.
// `SEEK_STRESS=50 pnpm exec playwright test --project=webkit seek-stress -g stress`); each run that
// needed a recovery (a new MediaSource) prints `RECOVERED`.

const STRESS = Number(process.env.SEEK_STRESS || 0);

const video = (page: Page) => page.getByTestId('video');

interface State {
  t: number;
  seeking: boolean;
  paused: boolean;
  src: string;
  frames: number;
}
const state = (page: Page) =>
  video(page).evaluate((v: HTMLVideoElement): State => ({
    t: v.currentTime,
    seeking: v.seeking,
    paused: v.paused,
    src: v.src,
    frames: v.getVideoPlaybackQuality().totalVideoFrames,
  }));

interface Limits {
  /** iPad-like: quota, 4 s ahead, 64 KiB read cache, no read slack. */
  ipad?: boolean;
  /** Without the read cache: vbr.ts with it hangs WebKit's web process (CLAUDE.md "The start"). */
  noReadCache?: boolean;
  /** Each web seed request waits this long (ms): a slow swarm. */
  slowSeedMs?: number;
  subtitles?: boolean;
  /** Relay URL to play through (ADR 0006): the user's report was relay-backed. */
  relay?: string;
}

async function open(page: Page, magnet: string, file: string, limits: Limits = {}) {
  if (limits.ipad) {
    await page.addInitScript((readCache) => {
      localStorage.setItem('webtor:sb-quota-bytes', String(1024 * 1024));
      localStorage.setItem('webtor:buffer-ahead-s', '4');
      localStorage.setItem('webtor:read-slack-bytes', '0');
      if (readCache) localStorage.setItem('webtor:read-cache-bytes', String(64 * 1024));
    }, !limits.noReadCache);
  }
  if (!limits.subtitles) {
    await page.addInitScript(() => localStorage.setItem('webtor:subtitle-language', 'off'));
  }
  if (limits.relay) {
    await page.addInitScript((url) => localStorage.setItem('webtor:relay-url', url), limits.relay);
  }
  if (limits.slowSeedMs) {
    const ms = limits.slowSeedMs;
    // The fixture web seed, or the relay's (its own origin).
    const origin = limits.relay ? new URL(limits.relay).origin : FIXTURE_BASE;
    await page.route(`${origin}/**`, async (route) => {
      if (route.request().headers()['range']) await new Promise((r) => setTimeout(r, ms));
      await route.continue().catch(() => {});
    });
  }
  // A playhead that drops near 0 while the target is further on: the reported "reset to 0".
  await page.addInitScript(() => {
    const w = window as unknown as { __floor: number; __drops: string[] };
    w.__floor = 0;
    w.__drops = [];
    document.addEventListener(
      'timeupdate',
      (e) => {
        const v = e.target as HTMLVideoElement;
        if (w.__floor > 1.5 && v.currentTime < 0.5 && !v.seeking) {
          w.__drops.push(`${v.currentTime.toFixed(2)} (floor ${w.__floor.toFixed(1)})`);
        }
      },
      true,
    );
  });
  await page.goto(`./#magnet=${encodeURIComponent(magnet)}`);
  await expect(page.getByTestId('status')).toContainText(file);
  await expect.poll(async () => (await state(page)).t, { timeout: 45_000 }).toBeGreaterThan(0.5);
}

const setFloor = (page: Page, floor: number) =>
  page.evaluate((f) => ((window as unknown as { __floor: number }).__floor = f), floor);

/**
 * The playhead reached `target` (± 1 s; while playing it may have run on by `runOn` s) and, unless
 * paused, plays on with new frames; no error card, no spinner, no drop to 0 on the way.
 */
async function lands(page: Page, target: number, what: string, runOn = 6) {
  try {
    await landsOn(page, target, what, runOn);
  } catch (err) {
    const events = await page.evaluate(() => globalThis.__webtorEvents?.() ?? []).catch(() => []);
    console.log(`FAILED ${what}:\n${events.join('\n')}`);
    throw err;
  }
}

async function landsOn(page: Page, target: number, what: string, runOn: number) {
  await expect
    .poll(
      async () => {
        const s = await state(page);
        return s.seeking ? -1 : s.t;
      },
      { message: `${what}: lands on ${target.toFixed(1)}`, timeout: 40_000 },
    )
    .toBeGreaterThan(target - 1);
  const s = await state(page);
  expect(s.t, `${what}: not past ${target.toFixed(1)}`).toBeLessThan(target + runOn);
  // Close to the end it may end first: no frames to wait for.
  if (!s.paused && target < (await duration(page)) - 3) {
    await expect
      .poll(async () => (await state(page)).t, {
        message: `${what}: plays on`,
        timeout: 30_000,
      })
      .toBeGreaterThan(s.t + 0.5);
    // Counted from now: a restart or a recovery's new MediaSource can start the count over.
    const base = (await state(page)).frames;
    await expect
      .poll(async () => (await state(page)).frames, {
        message: `${what}: new frames`,
        timeout: 15_000,
      })
      .not.toBe(base);
  }
  await expect(page.getByTestId('error')).toHaveCount(0);
  await expect(page.getByTestId('centre'), `${what}: no spinner`).not.toHaveAttribute(
    'data-state',
    /loading|buffering/,
    { timeout: 20_000 },
  );
  const drops = await page.evaluate(() => (window as unknown as { __drops: string[] }).__drops);
  expect(drops, `${what}: never back to 0`).toEqual([]);
}

const duration = (page: Page) => video(page).evaluate((v: HTMLVideoElement) => v.duration);

type How = 'key' | 'bar' | 'script';

/** Seeks by `by` seconds (`key`: → / ← presses of 5 s) or to `to` (`bar`: a click on the seek bar). */
async function seek(page: Page, how: How, to: number) {
  if (how === 'script') {
    await video(page).evaluate((v: HTMLVideoElement, t) => (v.currentTime = t), to);
    return;
  }
  const d = await duration(page);
  await wakeControls(page);
  const bar = page.getByTestId('seek');
  const box = (await bar.boundingBox())!;
  await bar.click({ position: { x: (box.width * to) / d, y: box.height / 2 }, force: true });
}

/** `n` → (or ←) presses in a row, each `gapMs` apart; returns the target they add up to. */
async function keys(page: Page, n: number, forward: boolean, gapMs = 0): Promise<number> {
  const from = (await state(page)).t;
  for (let i = 0; i < n; i++) {
    await page.keyboard.press(forward ? 'ArrowRight' : 'ArrowLeft');
    if (gapMs) await page.waitForTimeout(gapMs);
  }
  return Math.min(await knownDuration(page), Math.max(0, from + (forward ? 5 : -5) * n));
}

/** The duration, once known: it reads NaN while a reopen's new MediaSource is not open yet. */
async function knownDuration(page: Page): Promise<number> {
  await expect.poll(() => duration(page), { message: 'duration known' }).toBeGreaterThan(0);
  return duration(page);
}

/** The selected embedded track shows "English <i>" at a paused check point on a cue. */
async function showsCue(page: Page, what: string) {
  await video(page).evaluate((v: HTMLVideoElement) => v.pause());
  // The cue at or before the playhead (the last starts at 38 s).
  const t = Math.floor(Math.min((await state(page)).t, 38.5) / 2) * 2 + 0.5;
  await video(page).evaluate((v: HTMLVideoElement, t) => (v.currentTime = t), t);
  await setFloor(page, t);
  await expect
    .poll(
      () =>
        video(page).evaluate((v: HTMLVideoElement) =>
          [...v.textTracks]
            .filter((x) => x.mode === 'showing')
            .flatMap((x) => [...(x.activeCues ?? [])].map((c) => (c as VTTCue).text)),
        ),
      { message: `${what}: cue at ${t}`, timeout: 20_000 },
    )
    .toContain(`English ${Math.floor(t / 2)}`);
  await video(page).evaluate((v: HTMLVideoElement) => v.play());
}

/** Seeks to `to` through `how` and checks it lands there. */
async function step(page: Page, how: How, to: number, what: string) {
  await setFloor(page, to);
  await seek(page, how, to);
  await lands(page, to, what);
}

async function streak(page: Page, n: number, forward: boolean, what: string, gapMs = 0) {
  if (forward) {
    const from = (await state(page)).t;
    await setFloor(page, from);
  } else await setFloor(page, 0);
  const target = await keys(page, n, forward, gapMs);
  await setFloor(page, target);
  await lands(page, target, what);
}

/** The core streak: one at a time like the report, then quick streaks of 5 both ways. */
async function core(page: Page) {
  await step(page, 'script', 2, 'start');
  for (let i = 0; i < 5; i++) await streak(page, 1, true, `→ ${i + 1} of 5`);
  await streak(page, 5, false, '5 × ← quick');
  await streak(page, 5, true, '5 × → quick', 120);
  await streak(page, 3, false, '3 × ←');
}

const resumeMagnet = () => fixtureMagnet('resume');

test.describe('seek stress', () => {
  test.describe.configure({ timeout: 240_000 });

  test.afterEach(async ({ page }, info) => {
    if (info.status === info.expectedStatus) return;
    const events = await page.evaluate(() => globalThis.__webtorEvents?.() ?? []).catch(() => []);
    const v = await video(page)
      .evaluate((v: HTMLVideoElement) => {
        const r = (b: TimeRanges) =>
          Array.from(
            { length: b.length },
            (_, i) => `${b.start(i).toFixed(2)}-${b.end(i).toFixed(2)}`,
          );
        return `t=${v.currentTime} rs=${v.readyState} seeking=${v.seeking} paused=${v.paused} ended=${v.ended} buffered=${r(v.buffered)}`;
      })
      .catch(() => '');
    console.log(`EVENTS ${info.title}: ${v}\n${events.join('\n')}`);
  });

  const cores: { name: string; magnet: () => Promise<string>; limits: () => Promise<Limits> }[] = [
    { name: 'web seed', magnet: resumeMagnet, limits: async () => ({}) },
    {
      name: 'relay',
      magnet: async () => (await relayStack()).resumeMagnet,
      limits: async () => ({ relay: (await relayStack()).noTranscodeRelayUrl }),
    },
  ];
  for (const c of cores) {
    test(`core (${c.name}): one → at a time, then quick streaks, iPad limits, slow data`, async ({
      page,
    }) => {
      const limits = { ipad: true, slowSeedMs: 150, ...(await c.limits()) };
      await open(page, await c.magnet(), 'movie.mkv', limits);
      await core(page);
    });

    for (let i = 0; i < STRESS; i++) {
      test(`core (${c.name}) stress ${i}`, async ({ page }) => {
        // Every player opens one MediaSource: more than one is a recovery (a reopen).
        await page.addInitScript(() => {
          const create = URL.createObjectURL;
          const w = window as unknown as { __mediaSources: number };
          w.__mediaSources = 0;
          URL.createObjectURL = (o: Blob | MediaSource) => {
            if (!(o instanceof Blob)) w.__mediaSources++;
            return create(o);
          };
        });
        const limits = { ipad: true, slowSeedMs: 150, ...(await c.limits()) };
        await open(page, await c.magnet(), 'movie.mkv', limits);
        await core(page);
        const opens = await page.evaluate(
          () => (window as unknown as { __mediaSources: number }).__mediaSources,
        );
        if (opens > 1) {
          const reopens = (await page.evaluate(() => globalThis.__webtorEvents?.() ?? [])).filter(
            (e) => / (reopen|guard|stuck-seek|decode-error|frozen|fail) /.test(e),
          );
          console.log(`RECOVERED ${c.name} ${i}: ${opens - 1} × ${reopens.join(' | ')}`);
        }
      });
    }
  }

  test('8 and 12 seeks in a row, by key and on the seek bar, with subtitles', async ({ page }) => {
    await open(page, await resumeMagnet(), 'movie.mkv', { ipad: true, subtitles: true });
    await selectSubtitle(page, { value: 'embedded:4' });
    await step(page, 'script', 1, 'start');
    await streak(page, 8, true, '8 × → quick');
    await showsCue(page, 'after 8 × →');
    await streak(page, 8, false, '8 × ← quick');
    await showsCue(page, 'after 8 × ←');
    // 12 × → from 1 s runs past the end: it ends there.
    await step(page, 'script', 1, 'back to 1 s');
    await streak(page, 12, true, '12 × → to the end');
    await expect
      .poll(() => video(page).evaluate((v: HTMLVideoElement) => v.ended), { timeout: 15_000 })
      .toBe(true);
    await step(page, 'bar', 10, 'bar back to 10 s');
    const d = await duration(page);
    for (const f of [0.25, 0.5, 0.75]) {
      await step(page, 'bar', d * f, `bar to ${f * 100} %`);
      await showsCue(page, `bar to ${f * 100} %`);
    }
    // Far jumps: +25 %, +50 %, then back.
    await step(page, 'bar', 5, 'bar to 5 s');
    await step(page, 'bar', 5 + d * 0.25, '+25 %');
    await step(page, 'bar', 5 + d * 0.75, '+50 %');
    await step(page, 'bar', 3, 'far back');
    await showsCue(page, 'after far jumps');
  });

  test('paused seeks land and stay paused', async ({ page }) => {
    await open(page, await resumeMagnet(), 'movie.mkv', { ipad: true, slowSeedMs: 100 });
    await video(page).evaluate((v: HTMLVideoElement) => v.pause());
    for (const t of [12, 24, 36, 6, 30]) {
      await step(page, 'script', t, `paused to ${t}`);
      await expect(page.getByTestId('centre')).toHaveAttribute('data-state', 'play');
      expect((await state(page)).paused).toBe(true);
    }
    await video(page).evaluate((v: HTMLVideoElement) => v.play());
    await lands(page, 30, 'plays from the last paused seek');
  });

  test('seeks while the previous one is still pending', async ({ page }) => {
    await open(page, await resumeMagnet(), 'movie.mkv', { ipad: true, slowSeedMs: 250 });
    for (const [a, b] of [
      [20, 30],
      [8, 34],
      [25, 4],
    ] as const) {
      await setFloor(page, Math.min(a, b));
      await seek(page, 'script', a);
      await page.waitForTimeout(80);
      await step(page, 'script', b, `${a} then ${b} at once`);
    }
  });

  test('a decode error and a frozen picture in the middle of a streak land on the target', async ({
    page,
  }) => {
    await open(page, await resumeMagnet(), 'movie.mkv', { ipad: true });
    await step(page, 'script', 3, 'start');
    await streak(page, 2, true, '2 × →');
    const target = await keys(page, 2, true);
    await video(page).evaluate((v: HTMLVideoElement) => {
      Object.defineProperty(v, 'error', {
        configurable: true,
        get: () => ({ code: 3, message: 'Failed to send data for decoding' }),
      });
      v.dispatchEvent(new Event('error'));
      Reflect.deleteProperty(v, 'error');
    });
    await setFloor(page, target);
    await lands(page, target, 'decode error mid-streak');
    await page.evaluate(() => localStorage.setItem('webtor:freeze-frames', '1'));
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('webtor:freeze-frames')), {
        timeout: 20_000,
      })
      .toBe('0');
    await streak(page, 2, false, '2 × ← after the frozen picture');
  });

  test('the element losing its position (reads 0, waits forever) reopens at the target', async ({
    page,
  }) => {
    // What WebKit/AVFoundation's element does when its media is torn down under a ManagedMediaSource
    // (ADR 0003 "The lost end", "Seek guard"): `currentTime` 0, `readyState` 1, `play()` pending,
    // no event.
    await page.addInitScript(() => {
      const proto = HTMLMediaElement.prototype;
      const ct = Object.getOwnPropertyDescriptor(proto, 'currentTime')!;
      const rs = Object.getOwnPropertyDescriptor(proto, 'readyState')!;
      const paused = Object.getOwnPropertyDescriptor(proto, 'paused')!;
      const play = proto.play;
      let lost: string | null = null;
      const isLost = (v: HTMLMediaElement) => lost !== null && v.src === lost;
      Object.assign(window, {
        __loseMedia: (v: HTMLMediaElement) => {
          proto.pause.call(v);
          lost = v.src;
        },
      });
      Object.defineProperty(proto, 'currentTime', {
        ...ct,
        get(this: HTMLMediaElement) {
          return isLost(this) ? 0 : ct.get!.call(this);
        },
        set(this: HTMLMediaElement, t: number) {
          if (!isLost(this)) ct.set!.call(this, t);
        },
      });
      Object.defineProperty(proto, 'readyState', {
        ...rs,
        get(this: HTMLMediaElement) {
          return isLost(this) ? 1 : rs.get!.call(this);
        },
      });
      Object.defineProperty(proto, 'paused', {
        ...paused,
        get(this: HTMLMediaElement) {
          return isLost(this) ? false : paused.get!.call(this);
        },
      });
      proto.play = function (this: HTMLMediaElement) {
        return isLost(this) ? new Promise<void>(() => {}) : play.call(this);
      };
    });
    await open(page, await resumeMagnet(), 'movie.mkv', { ipad: true });
    await step(page, 'script', 3, 'start');
    for (let i = 0; i < 4; i++) await streak(page, 1, true, `→ ${i + 1}`);
    const target = (await state(page)).t;
    const before = (await state(page)).src;
    await video(page).evaluate((v: HTMLVideoElement) =>
      (window as unknown as { __loseMedia(v: HTMLVideoElement): void }).__loseMedia(v),
    );
    await expect.poll(async () => (await state(page)).src, { timeout: 15_000 }).not.toBe(before);
    // The 0 the lost element read (the simulated report) is not the player's doing.
    await page.evaluate(() => ((window as unknown as { __drops: string[] }).__drops = []));
    await lands(page, target, 'after the element lost its position', 8);
  });

  test('a restart refused after a seek reopened the ended stream reopens at the target', async ({
    page,
  }) => {
    // WebKit's GStreamer backend can drop its end when a seek reopens the ended MediaSource; the
    // seek's restart then fails with InvalidStateError (ADR 0003 "Seek guard"). Simulated: the next
    // `abort()` on the MediaSource playing when `__refuseAbortOn` was set throws it.
    await page.addInitScript(() => {
      const abort = SourceBuffer.prototype.abort;
      const w = window as unknown as { __refuseAbortOn: string | null };
      w.__refuseAbortOn = null;
      SourceBuffer.prototype.abort = function (this: SourceBuffer) {
        const src = document.querySelector('video')?.src;
        if (w.__refuseAbortOn !== null && w.__refuseAbortOn === src) {
          w.__refuseAbortOn = null;
          throw new DOMException('The object is in an invalid state.', 'InvalidStateError');
        }
        abort.call(this);
      };
    });
    await open(page, await resumeMagnet(), 'movie.mkv', { ipad: true });
    await step(page, 'script', 36, 'near the end');
    await expect
      .poll(() => video(page).evaluate((v: HTMLVideoElement) => v.ended), { timeout: 30_000 })
      .toBe(true);
    const before = (await state(page)).src;
    await page.evaluate((src) => {
      (window as unknown as { __refuseAbortOn: string }).__refuseAbortOn = src;
    }, before);
    await setFloor(page, 0);
    const target = await keys(page, 3, false);
    await setFloor(page, target);
    await expect.poll(async () => (await state(page)).src, { timeout: 15_000 }).not.toBe(before);
    expect(
      await page.evaluate(
        () => (window as unknown as { __refuseAbortOn: string | null }).__refuseAbortOn,
      ),
    ).toBe(null);
    await lands(page, target, 'after the refused restart');
  });

  test('a MediaSource closed under the player while visible reopens at the target', async ({
    page,
  }) => {
    await open(page, await resumeMagnet(), 'movie.mkv', { ipad: true });
    await step(page, 'script', 22, 'far seek');
    const before = (await state(page)).src;
    const at = (await state(page)).t;
    await video(page).evaluate((v: HTMLVideoElement) => {
      HTMLMediaElement.prototype.removeAttribute.call(v, 'src');
      HTMLMediaElement.prototype.load.call(v);
    });
    await expect.poll(async () => (await state(page)).src, { timeout: 15_000 }).toMatch(/^blob:/);
    expect((await state(page)).src).not.toBe(before);
    await lands(page, at, 'after the MediaSource closed', 8);
  });

  test('back from the background mid-streak, the streak lands', async ({ page }) => {
    await open(page, await resumeMagnet(), 'movie.mkv', { ipad: true });
    await step(page, 'script', 3, 'start');
    const setVisible = (on: boolean) =>
      page.evaluate((on) => {
        const s = on ? 'visible' : 'hidden';
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => !on });
        document.dispatchEvent(new Event('visibilitychange'));
      }, on);
    const target = await keys(page, 3, true);
    await setVisible(false);
    await page.waitForTimeout(800);
    await setVisible(true);
    await setFloor(page, target);
    await lands(page, target, 'after the background');
    await streak(page, 3, false, '3 × ← after the background');
  });

  for (const file of ['vbr.mp4', 'vbr.ts', 'sample.mkv'] as const) {
    test(`streaks on ${file}`, async ({ page }) => {
      await open(page, await fixtureMagnet(file), file, {
        ipad: true,
        slowSeedMs: 100,
        noReadCache: file === 'vbr.ts',
      });
      if (file === 'sample.mkv') {
        // The Russian AC-3 track is transcoded in the browser.
        await selectAudio(page, { label: /Russian/ });
      }
      const d = await duration(page);
      await step(page, 'script', 1, 'start');
      await streak(page, Math.floor((d - 3) / 5), true, '→ to near the end');
      await streak(page, 2, false, '2 × ← from near the end');
      await step(page, 'script', d / 2, 'middle');
      await streak(page, 1, false, '←');
      await step(page, 'script', 0, 'back to 0, asked');
    });
  }
});

test.describe('seek stress on touch', () => {
  test.use({ hasTouch: true });
  test.describe.configure({ timeout: 180_000 });

  /** `count` quick taps on a side of the picture (a double-tap streak: 5, 15, 35 s…). */
  async function tapSide(page: Page, side: 'back' | 'forward', count: number) {
    const box = (await page.getByTestId('screen').boundingBox())!;
    const x = box.x + box.width * (side === 'back' ? 0.12 : 0.88);
    const y = box.y + box.height * 0.3;
    for (let i = 0; i < count; i++) {
      await page.touchscreen.tap(x, y);
      await page.waitForTimeout(80);
    }
  }

  test('double-tap streaks and the centre ±5 s buttons land', async ({ page }) => {
    await open(page, await resumeMagnet(), 'movie.mkv', { ipad: true, slowSeedMs: 100 });
    await step(page, 'script', 2, 'start');
    for (const [side, taps, by] of [
      ['forward', 2, 5],
      ['forward', 3, 15],
      ['back', 3, -15],
      ['forward', 4, 35],
    ] as const) {
      // Taps on the picture while the controls show only toggle them.
      await expect(page.getByTestId('controls')).toBeHidden({ timeout: 10_000 });
      const from = (await state(page)).t;
      const target = Math.min(await duration(page), Math.max(0, from + by));
      await setFloor(page, Math.min(from, target));
      await tapSide(page, side, taps);
      // The streak's taps go out as one seek a moment after the last (`SEEK_COALESCE_MS`).
      await page.waitForTimeout(800);
      await setFloor(page, target);
      await lands(page, target, `${taps} taps ${side}`);
      if (target > 30) await step(page, 'script', 6, 'back to 6 s');
    }
    // The centre's ±5 s buttons show with the controls (a tap in the middle).
    const box = (await page.getByTestId('screen').boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height * 0.2);
    const forward = page.getByTestId('seek-forward');
    await expect(forward).toBeVisible();
    const from = (await state(page)).t;
    for (let i = 0; i < 3; i++) await forward.tap();
    await setFloor(page, from + 15);
    await lands(page, from + 15, 'centre +5 s × 3');
  });
});
