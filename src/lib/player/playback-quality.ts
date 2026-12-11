/**
 * What a stutter was (ADR 0003 "Playback quality"): starvation (the buffer ahead ran dry) or a busy
 * main thread (frames dropped, appends late). Counted per open file for "Copy diagnostics" and
 * the e2e playback-quality check. DOM-free: the controller feeds it.
 */

/** A `waiting` with less than this buffered ahead of the playhead is an underrun. */
export const UNDERRUN_AHEAD_S = 0.5;
/** Waiting events kept with their buffered-ahead, newest last. */
export const MAX_WAITS = 20;

export interface Wait {
  /** Element time of the playhead (s). */
  at: number;
  /** Seconds buffered ahead of it then. */
  ahead: number;
}

export interface QualitySummary {
  /** `getVideoPlaybackQuality()`: frames dropped and shown in total (null = not counted). */
  droppedFrames: number | null;
  totalFrames: number | null;
  /** Every `waiting` while playing, and those with less than `UNDERRUN_AHEAD_S` ahead. */
  waits: number;
  underruns: number;
  /** The last `MAX_WAITS` waits, rounded to 0.1 s. */
  recentWaits: Wait[];
  /** Seconds buffered ahead: now, the lowest and the mean while playing (s, 0.1). */
  aheadS: number;
  minAheadS: number | null;
  meanAheadS: number | null;
  /** The buffer-ahead target (s) the player keeps to. */
  targetAheadS: number | null;
  /** Main-thread tasks over 50 ms (`longtask`), their total and longest (ms); null = not observed. */
  longTasks: number | null;
  longTaskMs: number | null;
  maxLongTaskMs: number | null;
  /** Bytes of pieces evicted, and of evicted pieces downloaded again (ADR 0012). */
  evictedBytes: number;
  redownloadedBytes: number;
}

const round = (n: number) => Math.round(n * 10) / 10;

export class PlaybackQuality {
  private waits = 0;
  private underruns = 0;
  private recent: Wait[] = [];
  private ahead = 0;
  private minAhead = Infinity;
  private aheadSum = 0;
  private aheadSamples = 0;
  private longTasks: number | null = null;
  private longTaskMs = 0;
  private maxLongTaskMs = 0;
  private evicted = new Set<number>();
  private evictedBytes = 0;
  private redownloadedBytes = 0;

  /** The element fired `waiting` at `at` with `ahead` s buffered; ignored while paused or seeking. */
  waiting(at: number, ahead: number) {
    this.waits++;
    if (ahead < UNDERRUN_AHEAD_S) this.underruns++;
    this.recent.push({ at: round(at), ahead: round(ahead) });
    if (this.recent.length > MAX_WAITS) this.recent.shift();
  }

  /** Seconds buffered ahead of the playhead, sampled while playing. */
  sampleAhead(ahead: number) {
    if (!Number.isFinite(ahead)) return;
    this.ahead = ahead;
    this.minAhead = Math.min(this.minAhead, ahead);
    this.aheadSum += ahead;
    this.aheadSamples++;
  }

  /** The observer is running: long tasks count from 0 (else they stay null, "not observed"). */
  observingLongTasks() {
    this.longTasks ??= 0;
  }

  /** Starts over for another file (long tasks stay observed). */
  reset() {
    const observed = this.longTasks !== null;
    Object.assign(this, new PlaybackQuality());
    if (observed) this.observingLongTasks();
  }

  longTask(ms: number) {
    this.longTasks = (this.longTasks ?? 0) + 1;
    this.longTaskMs += ms;
    this.maxLongTaskMs = Math.max(this.maxLongTaskMs, ms);
  }

  /** Piece `index` (of `bytes`) left the store. */
  evictedPiece(index: number, bytes: number) {
    this.evicted.add(index);
    this.evictedBytes += bytes;
  }

  /** Piece `index` (of `bytes`) was verified: a download again if it was evicted. */
  verifiedPiece(index: number, bytes: number) {
    if (!this.evicted.delete(index)) return;
    this.redownloadedBytes += bytes;
  }

  summary(
    frames: { dropped: number; total: number } | null,
    targetAheadS: number | null,
  ): QualitySummary {
    const observed = this.longTasks !== null;
    return {
      droppedFrames: frames?.dropped ?? null,
      totalFrames: frames?.total ?? null,
      waits: this.waits,
      underruns: this.underruns,
      recentWaits: [...this.recent],
      aheadS: round(this.ahead),
      minAheadS: this.aheadSamples ? round(this.minAhead) : null,
      meanAheadS: this.aheadSamples ? round(this.aheadSum / this.aheadSamples) : null,
      targetAheadS,
      longTasks: this.longTasks,
      longTaskMs: observed ? Math.round(this.longTaskMs) : null,
      maxLongTaskMs: observed ? Math.round(this.maxLongTaskMs) : null,
      evictedBytes: this.evictedBytes,
      redownloadedBytes: this.redownloadedBytes,
    };
  }
}

/** A timer this late (ms) means the main thread was busy that long (where `longtask` is missing). */
export const LATE_TIMER_MS = 50;
const LATE_TIMER_PERIOD_MS = 100;

/**
 * Reports main-thread tasks over 50 ms: `PerformanceObserver` `longtask` (Chromium), else the
 * lateness of a 100 ms timer while the page is visible (Safari, Firefox). Returns the stop.
 */
export function watchLongTasks(report: (ms: number) => void): () => void {
  const supported = globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask');
  if (supported) {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) report(entry.duration);
    });
    observer.observe({ type: 'longtask' });
    return () => observer.disconnect();
  }
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const late = now - last - LATE_TIMER_PERIOD_MS;
    last = now;
    if (late > LATE_TIMER_MS && document.visibilityState === 'visible') report(late);
  }, LATE_TIMER_PERIOD_MS);
  return () => clearInterval(timer);
}
