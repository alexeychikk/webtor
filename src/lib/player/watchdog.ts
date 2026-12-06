import type { RelayStats, RelayTotals } from '../torrent/relay';
import { formatSpeed } from './format';

/**
 * When to show the non-fatal `no-peers` and `stalled` notices (docs/decisions/0002). Pure: the
 * controller samples torrent stats once a second and asks this.
 */
export const NO_PEERS_AFTER_MS = 20_000;
export const STALLED_AFTER_MS = 30_000;

export interface WatchdogSample {
  /** ms since the torrent was added. */
  elapsed: number;
  hasMetadata: boolean;
  numPeers: number;
  /** ms without any received bytes while the player waited for data (see `nextStarvedFor`). */
  starvedFor: number;
}

export type WatchdogNotice = 'no-peers' | 'stalled' | null;

export function watchdogNotice(s: WatchdogSample): WatchdogNotice {
  if (!s.hasMetadata) {
    return s.numPeers === 0 && s.elapsed >= NO_PEERS_AFTER_MS ? 'no-peers' : null;
  }
  return s.starvedFor >= STALLED_AFTER_MS ? 'stalled' : null;
}

/** Below this a relay rate counts as nothing (bytes/s): keep-alives and stats, no payload. */
export const RELAY_FLOW_MIN = 1024;

/** What the relay's `/stats` says about the data flow (api 3 rates, ADR 0006). */
export interface RelayFlow {
  activePeers: number;
  /** From the relay's peers, bytes/s. */
  download: number;
  /** From the relay to the browser, bytes/s. */
  served: number;
}

export type StalledNotice =
  | 'stalled'
  | 'relay-swarm-stalled'
  | 'relay-not-serving'
  | 'relay-swarm-slow'
  | 'relay-not-answering';

/** The stalled notices: a relay one says which side is stuck. */
export const STALLED_NOTICES: readonly StalledNotice[] = [
  'stalled',
  'relay-swarm-stalled',
  'relay-not-serving',
  'relay-swarm-slow',
  'relay-not-answering',
];

/** `/stats` polls in a row without an answer after which the relay's last stats count as stale. */
export const RELAY_STATS_MAX_MISSES = 2;

/** A `/stats` answer's running totals, at `at` ms (the controller's clock). */
export interface RelaySample extends RelayTotals {
  at: number;
}

/**
 * The relay's samples of the last `STALLED_AFTER_MS` (one older as the base) after `sample`. A total
 * that went back (the relay restarted) starts them over.
 */
export function nextRelaySamples(
  samples: readonly RelaySample[],
  sample: RelaySample,
): RelaySample[] {
  const last = samples.at(-1);
  if (last && (sample.read < last.read || sample.served < last.served)) return [sample];
  const kept = [...samples, sample];
  const firstInWindow = kept.findIndex((s) => sample.at - s.at < STALLED_AFTER_MS);
  return kept.slice(Math.max(0, firstInWindow - 1));
}

/**
 * The relay's data flow for `stalledNotice`: `unreachable` once its `/stats` went unanswered
 * `RELAY_STATS_MAX_MISSES` times in a row (its last rates are stale then), null without its rates
 * (api < 3). Each rate is at least the average of its total over `samples` (the stalled window):
 * the relay serves a web-seed response in bursts, waiting seconds for each next chunk from a slow
 * swarm, and one poll's `servedRate` can read 0 between them.
 */
export function relayFlowOf(
  stats: RelayStats | null,
  misses: number,
  samples: readonly RelaySample[] = [],
): RelayFlow | 'unreachable' | null {
  if (misses >= RELAY_STATS_MAX_MISSES) return 'unreachable';
  if (!stats?.rates) return null;
  return {
    activePeers: stats.activePeers,
    download: Math.max(
      stats.rates.download,
      averageRate(samples, (s) => s.read),
    ),
    served: Math.max(
      stats.rates.served,
      averageRate(samples, (s) => s.served),
    ),
  };
}

function averageRate(samples: readonly RelaySample[], total: (s: RelaySample) => number): number {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || last.at <= first.at) return 0;
  return Math.max(0, (total(last) - total(first)) / ((last.at - first.at) / 1000));
}

/**
 * Which `stalled` notice to show: with a relay that reports its rates, the side that is stuck, and
 * the number for its message (`playbackErrorMessage`). Nothing from the relay's peers: the swarm
 * (`relay-swarm-stalled`, the peer count). The relay gets data but sends the browser none: the
 * relay (`relay-not-serving`, its download rate). Data reaches the browser, but no piece completed
 * in `STALLED_AFTER_MS`: a swarm too slow for the torrent's pieces (`relay-swarm-slow`, the rate).
 * The relay no longer answers `/stats`: the relay or the way to it (`relay-not-answering`).
 */
export function stalledNotice(relay: RelayFlow | 'unreachable' | null): {
  code: StalledNotice;
  detail?: string;
} {
  if (!relay) return { code: 'stalled' };
  if (relay === 'unreachable') return { code: 'relay-not-answering' };
  if (relay.served >= RELAY_FLOW_MIN) {
    return { code: 'relay-swarm-slow', detail: formatSpeed(relay.download) };
  }
  if (relay.download >= RELAY_FLOW_MIN) {
    return { code: 'relay-not-serving', detail: formatSpeed(relay.download) };
  }
  return { code: 'relay-swarm-stalled', detail: String(relay.activePeers) };
}

export interface StarvationSample {
  /** The player is waiting for data (opening the file or buffering). */
  waiting: boolean;
  /** `verifiedBytes(torrent)` now (only grows; `downloaded` drops when pieces are evicted). */
  downloaded: number;
  /** `verifiedBytes(torrent)` at the previous sample. */
  lastDownloaded: number;
  /** ms since the previous sample. */
  dt: number;
}

/**
 * Next `starvedFor`: grows while the player waits and no bytes arrive. Counted from bytes actually
 * received, not from `downloadSpeed`: a failing web seed is retried every ~10 s, and each attempt
 * blips the speed estimate above 0 without delivering any payload.
 */
export function nextStarvedFor(starvedFor: number, s: StarvationSample): number {
  if (!s.waiting || s.downloaded > s.lastDownloaded) return 0;
  return starvedFor + s.dt;
}

/** Reopens in a row after stuck seeks (`onStuckSeek`, WebKit) before the open fails instead. */
export const MAX_REOPENS = 3;

/**
 * A seek got stuck (`onStuckSeek`): the number of this reopen in a row, or null when the open
 * fails instead (`playback-failed`, with Retry). `count` = reopens in a row so far; `recovered` =
 * the player the last reopen opened has since completed a seek or played on, which ends the row.
 */
export function nextReopen(count: number, recovered: boolean): number | null {
  const n = (recovered ? 0 : count) + 1;
  return n <= MAX_REOPENS ? n : null;
}

/** A decode error within this many seconds of the last reopen's start is the same spot again. */
export const DECODE_SPOT_S = 5;

/**
 * The element failed to decode at `t` (`onDecodeError`): the number of this reopen in a row, or
 * null when the open fails instead. Like `nextReopen`, except that a reopened player that failed
 * again near where it was reopened (`at`, 0 = from the start; within `DECODE_SPOT_S`) did not
 * recover: media that can't be decoded there would otherwise reopen forever.
 */
export function nextDecodeReopen(
  count: number,
  recovered: boolean,
  at: number,
  t: number,
): number | null {
  return nextReopen(count, recovered && Math.abs(t - at) > DECODE_SPOT_S);
}

/** The playhead moving this far (s) without a new video frame is a frozen picture (`renderWatch`). */
export const FROZEN_AFTER_S = 2;

/** One look at the picture while the element plays (on `timeupdate`). */
export interface RenderSample {
  /** Element time. */
  time: number;
  /** Video frames the element has shown so far (any counter that only grows). */
  frames: number;
  /**
   * The picture should change: playing, not seeking, the page visible, and the video track has
   * media at the playhead (a video that ends before the audio shows no new frames, rightly).
   */
  active: boolean;
}

/** Where the frame count last changed: element time and the count then. */
export interface RenderMark {
  time: number;
  frames: number;
}

/**
 * The picture froze (WebKit/AVFoundation after a resume: time runs on, nothing is drawn; ADR 0003
 * "Frozen picture"): the playhead moved `FROZEN_AFTER_S` while active with the frame count still.
 * Returns the next mark (null while inactive: hidden, paused, seeking restart the watch) and whether
 * the picture counts as frozen now.
 */
export function renderWatch(
  mark: RenderMark | null,
  s: RenderSample,
): { mark: RenderMark | null; frozen: boolean } {
  if (!s.active) return { mark: null, frozen: false };
  if (!mark || s.frames !== mark.frames || s.time < mark.time) {
    return { mark: { time: s.time, frames: s.frames }, frozen: false };
  }
  return { mark, frozen: s.time - mark.time >= FROZEN_AFTER_S };
}

/**
 * A frozen-looking picture (`renderWatch`) that is one long frame (variable frame rate: a still
 * held for seconds): the frame at the playhead starts at `frameStart` (element time; null =
 * unknown), at or before where the count last moved (`markTime`), so no new frame was due.
 */
export function heldFrame(markTime: number, frameStart: number | null): boolean {
  return frameStart !== null && frameStart <= markTime + 0.05;
}
