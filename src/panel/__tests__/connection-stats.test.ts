import { describe, expect, it } from 'vitest';
import type { PanelMessage, RuntimeReport } from '../../shared/protocol';
import { noteStats, rttSeries, statsFields, type ConnectionSample } from '../connection-stats';
import { htmlReport } from '../html-report';
import { DEFAULT_THRESHOLDS } from '../monitor';
import { PanelStore } from '../store';

const frame = (message: RuntimeReport): PanelMessage => ({ v: 1, type: 'frame-message', id: 1, payload: { frameId: 0, documentId: 'd', frameUrl: 'https://a.test/', message } }) as PanelMessage;
const open = (noStats = false): PanelMessage => frame({ v: 1, type: 'session-open', id: 1, payload: { sessionId: 1, url: 'https://relay.test/moq', createdAt: 1, ...(noStats ? { noStats: true as const } : {}) } });

describe('connection stats in the panel (ADR-66)', () => {
  it('keeps two minutes, and the chart takes only samples with a round-trip time', () => {
    const samples: ConnectionSample[] = [];
    for (let second = 0; second < 300; second++) noteStats(samples, { at: second * 1000, ...(second % 2 ? { smoothedRttMs: second } : { packetsLost: 1 }) });
    expect(samples[0]?.at).toBe(179_000);
    expect(rttSeries(samples, 4)).toEqual([297, 299]);
    for (let i = 0; i < 1000; i++) noteStats(samples, { at: 299_000 });
    expect(samples.length).toBeLessThanOrEqual(240);
  });

  it('shows only the numbers that came last', () => {
    expect(statsFields([])).toEqual([]);
    const shown = statsFields([{ at: 1, packetsLost: 3 }, { at: 2, smoothedRttMs: 1.26, minRttMs: 40.4, sendRateBps: 2_500_000, datagramsLost: 0 }]);
    expect(shown.map(({ label, text }) => [label, text])).toEqual([['RTT', '1.3 ms'], ['RTT min', '40 ms'], ['Send rate', '2.5 Mbit/s'], ['Datagrams lost', '0']]);
  });

  it('the HTML report has the numbers, or says that the browser has none', () => {
    const store = new PanelStore();
    const report = (): string => htmlReport(Array.from(store.sessions.values()), [], DEFAULT_THRESHOLDS);
    store.handle(open(true));
    expect(report()).toContain('No connection stats');
    store.handle(frame({ v: 1, type: 'connection-stats', id: 1, payload: { sessionId: 1, stats: { smoothedRttMs: 12, packetsLost: 5 }, at: 9 } }));
    expect(report()).toContain('RTT: <b>12 ms</b> · Packets lost: <b>5</b>');
    store.clear();
    expect(Array.from(store.sessions.values())[0]?.connection).toEqual([]);
  });
});
