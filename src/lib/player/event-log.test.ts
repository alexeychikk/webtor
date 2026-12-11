import { describe, expect, it } from 'vitest';
import { EventLog, MAX_EVENTS, secs } from './event-log';

describe('EventLog', () => {
  it('stamps events with the time since it started, in seconds', () => {
    let now = 1000;
    const log = new EventLog(() => now);
    log.add('seek', '10.0→15.0 key');
    now = 13_340;
    log.add('reopen');
    expect(log.list()).toEqual(['+0.0s seek 10.0→15.0 key', '+12.3s reopen']);
  });

  it(`keeps the last ${MAX_EVENTS}`, () => {
    const log = new EventLog(() => 0);
    for (let i = 0; i < MAX_EVENTS + 7; i++) log.add('e', String(i));
    const list = log.list();
    expect(list).toHaveLength(MAX_EVENTS);
    expect(list[0]).toBe('+0.0s e 7');
    expect(list.at(-1)).toBe(`+0.0s e ${MAX_EVENTS + 6}`);
  });

  it('cuts URLs to their origin and clips long details', () => {
    const log = new EventLog(() => 0);
    log.add('error', 'fetch https://relay.example:7881/secret-token/webseed/abc failed');
    log.add('x', 'y'.repeat(500));
    expect(log.list()[0]).toBe('+0.0s error fetch https://relay.example:7881 failed');
    expect(log.list()[1]!.length).toBeLessThanOrEqual(207);
  });

  it('starts over on reset', () => {
    let now = 0;
    const log = new EventLog(() => now);
    log.add('a');
    now = 5000;
    log.reset();
    log.add('b');
    expect(log.list()).toEqual(['+0.0s b']);
  });

  it('formats seconds', () => {
    expect(secs(12.345)).toBe('12.3');
    expect(secs(NaN)).toBe('NaN');
  });
});
