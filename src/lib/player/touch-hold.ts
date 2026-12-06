/**
 * Press and hold on a side of the picture (pure, see touch-hold.test.ts; Player.svelte runs the
 * timers and the video).
 *
 * A first tap on a side (`onTap` → `wait`) starts a press. Held `HOLD_MS` without moving more
 * than `HOLD_MOVE_PX` it becomes a hold: the right side plays at `HOLD_RATE`×, the left side
 * rewinds in seeks at `HOLD_RATE` s per second (MSE can't play backwards). A hold is never a tap:
 * the plain tap a press would make once `DOUBLE_TAP_MS` passed waits for the release, and a hold
 * drops it. The middle third and taps of a double-tap streak start no press.
 */
import type { SeekSide, TapAction } from './touch-seek';

/** A press held this long without moving becomes a hold. */
export const HOLD_MS = 450;
/** Moving further than this (px) from where it went down ends a press: no hold. */
export const HOLD_MOVE_PX = 10;
/** Playback rate of a forward hold, and seconds rewound per second of a back hold. */
export const HOLD_RATE = 2;
/** A back hold looks for its next step this often (one seek at a time, see `rewindStep`). */
export const REWIND_TICK_MS = 200;
/** A rewind step shorter than this isn't worth a seek. */
const MIN_STEP_S = 0.05;

export interface Press {
  /** The pointer held down. */
  id: number;
  x: number;
  y: number;
  side: SeekSide;
  /** `DOUBLE_TAP_MS` passed: the press is a plain tap if it ends before it becomes a hold. */
  tapDue: boolean;
}

export type PressEvent =
  /** No second tap came within `DOUBLE_TAP_MS`. */
  | { type: 'tap-due' }
  /** `HOLD_MS` since the press went down. */
  | { type: 'hold-due' }
  | { type: 'move'; id: number; x: number; y: number }
  /** The pointer went up or was cancelled. */
  | { type: 'up'; id: number };

/** `tap`: the plain tap (controls on/off) is due now; `hold`: the hold starts on `side`. */
export type PressAction = { type: 'none' } | { type: 'tap' } | { type: 'hold'; side: SeekSide };

const NONE: PressAction = { type: 'none' };

/** The press a pointerdown starts: only a first tap on a side (`onTap` said `wait`). */
export function pressFor(
  action: TapAction,
  side: SeekSide | null,
  id: number,
  x: number,
  y: number,
): Press | null {
  if (action.type !== 'wait' || side === null) return null;
  return { id, x, y, side, tapDue: false };
}

/** Next press and what to do for `event`. */
export function onPress(
  press: Press | null,
  event: PressEvent,
): { press: Press | null; action: PressAction } {
  switch (event.type) {
    case 'tap-due':
      // A finger still down may become a hold: its tap waits for the release.
      return press
        ? { press: { ...press, tapDue: true }, action: NONE }
        : { press: null, action: { type: 'tap' } };
    case 'hold-due':
      return press
        ? { press: null, action: { type: 'hold', side: press.side } }
        : { press: null, action: NONE };
    case 'move': {
      if (!press || press.id !== event.id) return { press, action: NONE };
      const moved = Math.hypot(event.x - press.x, event.y - press.y) > HOLD_MOVE_PX;
      return moved ? release(press) : { press, action: NONE };
    }
    case 'up':
      return press && press.id === event.id ? release(press) : { press, action: NONE };
  }
}

function release(press: Press): { press: null; action: PressAction } {
  return { press: null, action: press.tapDue ? { type: 'tap' } : NONE };
}

/** Where a back hold from `from` (s) should be after `heldMs`: `HOLD_RATE` s per second, ≥ 0. */
export function rewindTarget(from: number, heldMs: number): number {
  return Math.max(0, from - (HOLD_RATE * Math.max(0, heldMs)) / 1000);
}

/**
 * The next seek of a back hold, or null: none while the last one runs (`seeking`), so slow seeks
 * make longer steps instead of piling up, and none once the playhead is there (it ends at 0).
 */
export function rewindStep(
  from: number,
  heldMs: number,
  current: number,
  seeking: boolean,
): number | null {
  if (seeking) return null;
  const target = rewindTarget(from, heldMs);
  const gap = current - target;
  return gap >= MIN_STEP_S || (target === 0 && current > 0) ? target : null;
}
