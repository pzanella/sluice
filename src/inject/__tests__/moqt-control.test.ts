// Track names of IETF MoQT, from SUBSCRIBE and SUBSCRIBE_OK, checked with the MIT test vectors in the fixtures (see THIRD_PARTY_NOTICES.md) (ADR-45).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { controlName, createIetfTracker, type ControlMessage } from '../moqt/control';

interface Vector {
  id: string;
  hex: string;
  decoded: Record<string, unknown>;
  error?: unknown;
}
const vectors = (draft: number, message: string): Vector[] => {
  const file = join(__dirname, 'fixtures/ietf-control-vectors', `draft${String(draft).padStart(2, '0')}`, `${message}.json`);
  return (JSON.parse(readFileSync(file, 'utf8')) as { vectors: Vector[] }).vectors.filter((vector) => vector.error === undefined && typeof vector.hex === 'string');
};
const bytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));

const DRAFTS = Array.from({ length: 17 }, (_, i) => i + 7);

describe('IETF track names', () => {
  it.each(DRAFTS)('draft %i: the alias of a SUBSCRIBE gets its track name', (draft) => {
    const subscribe = vectors(draft, 'subscribe')[0];
    const ok = vectors(draft, 'subscribe-ok').find((vector) => draft >= 17 || draft <= 11 || vector.decoded.request_id === subscribe?.decoded.request_id) ?? vectors(draft, 'subscribe-ok')[0];
    if (!subscribe || !ok) throw new Error(`no vectors for draft ${draft}`);
    const tracker = createIetfTracker(draft);
    tracker.sent(4, bytes(subscribe.hex));
    if (draft >= 12) tracker.received(4, bytes(ok.hex));
    const alias = Number(draft <= 11 ? subscribe.decoded.track_alias : ok.decoded.track_alias);
    expect(tracker.nameOf(alias)).toBe(subscribe.decoded.track_name);
  });

  it.each(DRAFTS)('draft %i: a message that comes byte by byte gives the same name', (draft) => {
    const subscribe = vectors(draft, 'subscribe')[0];
    const ok = vectors(draft, 'subscribe-ok').find((vector) => draft >= 17 || draft <= 11 || vector.decoded.request_id === subscribe?.decoded.request_id) ?? vectors(draft, 'subscribe-ok')[0];
    if (!subscribe || !ok) throw new Error(`no vectors for draft ${draft}`);
    const tracker = createIetfTracker(draft);
    for (const byte of bytes(subscribe.hex)) tracker.sent(4, Uint8Array.of(byte));
    if (draft >= 12) for (const byte of bytes(ok.hex)) tracker.received(4, Uint8Array.of(byte));
    const alias = Number(draft <= 11 ? subscribe.decoded.track_alias : ok.decoded.track_alias);
    expect(tracker.nameOf(alias)).toBe(subscribe.decoded.track_name);
  });

  it('draft 22: an answer on another stream does not name the track', () => {
    const subscribe = vectors(22, 'subscribe')[0];
    const ok = vectors(22, 'subscribe-ok')[0];
    if (!subscribe || !ok) throw new Error('no vectors');
    const tracker = createIetfTracker(22);
    tracker.sent(4, bytes(subscribe.hex));
    tracker.received(8, bytes(ok.hex));
    expect(tracker.nameOf(Number(ok.decoded.track_alias))).toBeUndefined();
  });

});

describe('IETF track names that come late', () => {
  it('draft 16: tells when an alias gets its name, once', () => {
    const subscribe = vectors(16, 'subscribe')[0];
    const ok = vectors(16, 'subscribe-ok').find((vector) => vector.decoded.request_id === subscribe?.decoded.request_id) ?? vectors(16, 'subscribe-ok')[0];
    if (!subscribe || !ok) throw new Error('no vectors for draft 16');
    const tracker = createIetfTracker(16);
    const named: [number, string][] = [];
    tracker.onName((alias, name) => named.push([alias, name]));
    tracker.sent(4, bytes(subscribe.hex));
    tracker.received(4, bytes(ok.hex));
    tracker.received(8, bytes(ok.hex));
    expect(named).toEqual([[Number(ok.decoded.track_alias), subscribe.decoded.track_name]]);
  });
});

describe('SUBSCRIBE_NAMESPACE', () => {
  // Written from the layout in the draft text: type, length, request ID 1, prefix (live, room), no parameters.
  const LENGTH_16 = '50000d01' + '02' + '046c697665' + '04726f6f6d' + '00';
  const read = (draft: number, chunks: Uint8Array[]): ControlMessage[] => {
    const messages: ControlMessage[] = [];
    const tracker = createIetfTracker(draft, (message) => messages.push(message));
    for (const chunk of chunks) tracker.sent(0, chunk);
    return messages;
  };
  const fields = { request_id: 1, track_namespace_prefix: ['live', 'room'] };

  it.each([18, 19, 20, 21, 22, 23])('draft %i: gives the request ID and the prefix, whole or byte by byte', (draft) => {
    // Draft 23 writes the length as one variable-length integer, not as 16 bits.
    const data = bytes(draft === 23 ? LENGTH_16.replace('50000d', '500d') : LENGTH_16);
    const expected = [{ local: true, streamId: 0, type: 0x50, raw: data, fields }];
    expect(read(draft, [data])).toEqual(expected);
    expect(read(draft, [...data].map((byte) => Uint8Array.of(byte)))).toEqual(expected);
    expect(controlName(draft, 0x50)).toBe('SUBSCRIBE_NAMESPACE');
  });

  it('reads an empty prefix, which asks for every namespace', () => {
    expect(read(18, [bytes('500003010000')])[0]?.fields).toEqual({ request_id: 1, track_namespace_prefix: [] });
  });

  it('gives no prefix when it has more than 32 parts or ends early', () => {
    const many = [1, 33, ...Array.from({ length: 33 }, () => [1, 0x61]).flat(), 0];
    expect(read(18, [Uint8Array.from([0x50, 0, many.length, ...many])])[0]?.fields).toEqual({ request_id: 1 });
    expect(read(18, [bytes('500005010204' + '6c69')])[0]?.fields).toEqual({ request_id: 1 });
  });

  it('does not read type 0x50 before draft 18', () => {
    expect(read(17, [bytes(LENGTH_16)])[0]?.fields).toEqual({});
    expect(controlName(17, 0x50)).toBeUndefined();
  });
});
