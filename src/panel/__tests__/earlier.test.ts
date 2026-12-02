import { describe, expect, it } from 'vitest';
import { isRecent, RECENT_CLOSE_MS, span } from '../earlier';
import type { SessionRow } from '../store';

describe('earlier sessions', () => {
  const at = (h: number, m: number, s: number): number => new Date(2026, 11, 2, h, m, s).getTime();

  it('says when a session opened and closed, and how long it lasted', () => {
    expect(span(at(12, 3, 10), at(12, 3, 31))).toMatch(/^12:03:10 → 12:03:31, 21 s$/);
    expect(span(at(12, 0, 0), at(12, 5, 0))).toMatch(/, 5 min$/);
  });

  it('says only what it knows', () => {
    expect(span(undefined, at(9, 0, 1))).toMatch(/^ended 09:00:01$/);
    expect(span(at(9, 0, 1), undefined)).toMatch(/^from 09:00:01$/);
    expect(span(undefined, undefined)).toBe('');
  });
});

describe('which sessions show in full', () => {
  const session = (closedAt: number | undefined, closed = true): SessionRow =>
    ({ closed: closed ? { closeCode: 0, reason: '' } : null, ...(closedAt === undefined ? {} : { closedAt }) }) as SessionRow;

  it('an open session, and one closed in the last 30 s; an older one goes to the list', () => {
    expect(isRecent(session(undefined, false), 100_000)).toBe(true);
    expect(isRecent(session(100_000 - RECENT_CLOSE_MS + 1), 100_000)).toBe(true);
    expect(isRecent(session(100_000 - RECENT_CLOSE_MS), 100_000)).toBe(false);
  });
});
