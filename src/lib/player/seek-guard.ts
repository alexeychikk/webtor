/**
 * Seek guard (ADR 0003 "Seek guard"; pure, see seek-guard.test.ts): where the playhead should be
 * (`target`: the last seek's target, moved on by playback), and when the element has stopped
 * going there by itself, so the player opens the file again at the target.
 */
import { bufferedAhead, END_SLACK_S, type Ranges } from './buffer';

/** The element reads under this (s) while the target is at least `LOST_TARGET_S`: it lost it. */
export const LOST_TIME_S = 0.5;
export const LOST_TARGET_S = 1;
/** A lost position (`positionLost`) this long (ms) is acted on (a reopen's first read can be 0). */
export const LOST_AFTER_MS = 2000;
/** Waiting with the media at the playhead held in every SourceBuffer this long (ms) is stuck. */
export const HELD_STUCK_MS = 5000;
/** Media (s) every SourceBuffer must hold from the playhead on (less at the end) to count as held. */
export const HELD_AHEAD_S = 1;

/**
 * The element reads near 0 while the target is further on: WebKit/AVFoundation's element after its
 * media was torn down under a `ManagedMediaSource` (`currentTime` 0, `readyState` 1, no event,
 * `play()` pending for good). A seek to near 0 sets the target there, so it never counts.
 */
export function positionLost(target: number, time: number): boolean {
  return target >= LOST_TARGET_S && time < LOST_TIME_S;
}

/** Where the playhead should be, and whether the element lost it (sticky until the next seek). */
export interface Target {
  t: number;
  /** The element read near 0 against the target (`positionLost`) since the last seek. */
  lost: boolean;
  /** The element reported a real position (≥ `LOST_TARGET_S`) since the player opened. */
  positioned: boolean;
}

/** A seek written to `t` (any `currentTime` write): the new target. */
export const seekedTarget = (target: Target, t: number): Target => ({ ...target, t, lost: false });

/**
 * The target after a `timeupdate` at element time `time`: the playhead, except while seeking (the
 * seek's target stands). An element that read near 0 against the target once it had a real
 * position (`positionLost`) lost it: WebKit replays from 0 by itself, or its media was torn down.
 * That sticks, and the target stays, until the next seek: a playhead going on from 0 is no target.
 */
export function nextTarget(target: Target, time: number, seeking: boolean): Target {
  if (target.lost || seeking || !Number.isFinite(time)) return target;
  if (target.positioned && positionLost(target.t, time)) return { ...target, lost: true };
  return { t: time, lost: false, positioned: target.positioned || time >= LOST_TARGET_S };
}

/**
 * `ranges` holds the media at `t` and on for `HELD_AHEAD_S`, or up to the end (`duration`, less a
 * frame's slack) when that is closer.
 */
export function holdsAt(ranges: Ranges, t: number, duration: number): boolean {
  const toEnd = Number.isFinite(duration) ? duration - t - 0.1 : Infinity;
  const need = Math.max(0.05, Math.min(HELD_AHEAD_S, toEnd));
  return bufferedAhead(ranges, t) >= need;
}

/**
 * The playhead is in the last `END_SLACK_S` of the media: missing media there is the end, not a
 * hole (`recoverHole`). A restart there re-appended the last GOP into the ended stream, and WebKit
 * then sought to 0 by itself and played from there (the reported "reset to 0").
 */
export function atMediaEnd(t: number, duration: number): boolean {
  return Number.isFinite(duration) && t >= duration - END_SLACK_S;
}

/** A (re)opened player starts at least this far (s) before the end. */
export const START_BEFORE_END_S = 1;

/**
 * Where a new player starts for a start or reopen target `t`: `t`, but at least
 * `START_BEFORE_END_S` before the end. WebKit's GStreamer backend never completes the seek to
 * `duration` a fresh MediaSource starts with (the end it ends at after a streak there).
 */
export function startPoint(t: number | null, duration: number): number | null {
  if (t === null || !Number.isFinite(duration) || duration <= 0) return t;
  return Math.min(t, Math.max(0, duration - START_BEFORE_END_S));
}

/** One look at the element and its SourceBuffers (controller tick, ~1 s). */
export interface GuardSample {
  /** ms, any clock. */
  now: number;
  /** The MediaSource closed or the element plays another `src` (page visible, no element error). */
  closed: boolean;
  /** `positionLost(target, the element's own time)` while not seeking. */
  lost: boolean;
  /**
   * The element can't play on (`readyState` < HAVE_FUTURE_DATA, not seeking, not ended) although
   * every SourceBuffer holds the playhead (`holdsAt`).
   */
  waitingWithData: boolean;
}

export interface GuardState {
  lostSince: number | null;
  heldSince: number | null;
}

export const GUARD_IDLE: GuardState = { lostSince: null, heldSince: null };

export type GuardTrigger =
  'media-closed' | 'position-lost' | 'waiting-with-data' | 'end-reopen-failed';

/** A pipeline failure this long (ms) after a seek reopened the ended stream is that reopen's. */
export const END_REOPEN_FAIL_MS = 5000;

/**
 * A pipeline failed with `error` at `now` (ms) after a seek reopened the ended MediaSource at
 * `reopenedAt` (`MsePlayer.reopen`; null = none yet): reopen the file at the target instead of
 * failing. WebKit's GStreamer backend can drop its cached end at that reopen (the element reads 0),
 * and the seek's restart then fails with InvalidStateError. The 0 alone is no signal: it reads 0 for
 * a moment after most reopens, and the seek still works.
 */
export function endReopenFailed(error: unknown, reopenedAt: number | null, now: number): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return (
    name === 'InvalidStateError' &&
    reopenedAt !== null &&
    now >= reopenedAt &&
    now - reopenedAt <= END_REOPEN_FAIL_MS
  );
}

/**
 * What the guard does after `s`: nothing yet, or reopen the file at the target. A closed
 * MediaSource at once; a lost position after `LOST_AFTER_MS`; an element waiting on media it holds
 * after `HELD_STUCK_MS`.
 */
export function guardStep(
  state: GuardState,
  s: GuardSample,
): { state: GuardState; trigger: GuardTrigger | null } {
  const lostSince = s.lost ? (state.lostSince ?? s.now) : null;
  const heldSince = s.waitingWithData ? (state.heldSince ?? s.now) : null;
  const next = { lostSince, heldSince };
  if (s.closed) return { state: next, trigger: 'media-closed' };
  if (lostSince !== null && s.now - lostSince >= LOST_AFTER_MS) {
    return { state: next, trigger: 'position-lost' };
  }
  if (heldSince !== null && s.now - heldSince >= HELD_STUCK_MS) {
    return { state: next, trigger: 'waiting-with-data' };
  }
  return { state: next, trigger: null };
}
