// Cuts a fetch stream (FETCH_HEADER, type 0x05) into objects, drafts 11 to 23 (ADR-21). Layouts read from the draft texts on
// 2026-12-01: up to draft 14 each object has all its fields. Draft 15 adds a flags byte, so a field can come from the object
// before. Draft 16 makes the flags a varint and adds End of Range values. Draft 18 writes the group and the object as deltas.
// Draft 20 adds End of Timed-Out Range. Draft 23 adds End of Gone Range, End of Group and End of Track, and changes two deltas:
// an object delta with no group delta adds 2, and an End of Range has its own rules.
// When a rule drops or changes an object, the next one is written again with all its fields, so the app reads the right IDs.
import { MAX_EDITED_BYTES } from '../bytes';
import { createSubgroupFramer, join, readVi64, writeQuicVarint, writeVi64, type MoqtObjectInfo, type ObjectFramer, type ObjectUnit } from './objects';
import { readVarint as readQuicVarint } from './version';

export const FETCH_HEADER = 0x05;
export const FETCH_DRAFTS: ReadonlySet<number> = new Set([11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);

/** What the FETCH message of the app said, by its request ID. */
export interface FetchRequest {
  track?: string;
  /** Drafts 18 and later: groups come in descending order, so a group delta goes down. */
  descending?: boolean;
}
export type FetchLookup = (requestId: number) => FetchRequest | undefined;

type ReadInt = (data: Uint8Array, at: number) => { value: number; next: number } | null;

const SUBGROUP_MASK = 0x03;
const SUBGROUP_ZERO = 0x00;
const SUBGROUP_PRIOR = 0x01;
const SUBGROUP_NEXT = 0x02;
const OBJECT_PRESENT = 0x04;
const GROUP_PRESENT = 0x08;
const PRIORITY_PRESENT = 0x10;
const PROPERTIES_PRESENT = 0x20;
const DATAGRAM = 0x40;
const END_OF_NON_EXISTENT_RANGE = 0x8c;
const END_OF_UNKNOWN_RANGE = 0x10c;
const END_OF_TIMED_OUT_RANGE = 0x20c;
const END_OF_GONE_RANGE = 0x40c;
const END_OF_GROUP = 0x80;
const END_OF_TRACK = 0x81;

/** The flags values of 128 or more that a draft knows. */
function indicators(draft: number): ReadonlySet<number> {
  const out = [END_OF_NON_EXISTENT_RANGE, END_OF_UNKNOWN_RANGE];
  if (draft >= 20) out.push(END_OF_TIMED_OUT_RANGE);
  if (draft >= 23) out.push(END_OF_GONE_RANGE, END_OF_GROUP, END_OF_TRACK);
  return new Set(out);
}
/** Draft 23: after End of Track the prior object ID is 2^64-1, so no object can follow it in the same way. */
const AFTER_TRACK = 2 ** 64 - 1;

/** The fields that an object can take from the object before it. */
interface Prior {
  group: number;
  object: number;
  /** Null until an object with a subgroup came. */
  subgroup: number | null;
  priority: number | null;
}

const EMPTY = new Uint8Array(0);
const safe = (value: number): boolean => value <= Number.MAX_SAFE_INTEGER;
const samePrior = (a: Prior | null, b: Prior | null): boolean =>
  a === b || (a !== null && b !== null && a.group === b.group && a.object === b.object && a.subgroup === b.subgroup && a.priority === b.priority);

interface Parsed {
  group: number;
  object: number;
  /** Null for an object sent as a datagram (drafts 16 and later), and for an End of Range. */
  subgroup: number | null;
  priority: number | null;
  /** The length field and the bytes of the properties, or null when the object has none. */
  properties: Uint8Array | null;
  /** End of Range (drafts 16 and later), End of Group or End of Track (23): the flags value. It has no payload. */
  range: number | null;
  /** End of Group or End of Track: no fields, and the IDs before it stay. */
  marker: boolean;
  /** True when the object has no payload for rules: an object status, an empty object or an End of Range. */
  bypass: boolean;
  /** Where the payload length field starts, where the payload starts, and the end of the object. */
  lengthAt: number;
  payloadAt: number;
  end: number;
}

/** A fetch stream. `lookup` gives the track of the request, from the control messages. */
export function createFetchFramer(draft: number, lookup?: FetchLookup): ObjectFramer {
  const read: ReadInt = draft >= 17 ? readVi64 : readQuicVarint;
  const write = draft >= 17 ? writeVi64 : writeQuicVarint;
  const known = indicators(draft);
  const descending = (): boolean => lookup?.(requestId as number)?.descending ?? false;
  let buffer = new Uint8Array(4096);
  let start = 0;
  let end = 0;
  let raw = false;
  let requestId: number | null = null;
  let headerBytes: Uint8Array | null = null;
  let headerSent = false;
  let prior: Prior | null = null;
  /** The last object or range that reached the app: what the next object written again refers to. */
  let renderedPrior: Prior | null = null;
  let needed = 0;

  const append = (chunk: Uint8Array): void => {
    if (end + chunk.length > buffer.length) {
      const size = end - start;
      const next = size + chunk.length > buffer.length ? new Uint8Array(Math.max(buffer.length * 2, size + chunk.length)) : buffer;
      next.set(buffer.subarray(start, end), 0);
      buffer = next;
      start = 0;
      end = size;
    }
    buffer.set(chunk, end);
    end += chunk.length;
  };

  const takeHeader = (): Uint8Array | null => {
    if (headerSent || !headerBytes) return null;
    headerSent = true;
    return headerBytes;
  };
  const withHeader = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
    const header = takeHeader();
    return header ? join([header, bytes]) : (bytes as Uint8Array<ArrayBuffer>);
  };

  const rawUnit = (bytes: Uint8Array<ArrayBuffer>): ObjectUnit => ({
    moqt: null,
    payload: bytes,
    bypass: false,
    render: (final) => (final ? withHeader(final) : null),
  });

  const giveUp = (): ObjectUnit[] => {
    raw = true;
    const rest = buffer.slice(start, end);
    start = end = 0;
    return rest.length ? [rawUnit(rest)] : [];
  };

  /** The end of the properties (a length, then bytes) at `at`. */
  const propertiesEnd = (data: Uint8Array, at: number): number | null | 'no' => {
    const length = read(data, at);
    if (!length) return null;
    if (length.value > MAX_EDITED_BYTES) return 'no';
    return length.next + length.value;
  };

  /** Up to draft 14: group, subgroup, object, priority, properties, length, status when the length is 0, payload. */
  const parseFull = (data: Uint8Array): Parsed | 'more' | 'no' => {
    const group = read(data, 0);
    const subgroup = group && read(data, group.next);
    const object = subgroup && read(data, subgroup.next);
    if (!group || !subgroup || !object) return 'more';
    if (!safe(group.value) || !safe(subgroup.value) || !safe(object.value)) return 'no';
    const priority = data[object.next];
    if (priority === undefined) return 'more';
    const propsAt = object.next + 1;
    const after = propertiesEnd(data, propsAt);
    if (after === null || after === 'no') return after ?? 'more';
    return finish(data, after, { group: group.value, object: object.value, subgroup: subgroup.value, priority, properties: data.subarray(propsAt, after), range: null }, true);
  };

  /** The payload length, the status (draft 15 and before, when the length is 0) and the payload. */
  const finish = (data: Uint8Array, at: number, fields: Omit<Parsed, 'bypass' | 'lengthAt' | 'payloadAt' | 'end' | 'marker'>, status: boolean): Parsed | 'more' | 'no' => {
    if (at > data.length) {
      needed = at;
      return 'more';
    }
    const length = read(data, at);
    if (!length) return 'more';
    if (length.value > MAX_EDITED_BYTES) return 'no';
    let payloadAt = length.next;
    if (length.value === 0 && status) {
      const code = read(data, payloadAt);
      if (!code) return 'more';
      payloadAt = code.next;
    }
    const total = payloadAt + length.value;
    if (total > data.length) {
      needed = total;
      return 'more';
    }
    return { ...fields, marker: false, bypass: length.value === 0, lengthAt: at, payloadAt, end: total };
  };

  /** Drafts 15 to 18: flags, then only the fields that the flags ask for. */
  const parseFlags = (data: Uint8Array): Parsed | 'more' | 'no' => {
    let flags: number;
    let at: number;
    if (draft === 15) {
      const byte = data[0];
      if (byte === undefined) return 'more';
      if (byte & 0xc0) return 'no';
      flags = byte;
      at = 1;
    } else {
      const field = read(data, 0);
      if (!field) return 'more';
      flags = field.value;
      at = field.next;
      if (flags >= 128 && !known.has(flags)) return 'no';
    }
    const range = flags >= 128 ? flags : null;
    if (flags === END_OF_GROUP || flags === END_OF_TRACK) {
      const object = flags === END_OF_TRACK ? AFTER_TRACK : (prior?.object ?? 0);
      return { group: prior?.group ?? 0, object, subgroup: null, priority: null, properties: null, range, marker: true, bypass: true, lengthAt: at, payloadAt: at, end: at };
    }
    // Draft 23: an End of Range moves by the group delta itself, not by one more.
    const range23 = range !== null && draft >= 23;
    let group: number;
    let groupDelta: number | null = null;
    if (flags & GROUP_PRESENT) {
      const field = read(data, at);
      if (!field) return 'more';
      if (!safe(field.value)) return 'no';
      at = field.next;
      groupDelta = field.value;
      const step = range23 ? field.value : field.value + 1;
      if (draft < 18 || !prior) group = field.value;
      else group = descending() ? prior.group - step : prior.group + step;
      if (group < 0 || !safe(group)) return 'no';
    } else if (prior) group = prior.group;
    else return 'no';
    let subgroup: number | null = null;
    if (range === null && !(draft >= 16 && flags & DATAGRAM)) {
      const mode = flags & SUBGROUP_MASK;
      if (mode === SUBGROUP_ZERO) subgroup = 0;
      else if (mode === SUBGROUP_PRIOR || mode === SUBGROUP_NEXT) {
        if (prior?.subgroup === null || prior === null) return 'no';
        subgroup = prior.subgroup + (mode === SUBGROUP_NEXT ? 1 : 0);
      } else {
        const field = read(data, at);
        if (!field) return 'more';
        if (!safe(field.value)) return 'no';
        subgroup = field.value;
        at = field.next;
      }
    }
    let object: number;
    if (flags & OBJECT_PRESENT) {
      const field = read(data, at);
      if (!field) return 'more';
      at = field.next;
      if (draft < 18 || !prior) object = field.value;
      else if (range23) object = groupDelta === 0 ? prior.object + field.value + 1 : field.value;
      else if (groupDelta !== null) object = field.value;
      else object = prior.object + field.value + (draft >= 23 ? 2 : 0);
    } else if (prior) object = prior.object + 1;
    else return 'no';
    if (!safe(object)) return 'no';
    if (range !== null) return { group, object, subgroup: null, priority: null, properties: null, range, marker: false, bypass: true, lengthAt: at, payloadAt: at, end: at };
    let priority: number | null;
    if (flags & PRIORITY_PRESENT) {
      const byte = data[at];
      if (byte === undefined) return 'more';
      priority = byte;
      at++;
    } else if (prior?.priority !== null && prior !== null) priority = prior.priority;
    else return 'no';
    let properties: Uint8Array | null = null;
    if (flags & PROPERTIES_PRESENT) {
      const after = propertiesEnd(data, at);
      if (after === null || after === 'no') return after ?? 'more';
      if (after > data.length) {
        needed = after;
        return 'more';
      }
      properties = data.subarray(at, after);
      at = after;
    }
    return finish(data, at, { group, object, subgroup, priority, properties, range: null }, draft === 15);
  };

  /** The object with all its fields, relative to the last one that reached the app. Null if the deltas cannot say it. */
  const encode = (parsed: Parsed, payload: Uint8Array, before: Prior | null): Uint8Array | null => {
    const tail = parsed.range === null ? join([write(payload.length), payload]) : EMPTY;
    if (draft <= 14) {
      return join([write(parsed.group), write(parsed.subgroup ?? 0), write(parsed.object), Uint8Array.of(parsed.priority ?? 0), parsed.properties ?? Uint8Array.of(0), tail]);
    }
    if (parsed.marker) return write(parsed.range as number);
    let flags = parsed.range ?? PRIORITY_PRESENT | OBJECT_PRESENT;
    let groupBytes: Uint8Array = EMPTY;
    let objectBytes: Uint8Array | null;
    if (parsed.range !== null && draft >= 23 && before !== null) {
      // Draft 23, End of Range: the group moves by the delta. With no move, the object is a delta plus one; else it is absolute.
      const delta = descending() ? before.group - parsed.group : parsed.group - before.group;
      const object = delta === 0 ? parsed.object - before.object - 1 : parsed.object;
      if (delta < 0 || object < 0) return null;
      return join([write(flags), write(delta), write(object)]);
    }
    if (draft >= 18 && before !== null && before.group === parsed.group) {
      // A group field always moves to another group, so the same group has no group field and an object delta.
      if (parsed.range !== null) return null;
      const next = before.object + 1;
      if (draft >= 23 && parsed.object === next) {
        // Draft 23: with no object field the object is the next one, and a delta adds 2.
        flags &= ~OBJECT_PRESENT;
        objectBytes = EMPTY;
      } else {
        const delta = parsed.object - before.object - (draft >= 23 ? 2 : 0);
        if (delta < 0) return null;
        objectBytes = write(delta);
      }
    } else {
      const delta = draft < 18 || before === null ? parsed.group : descending() ? before.group - parsed.group - 1 : parsed.group - before.group - 1;
      if (delta < 0) return null;
      groupBytes = write(delta);
      flags |= GROUP_PRESENT;
      objectBytes = write(parsed.object);
    }
    if (parsed.range !== null) return join([write(flags), groupBytes, objectBytes]);
    let subgroupBytes: Uint8Array = EMPTY;
    if (parsed.subgroup === null) flags |= DATAGRAM;
    else {
      flags |= SUBGROUP_MASK;
      subgroupBytes = write(parsed.subgroup);
    }
    if (parsed.properties) flags |= PROPERTIES_PRESENT;
    const flagBytes = draft === 15 ? Uint8Array.of(flags) : write(flags);
    return join([flagBytes, groupBytes, subgroupBytes, objectBytes, Uint8Array.of(parsed.priority ?? 0), parsed.properties ?? EMPTY, tail]);
  };

  const parseObject = (units: ObjectUnit[]): 'next' | 'more' | 'no' => {
    const data = buffer.subarray(start, end);
    const parsed = draft <= 14 ? parseFull(data) : parseFlags(data);
    if (parsed === 'more' || parsed === 'no') return parsed;
    const original = data.slice(0, parsed.end);
    const payload = original.slice(parsed.payloadAt);
    // The buffer is used again for the next bytes, so the properties must point into the copy.
    if (parsed.properties) {
      const from = parsed.properties.byteOffset - data.byteOffset;
      parsed.properties = original.subarray(from, from + parsed.properties.length);
    }
    const priorBefore = prior;
    const after: Prior = {
      group: parsed.group,
      object: parsed.object,
      // An End of Range or a datagram object keeps the subgroup and the priority of the object before (draft 17, 10.4.4.2).
      subgroup: parsed.subgroup ?? prior?.subgroup ?? null,
      priority: parsed.priority ?? prior?.priority ?? null,
    };
    prior = after;
    const request = requestId as number;
    const info: MoqtObjectInfo | null =
      parsed.range === null ? { trackAlias: request, fetch: request, group: parsed.group, subgroup: parsed.subgroup, object: parsed.object } : null;
    const track = lookup?.(request)?.track;
    if (info && track !== undefined) info.track = track;
    const render = (final: Uint8Array<ArrayBuffer> | null): Uint8Array<ArrayBuffer> | null => {
      if (!parsed.bypass && (!final || final.length === 0)) return null;
      const same = parsed.bypass || final === payload;
      let bytes: Uint8Array | null;
      // Up to draft 14 an object never refers to the one before, so only its own payload can change its bytes.
      if (parsed.marker || (same && (draft <= 14 || samePrior(renderedPrior, priorBefore)))) bytes = original;
      else if (parsed.bypass && parsed.range === null) {
        // An object status or an empty object: the fields again, then its length and status as they are.
        const head = encode(parsed, EMPTY, renderedPrior);
        bytes = head && join([head.subarray(0, head.length - 1), original.subarray(parsed.lengthAt)]);
      } else bytes = encode(parsed, final as Uint8Array, renderedPrior);
      // The deltas cannot say it (an order that the text forbids): the fields as they came.
      if (!bytes) bytes = same ? original : join([original.subarray(0, parsed.lengthAt), write((final as Uint8Array).length), final as Uint8Array]);
      renderedPrior = {
        group: parsed.marker ? (renderedPrior?.group ?? parsed.group) : parsed.group,
        object: parsed.range === END_OF_GROUP ? (renderedPrior?.object ?? parsed.object) : parsed.object,
        subgroup: parsed.subgroup ?? renderedPrior?.subgroup ?? null,
        priority: parsed.priority ?? renderedPrior?.priority ?? null,
      };
      return withHeader(bytes);
    };
    units.push({ moqt: info, payload: parsed.bypass ? original : payload, bypass: parsed.bypass, render });
    start += parsed.end;
    return 'next';
  };

  return {
    push(chunk) {
      if (raw) return [rawUnit(chunk)];
      append(chunk);
      if (end - start < needed) return [];
      needed = 0;
      const units: ObjectUnit[] = [];
      if (requestId === null) {
        const data = buffer.subarray(start, end);
        const type = read(data, 0);
        const id = type && read(data, type.next);
        if (!type || !id) return units;
        if (type.value !== FETCH_HEADER || !safe(id.value)) return giveUp();
        requestId = id.value;
        headerBytes = data.slice(0, id.next);
        start += id.next;
      }
      for (;;) {
        const step = parseObject(units);
        if (step === 'next') continue;
        if (step === 'no') units.push(...giveUp());
        if (step === 'more' && end - start > MAX_EDITED_BYTES) units.push(...giveUp());
        return units;
      }
    },
    end() {
      if (raw) return [];
      const units = giveUp();
      if (headerBytes) units.push({ moqt: null, payload: new Uint8Array(0), bypass: true, render: () => (takeHeader() as Uint8Array<ArrayBuffer> | null) });
      return units;
    },
  };
}

/** A stream that the peer opened: a fetch stream when its type says so, else a subgroup stream. */
export function createUniFramer(draft: number, lookup?: FetchLookup): ObjectFramer {
  let inner: ObjectFramer | null = null;
  const read: ReadInt = draft >= 17 ? readVi64 : readQuicVarint;
  return {
    push(chunk) {
      if (!inner) {
        const type = read(chunk, 0);
        inner = type?.value === FETCH_HEADER && FETCH_DRAFTS.has(draft) ? createFetchFramer(draft, lookup) : createSubgroupFramer(draft);
      }
      return inner.push(chunk);
    },
    end: () => (inner ? inner.end() : []),
  };
}
