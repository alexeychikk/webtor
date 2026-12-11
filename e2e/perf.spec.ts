import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { fixtureMagnet, RELAY_STACK_BASE } from './support/fixtures';
import { selectSubtitle } from './support/player';
import type { QualitySummary } from '../src/lib/player/playback-quality';

// Playback quality with fast data (ADR 0003 "Playback quality"): perf-1080p.mkv (30 s 1080p
// ~20 Mbit/s H.264, AC-3 5.1 transcoded in the browser, an ASS track) over the fixture server and
// over the relay stack, unthrottled. A stall there is the player's fault. The file isn't committed
// (~80 MB): `scripts/make-perf-fixture.sh` makes it, and these tests skip without it.
// The buffer-ahead target is cut to PERF_AHEAD_S (default 8 s) so the 30 s file plays in the steady
// state of a long one: appends wait for the playhead, then refill from the network. PERF_QUOTA_MB
// gives every SourceBuffer a Safari-like quota. PERF_SECONDS sets how long each plays (default 20);
// PERF_REPORT=1 prints the numbers.

const FIXTURE = resolve(import.meta.dirname, 'fixtures/perf-1080p.mkv');
const SECONDS = Number(process.env.PERF_SECONDS ?? 20);
const AHEAD_S = Number(process.env.PERF_AHEAD_S ?? 8);
const QUOTA_MB = Number(process.env.PERF_QUOTA_MB ?? 0);
/**
 * Dropped frames allowed on Chromium while it plays (software decode of 1080p on a shared CI
 * machine), with or without the styled ASS overlay (it draws only frames whose picture changed: ADR
 * 0004 "Redraws"). Counted from when the measuring starts: the start of playback, opening the menu
 * and the overlay's first second (wasm, fonts) drop frames once, which says nothing about playing on.
 */
const MAX_DROPPED_SHARE = 0.05;
/** How long the overlay draws before the measuring starts. */
const OVERLAY_SETTLE_MS = 1000;

test.skip(!existsSync(FIXTURE), 'no e2e/fixtures/perf-1080p.mkv: run scripts/make-perf-fixture.sh');

const quality = (page: Page) =>
  page.evaluate(() => globalThis.__webtorPlaybackQuality?.() ?? null) as Promise<QualitySummary>;

async function playFor(page: Page, url: string, magnet: string, name: string, subtitle?: string) {
  test.setTimeout((SECONDS + 90) * 1000);
  await page.addInitScript(
    ({ ahead, quota }) => {
      localStorage.setItem('webtor:buffer-ahead-s', String(ahead));
      if (quota) localStorage.setItem('webtor:sb-quota-bytes', String(quota * 1024 * 1024));
    },
    { ahead: AHEAD_S, quota: QUOTA_MB },
  );
  await page.goto(url);
  await page.getByLabel('Magnet link or info hash').fill(magnet);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  const video = page.getByTestId('video');
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 60_000 })
    .toBeGreaterThan(0.5);
  const chromium = test.info().project.name === 'chromium';
  if (subtitle) {
    await selectSubtitle(page, { value: subtitle });
    if (chromium) {
      await expect(page.getByTestId('ass-canvas')).toBeAttached({ timeout: 20_000 });
      await page.waitForTimeout(OVERLAY_SETTLE_MS);
    }
  }
  const before = await quality(page);
  const startedAt = Date.now();
  const samples: number[] = [];
  const busy: number[] = [];
  const dropped: number[] = [];
  /** Seconds ahead once the buffer first filled, while the file had more than the target left. */
  const steady: number[] = [];
  let target = AHEAD_S;
  let lastTime = 0;
  while (Date.now() - startedAt < SECONDS * 1000) {
    await page.waitForTimeout(500);
    const q = await quality(page);
    const { t, duration, ended } = await video.evaluate((v: HTMLVideoElement) => ({
      t: v.currentTime,
      duration: v.duration,
      ended: v.ended,
    }));
    samples.push(q.aheadS);
    busy.push(q.longTaskMs ?? 0);
    dropped.push(q.droppedFrames ?? 0);
    // The quota (PERF_QUOTA_MB) can lower the target the player keeps.
    target = Math.min(AHEAD_S, q.targetAheadS ?? AHEAD_S);
    if ((steady.length || q.aheadS >= target - 1) && t + target + 2 < duration)
      steady.push(q.aheadS);
    lastTime = t;
    if (ended) break;
  }
  const q = await quality(page);
  const droppedShare = q.totalFrames
    ? (q.droppedFrames! - before.droppedFrames!) / (q.totalFrames - before.totalFrames!)
    : null;
  const events = await page.evaluate(() => globalThis.__webtorEvents?.() ?? []);
  if (process.env.PERF_REPORT) {
    console.log(
      `perf ${name} ${test.info().project.name}: played to ${lastTime.toFixed(1)} s in ${(
        (Date.now() - startedAt) /
        1000
      ).toFixed(
        1,
      )} s; dropped while playing ${((droppedShare ?? 0) * 100).toFixed(1)} %; ahead/s ${samples.join(' ')}; long-task ms ${busy.join(' ')}; dropped ${dropped.join(' ')}\n${JSON.stringify(q)}\n${events.join('\n')}`,
    );
  }
  await expect(page.getByTestId('error')).toHaveCount(0);
  expect(q.underruns, `underruns: ${JSON.stringify(q.recentWaits)}`).toBe(0);
  expect(events.filter((e) => /reopen|guard|frozen|stuck/.test(e))).toEqual([]);
  // Playback kept real time: no stall long enough to fall seconds behind.
  expect(lastTime).toBeGreaterThan(Math.min(SECONDS, 29) - 3);
  // The buffer stays near its target: refills keep up with the playhead.
  expect(steady.length).toBeGreaterThan(0);
  expect(Math.min(...steady), `seconds ahead: ${samples.join(' ')}`).toBeGreaterThan(target / 2);
  if (chromium && droppedShare !== null) {
    expect(droppedShare, `dropped ${dropped.join(' ')}`).toBeLessThan(MAX_DROPPED_SHARE);
  }
  return q;
}

test('a high-bitrate file over the fixture server plays without stalls', async ({ page }) => {
  await playFor(page, './', await fixtureMagnet('perf-1080p.mkv'), 'web seed');
});

test('a high-bitrate file over a relay 80 ms away plays without stalls', async ({ page }) => {
  const res = await fetch(`${RELAY_STACK_BASE}/perf-magnet`);
  test.skip(!res.ok, 'the relay stack started before perf-1080p.mkv existed');
  const magnet = await res.text();
  const relayUrl = await (await fetch(`${RELAY_STACK_BASE}/perf-relay-url`)).text();
  await playFor(page, `./#relay=${encodeURIComponent(relayUrl)}`, magnet, 'relay');
});

test('a high-bitrate file with its ASS track drawn plays without stalls', async ({ page }) => {
  await playFor(page, './', await fixtureMagnet('perf-1080p.mkv'), 'ass', 'embedded:4');
});
