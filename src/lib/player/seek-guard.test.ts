import { describe, expect, it } from 'vitest';
import {
  atMediaEnd,
  END_REOPEN_FAIL_MS,
  endReopenFailed,
  GUARD_IDLE,
  HELD_STUCK_MS,
  LOST_AFTER_MS,
  guardStep,
  holdsAt,
  nextTarget,
  positionLost,
  seekedTarget,
  startPoint,
  type GuardSample,
  type GuardState,
} from './seek-guard';

const ranges = (...r: [number, number][]) => ({
  length: r.length,
  start: (i: number) => r[i]![0],
  end: (i: number) => r[i]![1],
});

describe('positionLost', () => {
  it('is the element reading near 0 while the target is further on', () => {
    expect(positionLost(30, 0)).toBe(true);
    expect(positionLost(30, 0.4)).toBe(true);
    expect(positionLost(30, 29.5)).toBe(false);
  });
  it('never when the user went to (near) 0', () => {
    expect(positionLost(0, 0)).toBe(false);
    expect(positionLost(0.8, 0)).toBe(false);
  });
});

describe('nextTarget', () => {
  const at = (t: number, positioned = true) => ({ t, lost: false, positioned });
  it('follows the playhead', () => {
    expect(nextTarget(at(10), 10.25, false)).toEqual(at(10.25));
    expect(nextTarget(at(10), 3, false)).toEqual(at(3));
  });
  it('keeps the seek target while seeking', () => {
    expect(nextTarget(at(25), 10, true)).toEqual(at(25));
  });
  it('loses the position when the element reads 0, and keeps it lost as it plays on from there', () => {
    const lost = nextTarget(at(25), 0, false);
    expect(lost).toEqual({ t: 25, lost: true, positioned: true });
    expect(nextTarget(lost, 0.6, false)).toBe(lost);
    expect(nextTarget(lost, 3, false)).toBe(lost);
    expect(seekedTarget(lost, 30)).toEqual(at(30));
  });
  it('not before the element had a real position (a start or reopen reads 0 first)', () => {
    expect(nextTarget(at(25, false), 0, false)).toEqual(at(0, false));
    expect(nextTarget(at(0.2, false), 1.2, false)).toEqual(at(1.2, true));
  });
  it('follows a playhead near 0 when the target was near 0 too, and ignores NaN', () => {
    expect(nextTarget(at(0), 0.25, false)).toEqual(at(0.25));
    expect(nextTarget(at(25), NaN, false)).toEqual(at(25));
  });
});

describe('holdsAt', () => {
  it('needs a second of media from the playhead on', () => {
    expect(holdsAt(ranges([10, 14]), 12, 40)).toBe(true);
    expect(holdsAt(ranges([10, 12.5]), 12, 40)).toBe(false);
    expect(holdsAt(ranges([14, 20]), 12, 40)).toBe(false);
  });
  it('needs less at the end', () => {
    expect(holdsAt(ranges([30, 40]), 39.6, 40)).toBe(true);
    expect(holdsAt(ranges([30, 39.5]), 39.6, 40)).toBe(false);
  });
  it('holds nothing when empty', () => {
    expect(holdsAt(ranges(), 0, 40)).toBe(false);
  });
});

describe('guardStep', () => {
  const sample = (now: number, s: Partial<GuardSample> = {}): GuardSample => ({
    now,
    closed: false,
    lost: false,
    waitingWithData: false,
    ...s,
  });
  const run = (samples: GuardSample[]) => {
    let state: GuardState = GUARD_IDLE;
    const triggers = [];
    for (const s of samples) {
      const r = guardStep(state, s);
      state = r.state;
      triggers.push(r.trigger);
    }
    return triggers;
  };

  it('reopens at once when the MediaSource closed', () => {
    expect(run([sample(0, { closed: true })])).toEqual(['media-closed']);
  });

  it(`reopens after a position lost for ${LOST_AFTER_MS} ms`, () => {
    expect(
      run([
        sample(0, { lost: true }),
        sample(1000, { lost: true }),
        sample(LOST_AFTER_MS, { lost: true }),
      ]),
    ).toEqual([null, null, 'position-lost']);
  });

  it('a lost read that comes back (a reopen reading 0 once) starts over', () => {
    expect(
      run([
        sample(0, { lost: true }),
        sample(1000),
        sample(2000, { lost: true }),
        sample(3000, { lost: true }),
      ]),
    ).toEqual([null, null, null, null]);
  });

  it(`reopens an element waiting on media it holds for ${HELD_STUCK_MS} ms`, () => {
    const held = [0, 1000, 2000, 3000, 4000, HELD_STUCK_MS].map((t) =>
      sample(t, { waitingWithData: true }),
    );
    expect(run(held).at(-1)).toBe('waiting-with-data');
    expect(run(held.slice(0, -1)).every((x) => x === null)).toBe(true);
  });

  it('never while the element plays or waits for media it lacks', () => {
    expect(run([0, 3000, 6000, 9000, 12000].map((t) => sample(t)))).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});

describe('startPoint', () => {
  it('starts a second before the end at the latest', () => {
    expect(startPoint(40, 40)).toBe(39);
    expect(startPoint(39.6, 40)).toBe(39);
    expect(startPoint(20, 40)).toBe(20);
  });
  it('keeps the start and unknown durations', () => {
    expect(startPoint(null, 40)).toBeNull();
    expect(startPoint(30, NaN)).toBe(30);
    expect(startPoint(0.5, 0.8)).toBe(0);
  });
});

describe('atMediaEnd', () => {
  it('is the last half second, where a restart must not run', () => {
    expect(atMediaEnd(40, 40)).toBe(true);
    expect(atMediaEnd(39.6, 40)).toBe(true);
    expect(atMediaEnd(39, 40)).toBe(false);
    expect(atMediaEnd(39, NaN)).toBe(false);
  });
});

describe('endReopenFailed', () => {
  const invalid = new DOMException('The object is in an invalid state.', 'InvalidStateError');
  it('is an InvalidStateError soon after a seek reopened the ended stream', () => {
    expect(endReopenFailed(invalid, 1000, 1000)).toBe(true);
    expect(endReopenFailed(invalid, 1000, 1000 + END_REOPEN_FAIL_MS)).toBe(true);
  });
  it('never without such a reopen, or long after it', () => {
    expect(endReopenFailed(invalid, null, 1000)).toBe(false);
    expect(endReopenFailed(invalid, 1000, 1001 + END_REOPEN_FAIL_MS)).toBe(false);
    expect(endReopenFailed(invalid, 2000, 1000)).toBe(false);
  });
  it('never for other failures', () => {
    expect(endReopenFailed(new Error('demux failed'), 1000, 1200)).toBe(false);
    expect(endReopenFailed(new DOMException('full', 'QuotaExceededError'), 1000, 1200)).toBe(false);
    expect(endReopenFailed('InvalidStateError', 1000, 1200)).toBe(false);
    expect(endReopenFailed(null, 1000, 1200)).toBe(false);
  });
});
