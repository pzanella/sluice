// What the browser says about the connection of a session: `WebTransport.getStats()` (ADR-66). Browsers give different fields, and
// some have no getStats at all, so each number is there only when the browser gave it.
import type { ConnectionStats } from '../shared/protocol';

type Raw = Record<string, unknown> | null | undefined;

const count = (value: unknown): number | undefined =>
  typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;

/** Null when the answer has nothing that the panel shows. */
export function readConnectionStats(value: unknown): ConnectionStats | null {
  const raw = value as Raw;
  const datagrams = raw?.datagrams as Raw;
  const out: ConnectionStats = {};
  const put = (key: keyof ConnectionStats, field: unknown): void => {
    const number = count(field);
    if (number !== undefined) out[key] = number;
  };
  put('smoothedRttMs', raw?.smoothedRtt);
  put('minRttMs', raw?.minRtt);
  put('rttVariationMs', raw?.rttVariation);
  put('packetsLost', raw?.packetsLost);
  put('sendRateBps', raw?.estimatedSendRate);
  put('datagramsLost', datagrams?.lostOutgoing);
  put('datagramsDropped', datagrams?.droppedIncoming);
  return Object.keys(out).length > 0 ? out : null;
}
