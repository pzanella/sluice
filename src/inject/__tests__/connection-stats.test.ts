import { describe, expect, it, vi } from 'vitest';
import type { ConnectionStats } from '../../shared/protocol';
import { readConnectionStats } from '../connection-stats';
import { install, type Runtime, type SessionInfo } from '../patch';
import { settle } from './helpers';
import { createMockWebTransport } from './mock-webtransport';

type Scope = { WebTransport?: typeof WebTransport };

function setup(getStats?: () => unknown) {
  const { Native } = createMockWebTransport();
  if (getStats) Object.defineProperty(Native.prototype, 'getStats', { value: getStats, configurable: true, writable: true });
  else delete (Native.prototype as { getStats?: unknown }).getStats;
  const scope: Scope = {};
  Object.defineProperty(scope, 'WebTransport', { value: Native, writable: true, configurable: true });
  const got: ConnectionStats[] = [];
  const opened: SessionInfo[] = [];
  const runtime = install(scope, {
    log: () => undefined,
    events: { connectionStats: (_session, stats) => void got.push(stats), sessionOpen: (session) => void opened.push(session) },
  }) as Runtime;
  const Sluice = scope.WebTransport as typeof WebTransport;
  return { got, opened, runtime, session: new Sluice('https://relay.test/moq') };
}

describe('connection stats (ADR-66)', () => {
  it('keeps only the numbers that the browser gives', () => {
    expect(readConnectionStats({ smoothedRtt: 1.5, minRtt: 0.5, rttVariation: 0.2, estimatedSendRate: 3e8, datagrams: { lostOutgoing: 2, droppedIncoming: 1 } })).toEqual({
      smoothedRttMs: 1.5, minRttMs: 0.5, rttVariationMs: 0.2, sendRateBps: 3e8, datagramsLost: 2, datagramsDropped: 1,
    });
    expect(readConnectionStats({ smoothedRtt: Number.NaN, estimatedSendRate: null, packetsLost: 4 })).toEqual({ packetsLost: 4 });
    for (const empty of [null, undefined, {}, 5, { bytesSent: 42 }, { smoothedRtt: -1 }]) expect(readConnectionStats(empty)).toBeNull();
  });

  it('asks the native object, once at a time', async () => {
    const answers: ((value: unknown) => void)[] = [];
    const getStats = vi.fn(function (this: unknown) {
      return new Promise((resolve) => answers.push(resolve));
    });
    const { got, runtime, session } = setup(getStats);
    runtime.readStats?.();
    runtime.readStats?.();
    expect(getStats).toHaveBeenCalledTimes(1);
    expect(getStats.mock.contexts[0]).toBe(session);
    answers[0]?.({ smoothedRtt: 7 });
    await settle();
    expect(got).toEqual([{ smoothedRttMs: 7 }]);
    runtime.readStats?.();
    expect(getStats).toHaveBeenCalledTimes(2);
  });

  it('a getStats that throws or rejects is asked again, and nothing reaches the page', async () => {
    let calls = 0;
    const { got, runtime } = setup(() => {
      calls++;
      if (calls === 1) throw new Error('no');
      return calls === 2 ? Promise.reject(new Error('no')) : Promise.resolve({ minRtt: 1 });
    });
    for (let i = 0; i < 3; i++) {
      runtime.readStats?.();
      await settle();
    }
    expect(got).toEqual([{ minRttMs: 1 }]);
  });

  it('gives nothing after the session closed', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { got, runtime, session } = setup(() => new Promise((resolve) => (answer = resolve)));
    await session.ready;
    runtime.readStats?.();
    session.close();
    await session.closed;
    await settle();
    answer({ smoothedRtt: 7 });
    await settle();
    expect(got).toEqual([]);
  });

  it('says when the browser has no getStats, and adds none to the session', async () => {
    const { got, opened, runtime, session } = setup();
    runtime.readStats?.();
    await settle();
    expect(got).toEqual([]);
    expect(opened[0]?.noStats).toBe(true);
    expect('getStats' in session).toBe(false);
  });
});
