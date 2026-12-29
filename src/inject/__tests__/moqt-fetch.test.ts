// Fetch streams, drafts 11 to 23. The bytes follow the figures of the draft texts (FETCH_HEADER and the fetch object fields).
import { describe, expect, it } from 'vitest';
import { createIetfTracker } from '../moqt/control';
import { createFetchFramer, createUniFramer, type FetchLookup } from '../moqt/fetch';
import type { ObjectFramer, ObjectUnit } from '../moqt/objects';

const concat = (parts: Uint8Array[]): number[] => parts.flatMap((part) => [...part]);
const text = (value: string): number[] => [value.length, ...new TextEncoder().encode(value)];

function runAll(framer: ObjectFramer, chunks: Uint8Array<ArrayBuffer>[], decide: (unit: ObjectUnit) => Uint8Array<ArrayBuffer> | null = (u) => u.payload) {
  const units: ObjectUnit[] = [];
  const out: Uint8Array[] = [];
  const take = (list: ObjectUnit[]): void => {
    for (const unit of list) {
      units.push(unit);
      const rendered = unit.render(unit.bypass ? unit.payload : decide(unit));
      if (rendered) out.push(rendered);
    }
  };
  for (const chunk of chunks) take(framer.push(chunk));
  take(framer.end());
  return { objects: units.filter((u) => u.moqt), output: concat(out) };
}

const splits = (all: number[], size: number): Uint8Array<ArrayBuffer>[] => {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for (let at = 0; at < all.length; at += size) chunks.push(Uint8Array.from(all.slice(at, at + size)));
  return chunks;
};
const ids = (objects: ObjectUnit[]) => objects.map((u) => [u.moqt?.group, u.moqt?.subgroup, u.moqt?.object, u.bypass ? 0 : u.payload.length]);

// FETCH_HEADER: type 0x05, request ID 7.
const HEADER = [0x05, 7];

const STREAMS: { draft: number; bytes: number[]; want: (number | null)[][] }[] = [
  {
    // Up to 14: group, subgroup, object, priority, extensions length, payload length, status when it is 0, payload.
    draft: 14,
    bytes: [...HEADER, 3, 0, 0, 0x80, 0, 3, 1, 2, 3, 3, 0, 1, 0x80, 2, 9, 9, 2, 5, 5, 3, 0, 2, 0x80, 0, 0, 3],
    want: [[3, 0, 0, 3], [3, 0, 1, 2], [3, 0, 2, 0]],
  },
  {
    // Draft 15: a flags byte. 0x1F = group, subgroup, object and priority present. 0x01 = all from the object before.
    draft: 15,
    bytes: [...HEADER, 0x1f, 3, 2, 0, 0x80, 3, 1, 2, 3, 0x01, 2, 4, 4, 0x01, 0, 3],
    want: [[3, 2, 0, 3], [3, 2, 1, 2], [3, 2, 2, 0]],
  },
  {
    // Draft 16: QUIC varint flags. 0x405C = datagram, group, object and priority. 0x408C = End of Non-Existent Range.
    draft: 16,
    bytes: [...HEADER, 0x1f, 3, 2, 0, 0x80, 1, 1, 0x40, 0x8c, 4, 9, 0x40, 0x5c, 5, 0, 0x80, 2, 7, 7],
    want: [[3, 2, 0, 1], [5, null, 0, 2]],
  },
  {
    // Draft 17: the same with vi64 numbers. 0x808C = End of Unknown Range is 0x10C: 0x81 0x0C.
    draft: 17,
    bytes: [...HEADER, 0x1f, 3, 2, 0, 0x80, 1, 1, 0x81, 0x0c, 4, 9, 0x01, 1, 6],
    want: [[3, 2, 0, 1], [4, 2, 10, 1]],
  },
  {
    // Draft 18: deltas. 0x1C = group and object deltas, priority, subgroup 0. 0x00 = same group, next object. 0x0C = next group. 0x04 = object delta, added to the object before (18, 11.4.4.1).
    draft: 18,
    bytes: [...HEADER, 0x1c, 5, 0, 0x80, 1, 1, 0x00, 1, 2, 0x0c, 0, 0, 1, 3, 0x04, 2, 1, 4],
    want: [[5, 0, 0, 1], [5, 0, 1, 1], [6, 0, 0, 1], [6, 0, 2, 1]],
  },
];

describe('fetch framer', () => {
  it.each(STREAMS)('draft $draft: reads the objects, for any split, and changes no byte', ({ draft, bytes, want }) => {
    for (const size of [1, 2, 3, 5, bytes.length]) {
      const { objects, output } = runAll(createFetchFramer(draft), splits(bytes, size));
      expect(ids(objects)).toEqual(want);
      expect(output).toEqual(bytes);
    }
  });

  it('gives each object the request ID and the track of its FETCH', () => {
    const { objects } = runAll(createFetchFramer(18, (id) => (id === 7 ? { track: 'catalog' } : undefined)), splits(STREAMS[4]?.bytes ?? [], 100));
    expect(objects[0]?.moqt).toEqual({ trackAlias: 7, fetch: 7, group: 5, subgroup: 0, object: 0, track: 'catalog' });
  });

  it('draft 18: a group delta goes down when the FETCH asked for descending groups', () => {
    const lookup: FetchLookup = () => ({ descending: true });
    const { objects } = runAll(createFetchFramer(18, lookup), splits(STREAMS[4]?.bytes ?? [], 100));
    expect(objects.map((u) => u.moqt?.group)).toEqual([5, 5, 4, 4]);
  });

  it('draft 18: a drop writes the next object again with all its fields', () => {
    const bytes = STREAMS[4]?.bytes ?? [];
    const { output } = runAll(createFetchFramer(18), splits(bytes, 100), (u) => (u.moqt?.object === 0 && u.moqt.group === 5 ? null : u.payload));
    // The second object referred to the first: it now has its group and object.
    expect(output.slice(0, 9)).toEqual([...HEADER, 0x1f, 5, 0, 1, 0x80, 1, 2]);
    const again = runAll(createFetchFramer(18), [Uint8Array.from(output)]);
    expect(ids(again.objects)).toEqual([[5, 0, 1, 1], [6, 0, 0, 1], [6, 0, 2, 1]]);
  });

  it.each([15, 16, 17])('draft %i: a drop writes the next object again', (draft) => {
    const stream = STREAMS.find((s) => s.draft === draft) as (typeof STREAMS)[number];
    const { output } = runAll(createFetchFramer(draft), splits(stream.bytes, 100), (u) => (u.moqt?.object === 0 && u.moqt.group === 3 ? null : u.payload));
    const again = runAll(createFetchFramer(draft), [Uint8Array.from(output)]);
    expect(ids(again.objects)).toEqual(stream.want.slice(1));
  });

  it('a changed payload gets its new length', () => {
    const bytes = STREAMS[0]?.bytes ?? [];
    const { output } = runAll(createFetchFramer(14), splits(bytes, 4), (u) => (u.moqt?.object === 1 ? Uint8Array.from([1, 2, 3, 4]) : u.payload));
    const again = runAll(createFetchFramer(14), [Uint8Array.from(output)]);
    expect(ids(again.objects)).toEqual([[3, 0, 0, 3], [3, 0, 1, 4], [3, 0, 2, 0]]);
  });

  it('a stream that is not valid goes on as raw bytes', () => {
    // Draft 15: bit 0x40 is a protocol violation.
    const bytes = [...HEADER, 0x40, 1, 2, 3];
    const { objects, output } = runAll(createFetchFramer(15), splits(bytes, 2));
    expect(objects).toEqual([]);
    expect(output).toEqual(bytes);
  });

  it('a first object that refers to an object before it goes on as raw bytes', () => {
    const bytes = [...HEADER, 0x00, 1, 1];
    const { objects, output } = runAll(createFetchFramer(18), [Uint8Array.from(bytes)]);
    expect(objects).toEqual([]);
    expect(output).toEqual(bytes);
  });

  it('a uni stream picks the fetch framer only for a fetch header', () => {
    const fetch = runAll(createUniFramer(18), splits(STREAMS[4]?.bytes ?? [], 3));
    expect(fetch.objects.every((u) => u.moqt?.fetch === 7)).toBe(true);
    // A subgroup header of draft 18 (0x10 = subgroup 0, priority present): alias 1, group 2, priority 0, one object.
    const subgroup = runAll(createUniFramer(18), [Uint8Array.from([0x10, 1, 2, 0, 0, 1, 9])]);
    expect(subgroup.objects[0]?.moqt).toEqual({ trackAlias: 1, group: 2, subgroup: 0, object: 0 });
  });
});

/** A control message with the 16-bit length of drafts 11 to 22. */
const message = (type: number, body: number[]): Uint8Array => Uint8Array.from([type, body.length >> 8, body.length & 0xff, ...body]);

describe('FETCH in the tracker', () => {
  it('draft 18: a standalone FETCH gives the track and the group order', () => {
    const tracker = createIetfTracker(18);
    // Request 2, standalone, namespace (demo), name catalog, start 0/0, end 1/0, parameters: SUBSCRIBER_PRIORITY 0x20 = 1, GROUP_ORDER (delta 2) = descending.
    tracker.sent(4, message(0x16, [2, 1, 1, ...text('demo'), ...text('catalog'), 0, 0, 1, 0, 2, 0x20, 1, 2, 2]));
    expect(tracker.fetchOf(2)).toEqual({ track: 'catalog', descending: true });
  });

  it('draft 14: a FETCH with its priority and group order bytes', () => {
    const tracker = createIetfTracker(14);
    tracker.sent(0, message(0x16, [3, 0x80, 1, 1, 1, ...text('demo'), ...text('catalog'), 0, 0, 1, 0, 0]));
    expect(tracker.fetchOf(3)).toEqual({ track: 'catalog' });
  });

  it('draft 17: a joining FETCH gets the track of its subscription', () => {
    const tracker = createIetfTracker(17);
    // SUBSCRIBE: request 0, required request ID delta 0, namespace (demo), name video, then the rest.
    tracker.sent(0, message(0x03, [0, 0, 1, ...text('demo'), ...text('video'), 0x80, 1, 0, 0]));
    // FETCH: request 2, required request ID delta 0, relative joining (2), joining request 0, joining start 1, no parameters.
    tracker.sent(4, message(0x16, [2, 0, 2, 0, 1, 0]));
    expect(tracker.fetchOf(2)).toEqual({ track: 'video' });
  });
});

describe('fetch framer with properties', () => {
  it('draft 18: a dropped object before one with properties keeps the properties bytes right', () => {
    // First object: group 1, object 0. Second: same group, next object, with properties (0x20): length 2, bytes 0x0a 0x0b.
    const bytes = [...HEADER, 0x1c, 1, 0, 0x80, 1, 1, 0x20, 2, 0x0a, 0x0b, 1, 2];
    const { output } = runAll(createFetchFramer(18), splits(bytes, 1), (u) => (u.moqt?.object === 0 ? null : u.payload));
    expect(output).toEqual([...HEADER, 0x3f, 1, 0, 1, 0x80, 2, 0x0a, 0x0b, 1, 2]);
  });
});

describe('IETF catalog', () => {
  const json = JSON.stringify({ version: 1, tracks: [{ name: 'video', role: 'video', codec: 'avc1', width: 640, height: 360 }] });
  const payload = new TextEncoder().encode(json);

  it('draft 18: a catalog object of a joining FETCH gives the catalog of its namespace, once', () => {
    const found: [string, string][] = [];
    const tracker = createIetfTracker(18, undefined, (namespace, value) => found.push([namespace, value]));
    // SUBSCRIBE: request 2, namespace (demo), name catalog. Then a joining FETCH of it, request 4.
    tracker.sent(0, message(0x03, [2, 1, ...text('demo'), ...text('catalog'), 0]));
    tracker.sent(4, message(0x16, [4, 2, 2, 0, 1, 0x22, 1]));
    const fetch = tracker.fetchOf(4);
    expect(fetch?.track).toBe('catalog');
    const info = { trackAlias: 4, fetch: 4, group: 0, subgroup: 0, object: 0, track: fetch?.track as string };
    tracker.object(info, payload);
    tracker.object(info, payload);
    expect(found).toEqual([['demo', json]]);
  });

  it('reads nothing on another track, or a payload that is not a catalog', () => {
    const found: string[] = [];
    const tracker = createIetfTracker(18, undefined, (_, value) => found.push(value));
    tracker.object({ trackAlias: 1, group: 0, subgroup: 0, object: 0, track: 'video' }, payload);
    tracker.object({ trackAlias: 2, group: 0, subgroup: 0, object: 0, track: 'catalog' }, new TextEncoder().encode('{"a":1}'));
    tracker.object({ trackAlias: 2, group: 0, subgroup: 0, object: 0, track: 'catalog' }, new TextEncoder().encode('not json'));
    expect(found).toEqual([]);
  });
});

describe('IETF frame facts', () => {
  const box = (type: string, body: number[]): number[] => {
    const size = 8 + body.length;
    return [size >>> 24, (size >> 16) & 0xff, (size >> 8) & 0xff, size & 0xff, ...Array.from(type, (c) => c.charCodeAt(0)), ...body];
  };
  const u32 = (n: number): number[] => [n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  // A moof whose first sample is a sync sample (trun with first sample flags 0x02000000).
  const keyFragment = Uint8Array.from(box('moof', box('traf', box('trun', [...u32(0x000004), ...u32(1), ...u32(0x02000000)]))));

  it('says a key frame on a video track, and none on an audio track of the catalog', () => {
    const tracker = createIetfTracker(18, undefined, () => undefined);
    const catalog = JSON.stringify({ tracks: [{ name: 'video', role: 'video', codec: 'avc1' }, { name: 'audio', role: 'audio', codec: 'mp4a.40.2', samplerate: 48_000 }] });
    tracker.object({ trackAlias: 1, group: 0, subgroup: 0, object: 0, track: 'catalog' }, new TextEncoder().encode(catalog));
    expect(tracker.object({ trackAlias: 2, group: 0, subgroup: 0, object: 0, track: 'video' }, keyFragment)).toEqual({ key: true });
    expect(tracker.object({ trackAlias: 3, group: 0, subgroup: 0, object: 0, track: 'audio' }, keyFragment)).toEqual({});
  });

  it('says a key frame on a LOC track, also from the first bytes of a stream', () => {
    const tracker = createIetfTracker(22, undefined, () => undefined);
    const catalog = JSON.stringify({ tracks: [{ name: 'video', role: 'video', codec: 'avc3.4D401F', packaging: 'loc' }] });
    // A parameter set of 2 bytes, then a key frame of 6 bytes.
    const frame = Uint8Array.of(0, 0, 0, 2, 0x67, 1, 0, 0, 0, 6, 0x65, 1, 2, 3, 4, 5);
    expect(tracker.startsWithKey('video', frame, frame.length)).toBe(false);
    tracker.object({ trackAlias: 1, group: 0, subgroup: 0, object: 0, track: 'catalog' }, new TextEncoder().encode(catalog));
    expect(tracker.object({ trackAlias: 2, group: 0, subgroup: 0, object: 0, track: 'video' }, frame)).toEqual({ key: true });
    expect(tracker.startsWithKey('video', frame.subarray(0, 12), frame.length)).toBe(true);
    expect(tracker.startsWithKey(undefined, frame, frame.length)).toBe(false);
  });
});

describe('fetch framer, drafts 19 to 23', () => {
  const draft18 = STREAMS.find((s) => s.draft === 18) as (typeof STREAMS)[number];

  it.each([19, 20, 21, 22])('draft %i reads the objects of draft 18 in the same way', (draft) => {
    const { objects, output } = runAll(createFetchFramer(draft), splits(draft18.bytes, 3));
    expect(ids(objects)).toEqual(draft18.want);
    expect(output).toEqual(draft18.bytes);
  });

  it('draft 20: End of Timed-Out Range (0x20C) moves the prior IDs', () => {
    // Object g5 o0, then 0x20C (vi64 0x82 0x0C): group delta 0 = group 6, object 2. Then 0x00: group 6, object 3.
    const bytes = [...HEADER, 0x1c, 5, 0, 0x80, 1, 1, 0x82, 0x0c, 0, 2, 0x00, 1, 2];
    const { objects, output } = runAll(createFetchFramer(20), splits(bytes, 2));
    expect(ids(objects)).toEqual([[5, 0, 0, 1], [6, 0, 3, 1]]);
    expect(output).toEqual(bytes);
    expect(runAll(createFetchFramer(19), [Uint8Array.from(bytes)]).objects).toHaveLength(1);
  });

  // Draft 23: g5 o0; object delta 1 with no group delta = o3; next = o4; End of Group (0x80, vi64 0x80 0x80); group delta 0 = g6 o0;
  // End of Range 0x8C (vi64 0x80 0x8C) with group delta 0 and object delta 2 = g6 o3; next = o4; End of Track (0x81).
  const bytes23 = [...HEADER, 0x1c, 5, 0, 0x80, 1, 1, 0x04, 1, 1, 2, 0x00, 1, 3, 0x80, 0x80, 0x0c, 0, 0, 1, 4, 0x80, 0x8c, 0, 2, 0x00, 1, 5, 0x80, 0x81];
  const want23 = [[5, 0, 0, 1], [5, 0, 3, 1], [5, 0, 4, 1], [6, 0, 0, 1], [6, 0, 4, 1]];

  it('draft 23: object deltas add 2, End of Range has its own deltas, End of Group and End of Track carry no fields', () => {
    for (const size of [1, 4, bytes23.length]) {
      const { objects, output } = runAll(createFetchFramer(23), splits(bytes23, size));
      expect(ids(objects)).toEqual(want23);
      expect(output).toEqual(bytes23);
    }
  });

  it.each([0, 2])('draft 23: a drop of object %i writes the next one again so the app reads the same IDs', (index) => {
    const dropped = want23[index] as number[];
    const { output } = runAll(createFetchFramer(23), splits(bytes23, 100), (u) => (u.moqt?.group === dropped[0] && u.moqt?.object === dropped[2] ? null : u.payload));
    expect(ids(runAll(createFetchFramer(23), [Uint8Array.from(output)]).objects)).toEqual(want23.filter((_, i) => i !== index));
  });

  it('draft 23: no object can follow End of Track by the prior object ID', () => {
    const { objects } = runAll(createFetchFramer(23), [Uint8Array.from([...HEADER, 0x1c, 5, 0, 0x80, 1, 1, 0x80, 0x81, 0x00, 1, 2])]);
    expect(objects).toHaveLength(1);
  });
});

describe('FETCH in the tracker, drafts 20 to 22', () => {
  it('draft 22: a FETCH with only the track and parameters, and a typed LOCATION_FILTER before GROUP_ORDER', () => {
    const tracker = createIetfTracker(22);
    // Request 2, namespace (demo), name catalog, parameters: LOCATION_FILTER 0x21 type 2 (start 1/0), GROUP_ORDER (delta 1) = descending.
    tracker.sent(4, message(0x16, [2, 1, ...text('demo'), ...text('catalog'), 2, 0x21, 2, 1, 0, 1, 2]));
    expect(tracker.fetchOf(2)).toEqual({ track: 'catalog', descending: true });
  });

  it('draft 20: a LOCATION_FILTER with its length', () => {
    const tracker = createIetfTracker(20);
    tracker.sent(4, message(0x16, [2, 1, ...text('demo'), ...text('catalog'), 2, 0x21, 3, 1, 0, 0, 1, 2]));
    expect(tracker.fetchOf(2)).toEqual({ track: 'catalog', descending: true });
  });

  it('draft 22: a fill fetch stream has the request ID of its SUBSCRIBE', () => {
    const tracker = createIetfTracker(22);
    tracker.sent(0, message(0x03, [6, 1, ...text('demo'), ...text('video'), 0]));
    expect(tracker.fetchOf(6)).toEqual({ track: 'video' });
    expect(createIetfTracker(18).fetchOf(6)).toBeUndefined();
  });
});
