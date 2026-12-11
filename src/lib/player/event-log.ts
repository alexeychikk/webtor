/**
 * The last player events (seeks, restarts, reopens, watchdog triggers, MediaSource and element
 * events, phase and subtitle changes) with their time since the log started, for "Copy
 * diagnostics" (ADR 0003 "Seek guard"). Bounded: a long session keeps only the last `MAX_EVENTS`.
 */
import { originsOnly } from './diagnostics';

export const MAX_EVENTS = 50;
const MAX_EVENT_CHARS = 200;

export class EventLog {
  private entries: string[] = [];
  private t0: number;

  constructor(private readonly now: () => number = () => performance.now()) {
    this.t0 = now();
  }

  /** Starts over (a new torrent). */
  reset() {
    this.entries = [];
    this.t0 = this.now();
  }

  /** `+12.3s <kind> <detail>`; URLs in `detail` cut to their origin. */
  add(kind: string, detail = '') {
    const at = ((this.now() - this.t0) / 1000).toFixed(1);
    const text = originsOnly(detail ? `${kind} ${detail}` : kind).slice(0, MAX_EVENT_CHARS);
    this.entries.push(`+${at}s ${text}`);
    if (this.entries.length > MAX_EVENTS) this.entries.splice(0, this.entries.length - MAX_EVENTS);
  }

  list(): readonly string[] {
    return [...this.entries];
  }
}

/** Seconds for a log line, one decimal. */
export const secs = (t: number) => (Number.isFinite(t) ? t.toFixed(1) : String(t));

declare global {
  /** e2e: the player log's lines so far (`playerLog`). */
  var __webtorEvents: (() => readonly string[]) | undefined;
}

/** The page's player log (one player per page). */
export const playerLog = new EventLog();
globalThis.__webtorEvents = () => playerLog.list();
