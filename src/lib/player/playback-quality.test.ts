import { describe, expect, it } from 'vitest';
import { MAX_WAITS, PlaybackQuality } from './playback-quality';

describe('PlaybackQuality', () => {
  it('reports the full shape, with nothing counted yet', () => {
    expect(new PlaybackQuality().summary(null, null)).toEqual({
      droppedFrames: null,
      totalFrames: null,
      waits: 0,
      underruns: 0,
      recentWaits: [],
      aheadS: 0,
      minAheadS: null,
      meanAheadS: null,
      targetAheadS: null,
      longTasks: null,
      longTaskMs: null,
      maxLongTaskMs: null,
      evictedBytes: 0,
      redownloadedBytes: 0,
    });
  });

  it('tells underruns (under 0.5 s ahead) from waits with media buffered', () => {
    const q = new PlaybackQuality();
    q.waiting(12.34, 0.1);
    q.waiting(20, 6.06);
    const s = q.summary({ dropped: 3, total: 600 }, 60);
    expect(s).toMatchObject({
      waits: 2,
      underruns: 1,
      droppedFrames: 3,
      totalFrames: 600,
      targetAheadS: 60,
    });
    expect(s.recentWaits).toEqual([
      { at: 12.3, ahead: 0.1 },
      { at: 20, ahead: 6.1 },
    ]);
  });

  it('keeps the last waits only', () => {
    const q = new PlaybackQuality();
    for (let i = 0; i < MAX_WAITS + 5; i++) q.waiting(i, 0);
    const s = q.summary(null, null);
    expect(s.waits).toBe(MAX_WAITS + 5);
    expect(s.recentWaits).toHaveLength(MAX_WAITS);
    expect(s.recentWaits[0]!.at).toBe(5);
  });

  it('samples the buffer ahead: now, lowest and mean', () => {
    const q = new PlaybackQuality();
    for (const a of [10, 30, 20, Number.NaN]) q.sampleAhead(a);
    expect(q.summary(null, null)).toMatchObject({ aheadS: 20, minAheadS: 10, meanAheadS: 20 });
  });

  it('counts long tasks once observed', () => {
    const q = new PlaybackQuality();
    q.observingLongTasks();
    expect(q.summary(null, null)).toMatchObject({ longTasks: 0, longTaskMs: 0 });
    q.longTask(60.4);
    q.longTask(120);
    expect(q.summary(null, null)).toMatchObject({
      longTasks: 2,
      longTaskMs: 180,
      maxLongTaskMs: 120,
    });
  });

  it('counts a download of an evicted piece as a re-download, once', () => {
    const q = new PlaybackQuality();
    q.verifiedPiece(1, 100);
    q.evictedPiece(1, 100);
    q.evictedPiece(2, 100);
    q.verifiedPiece(1, 100);
    q.verifiedPiece(1, 100);
    expect(q.summary(null, null)).toMatchObject({ evictedBytes: 200, redownloadedBytes: 100 });
  });

  it('starts over on reset, still observing long tasks', () => {
    const q = new PlaybackQuality();
    q.observingLongTasks();
    q.longTask(80);
    q.waiting(1, 0);
    q.evictedPiece(3, 10);
    q.reset();
    q.verifiedPiece(3, 10);
    expect(q.summary(null, null)).toMatchObject({
      waits: 0,
      longTasks: 0,
      evictedBytes: 0,
      redownloadedBytes: 0,
    });
  });
});
