// The numbers of the browser about each connection, once a second, for the Monitor and the HTML report (ADR-66).
import type { ConnectionStats } from '../shared/protocol';

const KEEP_MS = 120_000;
const MAX_SAMPLES = 240;

export interface ConnectionSample extends ConnectionStats {
  /** In the clock of the page. */
  at: number;
}

export function noteStats(samples: ConnectionSample[], sample: ConnectionSample): void {
  samples.push(sample);
  while (samples.length > MAX_SAMPLES || (samples[0]?.at ?? sample.at) < sample.at - KEEP_MS) samples.shift();
}

const ms = (value: number): string => `${value < 10 ? value.toFixed(1) : Math.round(value)} ms`;
const rate = (value: number): string => (value >= 1e6 ? `${(value / 1e6).toFixed(1)} Mbit/s` : `${Math.round(value / 1e3)} kbit/s`);

const FIELDS: { key: keyof ConnectionStats; label: string; title: string; show: (value: number) => string }[] = [
  { key: 'smoothedRttMs', label: 'RTT', title: 'Smoothed round-trip time', show: ms },
  { key: 'minRttMs', label: 'RTT min', title: 'Lowest round-trip time of this connection', show: ms },
  { key: 'rttVariationMs', label: 'RTT variation', title: 'How much the round-trip time changes', show: ms },
  { key: 'packetsLost', label: 'Packets lost', title: 'Packets that the browser sent and that were lost', show: String },
  { key: 'sendRateBps', label: 'Send rate', title: 'What the browser estimates it can send to the server. It is not the download rate', show: rate },
  { key: 'datagramsLost', label: 'Datagrams lost', title: 'Datagrams of the app that were lost on the way to the server', show: String },
  { key: 'datagramsDropped', label: 'Datagrams dropped', title: 'Datagrams that came and were dropped, because the app did not read them in time', show: String },
];

/** The last numbers, with a label. Only those that the browser gave. */
export function statsFields(samples: ConnectionSample[]): { label: string; title: string; text: string }[] {
  const last = samples.at(-1);
  if (!last) return [];
  return FIELDS.flatMap(({ key, label, title, show }) => {
    const value = last[key];
    return value === undefined ? [] : [{ label, title, text: show(value) }];
  });
}

/** The smoothed RTT of the last seconds, oldest first. Only the samples that have it. */
export const rttSeries = (samples: ConnectionSample[], seconds: number): number[] => {
  const from = (samples.at(-1)?.at ?? 0) - seconds * 1000;
  return samples.flatMap(({ at, smoothedRttMs }) => (at > from && smoothedRttMs !== undefined ? [smoothedRttMs] : []));
};
