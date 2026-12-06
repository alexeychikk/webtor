import { describe, expect, it } from 'vitest';
import {
  HOLD_MOVE_PX,
  onPress,
  pressFor,
  rewindStep,
  rewindTarget,
  type Press,
  type PressEvent,
} from './touch-hold';
import { NO_TAPS, onTap } from './touch-seek';

const press: Press = { id: 1, x: 100, y: 50, side: 'forward', tapDue: false };

/** Runs `events` from `from`; returns every action type and the last press. */
function run(from: Press | null, events: PressEvent[]) {
  let state = from;
  const actions: string[] = [];
  for (const event of events) {
    const next = onPress(state, event);
    state = next.press;
    actions.push(next.action.type === 'hold' ? `hold:${next.action.side}` : next.action.type);
  }
  return { press: state, actions };
}

describe('pressFor', () => {
  it('starts a press on a first tap on a side only', () => {
    const first = onTap(NO_TAPS, 'back', 1000);
    expect(pressFor(first.action, 'back', 3, 10, 20)).toEqual({
      id: 3,
      x: 10,
      y: 20,
      side: 'back',
      tapDue: false,
    });
    // The second tap of a double-tap seeks: no hold from it.
    const second = onTap(first.state, 'back', 1100);
    expect(second.action.type).toBe('seek');
    expect(pressFor(second.action, 'back', 3, 10, 20)).toBeNull();
    // The middle third: a plain tap at once, no hold.
    const middle = onTap(NO_TAPS, 'middle', 1000);
    expect(pressFor(middle.action, null, 3, 10, 20)).toBeNull();
  });
});

describe('onPress', () => {
  it('a quick tap released before the double-tap window: its tap comes when the window ends', () => {
    expect(run(press, [{ type: 'up', id: 1 }, { type: 'tap-due' }]).actions).toEqual([
      'none',
      'tap',
    ]);
  });

  it('a slow tap (released after the window, before a hold): the tap comes on release', () => {
    const { actions, press: after } = run(press, [{ type: 'tap-due' }, { type: 'up', id: 1 }]);
    expect(actions).toEqual(['none', 'tap']);
    expect(after).toBeNull();
  });

  it('a hold is never a tap', () => {
    const { actions } = run(press, [
      { type: 'tap-due' },
      { type: 'hold-due' },
      { type: 'up', id: 1 },
    ]);
    expect(actions).toEqual(['none', 'hold:forward', 'none']);
  });

  it('a hold on the left rewinds', () => {
    expect(run({ ...press, side: 'back' }, [{ type: 'hold-due' }]).actions).toEqual(['hold:back']);
  });

  it(`moving more than ${HOLD_MOVE_PX} px ends the press (a due tap still comes)`, () => {
    const small = run(press, [{ type: 'move', id: 1, x: 106, y: 56 }, { type: 'hold-due' }]);
    expect(small.actions).toEqual(['none', 'hold:forward']);
    const far = run(press, [
      { type: 'tap-due' },
      { type: 'move', id: 1, x: 100, y: 61 },
      { type: 'hold-due' },
    ]);
    expect(far.actions).toEqual(['none', 'tap', 'none']);
  });

  it('ignores other pointers', () => {
    const { actions, press: after } = run(press, [
      { type: 'move', id: 2, x: 500, y: 500 },
      { type: 'up', id: 2 },
    ]);
    expect(actions).toEqual(['none', 'none']);
    expect(after).toEqual(press);
  });

  it('a hold timer after the press ended does nothing', () => {
    expect(run(null, [{ type: 'hold-due' }]).actions).toEqual(['none']);
  });
});

describe('rewind', () => {
  it('covers 2 s of media per second held, down to 0', () => {
    expect(rewindTarget(10, 0)).toBe(10);
    expect(rewindTarget(10, 250)).toBe(9.5);
    expect(rewindTarget(10, 1000)).toBe(8);
    expect(rewindTarget(10, 6000)).toBe(0);
    expect(rewindTarget(10, -5)).toBe(10);
  });

  it('steps to the target, one seek at a time', () => {
    expect(rewindStep(10, 200, 10, false)).toBeCloseTo(9.6);
    expect(rewindStep(10, 400, 9.6, true)).toBeNull();
    // A slow seek: the next step catches up in one seek.
    expect(rewindStep(10, 1000, 9.6, false)).toBe(8);
  });

  it('skips steps too small to seek, and stops at 0', () => {
    expect(rewindStep(10, 10, 10, false)).toBeNull();
    expect(rewindStep(1, 1000, 0.02, false)).toBe(0);
    expect(rewindStep(1, 2000, 0, false)).toBeNull();
  });
});
