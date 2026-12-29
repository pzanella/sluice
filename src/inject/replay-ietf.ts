// What a replay must know of a recorded IETF MoQT session: which request each stream, datagram and answer belongs to (ADR-70).
// Pure code, on top of the control message reader.
import { base64ToBytes, type TraceEvent, type TraceFile } from '../shared/protocol';
import { createIetfTracker, type ControlMessage } from './moqt/control';
import { FETCH_HEADER } from './moqt/fetch';
import { join, parseObjectDatagram, readSubgroupStart, readVi64, writeQuicVarint, writeVi64 } from './moqt/objects';
import { parseServerSetup, readVarint, versionFromProtocol } from './moqt/version';

const SUBSCRIBE = 0x03;
const SUBSCRIBE_OK = 0x04;
const FETCH = 0x16;
/** Messages that ask for something and carry a request ID: PUBLISH_NAMESPACE, TRACK_STATUS, SUBSCRIBE_NAMESPACE, PUBLISH and so on. */
const REQUESTS: ReadonlySet<number> = new Set([SUBSCRIBE, FETCH, 0x06, 0x0d, 0x11, 0x1d, 0x50, 0x51]);
/** Drafts 7 to 16: messages that answer the request ID they start with. */
const ANSWERS: ReadonlySet<number> = new Set([SUBSCRIBE_OK, 0x05, 0x07, 0x08, 0x0b, 0x0e, 0x0f, 0x12, 0x13, 0x18, 0x19, 0x1e, 0x1f]);
/** Enough base64 for the header of a stream: 96 bytes. */
const HEADER_CHARS = 128;

export interface IetfRequest {
  id: number;
  /** What it asks for, without its IDs: two requests for the same thing have the same key. */
  key: string;
  /** The track it is about, when it says. */
  track: string | null;
  /** SUBSCRIBE only: its namespace, a zero byte, then its track. */
  names: string | null;
  /** SUBSCRIBE of drafts 7 to 11: the alias that the app chose. */
  alias: number | null;
}

export interface IetfReplay {
  /** Drafts 7 to 16: all requests and answers are on one stream. */
  oneStream: boolean;
  /** The request in the first message of a stream of the app. Null if it is not whole, or not a request. */
  first(bytes: Uint8Array): IetfRequest | null;
  /** Drafts 7 to 16: the new requests in what the app wrote on its control stream. */
  wrote(bytes: Uint8Array): IetfRequest[];
  /** The recorded request on a stream of the app. */
  onStream(streamId: number): IetfRequest | undefined;
  /** The recorded request that a stream (from its first event) or a datagram belongs to. Null if none is known: a PUBLISH, or other data. */
  ownerOf(event: TraceEvent): number | null;
  request(id: number): IetfRequest | undefined;
  /** The alias that a recorded SUBSCRIBE got. */
  aliasOf(request: number): number | null;
  /** Drafts 7 to 16: the recorded request that answers this one. `rank` says which of the same requests is the best. */
  match(request: IetfRequest, rank: (id: number) => number): number | null;
  /** Drafts 7 to 16: the whole messages that end in this event of the control stream. */
  messages(event: TraceEvent): { raw: Uint8Array<ArrayBuffer>; answers: number | null }[] | undefined;
  /** The same answer, for another request ID. */
  answerFor(raw: Uint8Array<ArrayBuffer>, id: number): Uint8Array<ArrayBuffer>;
  /** The first bytes of a stream or a datagram, with the request ID or the alias that the app uses now. */
  rewrite(bytes: Uint8Array<ArrayBuffer>, id: number, alias: number | null): Uint8Array<ArrayBuffer>;
}

const idOf = (message: ControlMessage): number | null => {
  const id = message.fields.request_id ?? message.fields.subscribe_id;
  return typeof id === 'number' ? id : null;
};

/** The draft of a recording: from its protocol, or from the setup answer of the server (up to draft 14). */
function draftOf(trace: TraceFile): number | null {
  const named = versionFromProtocol(trace.protocol || trace.offered);
  if (named) return named.draft;
  const first = trace.events.find((event) => event.kind === 'bidi' && event.origin === 'local' && event.data);
  const setup = first?.data ? parseServerSetup(base64ToBytes(first.data)) : null;
  return setup !== null && typeof setup === 'object' ? setup.draft : null;
}

/** Null when the recording is not of an IETF MoQT session that Sluice reads. */
export function createIetfReplay(trace: TraceFile): IetfReplay | null {
  const found = draftOf(trace);
  if (found === null || found < 7 || found > 23) return null;
  const draft: number = found;
  const oneStream = draft <= 16;
  const read = draft >= 17 ? readVi64 : readVarint;
  const write = draft >= 17 ? writeVi64 : writeQuicVarint;

  /** Reads requests, and remembers them: a FETCH can join a SUBSCRIBE by its ID. */
  const createReader = (): ((message: ControlMessage) => IetfRequest | null) => {
    const known = new Map<number, IetfRequest>();
    return (message) => {
      const id = idOf(message);
      if (!message.local || id === null || !REQUESTS.has(message.type)) return null;
      const { track_namespace: namespace, track_namespace_prefix: prefix, track_name: name, track_alias: alias, joining_request_id: joins } = message.fields;
      const joined = typeof joins === 'number' ? known.get(joins) : undefined;
      const track = typeof name === 'string' ? name : (joined?.track ?? null);
      const request: IetfRequest = {
        id,
        key: JSON.stringify([message.type, namespace ?? prefix ?? joined?.key ?? null, track]),
        track,
        names: message.type === SUBSCRIBE && track !== null && Array.isArray(namespace) ? `${namespace.join('/')}\u0000${track}` : null,
        alias: typeof alias === 'number' ? alias : null,
      };
      if (known.size < 4096) known.set(id, request);
      return request;
    };
  };

  // The recording: its requests, the alias of each, and its answers.
  const requests = new Map<number, IetfRequest>();
  const byStream = new Map<number, IetfRequest>();
  const byAlias = new Map<number, number>();
  const messagesOf = new Map<TraceEvent, { raw: Uint8Array<ArrayBuffer>; answers: number | null }[]>();
  let now: TraceEvent | null = null;
  const recorded = createReader();
  const tracker = createIetfTracker(draft, (message) => {
    const request = recorded(message);
    if (request) {
      requests.set(request.id, request);
      if (!byStream.has(message.streamId)) byStream.set(message.streamId, request);
      if (draft <= 11 && request.alias !== null) byAlias.set(request.alias, request.id);
    }
    if (message.local) return;
    const id = oneStream ? idOf(message) : (byStream.get(message.streamId)?.id ?? null);
    const alias = message.fields.track_alias;
    if (message.type === SUBSCRIBE_OK && draft >= 12 && id !== null && typeof alias === 'number') byAlias.set(alias, id);
    if (oneStream && now) messagesOf.get(now)?.push({ raw: message.raw.slice(), answers: ANSWERS.has(message.type) ? id : null });
  });
  for (const event of trace.events) {
    if (event.kind !== 'bidi' || event.origin !== 'local' || event.streamId === null) continue;
    now = event;
    if (oneStream) messagesOf.set(event, []);
    if (event.sent) tracker.sent(event.streamId, base64ToBytes(event.sent));
    if (event.data) tracker.received(event.streamId, base64ToBytes(event.data));
  }
  // Not a control stream that Sluice can read: it plays as it is.
  const readable = [...messagesOf.values()].some((list) => list.length > 0);

  const app = createReader();
  let wrote: IetfRequest[] = [];
  const appTracker = createIetfTracker(draft, (message) => {
    const request = app(message);
    if (request) wrote.push(request);
  });

  return {
    oneStream,
    first(bytes) {
      let request: IetfRequest | null | undefined;
      const reader = createReader();
      createIetfTracker(draft, (message) => {
        if (request === undefined) request = reader(message);
      }).sent(0, bytes);
      return request ?? null;
    },
    wrote(bytes) {
      wrote = [];
      appTracker.sent(0, bytes);
      return wrote;
    },
    onStream: (streamId) => byStream.get(streamId),
    ownerOf(event) {
      if (!event.data) return null;
      if (event.kind === 'datagram') {
        const alias = parseObjectDatagram(base64ToBytes(event.data), draft)?.info.trackAlias;
        return alias === undefined ? null : (byAlias.get(alias) ?? null);
      }
      const bytes = base64ToBytes(event.data.slice(0, HEADER_CHARS));
      const type = read(bytes, 0);
      if (type?.value === FETCH_HEADER) return read(bytes, type.next)?.value ?? null;
      const start = readSubgroupStart(bytes, draft);
      return start ? (byAlias.get(start.trackAlias) ?? null) : null;
    },
    request: (id) => requests.get(id),
    aliasOf: (request) => [...byAlias].find(([, id]) => id === request)?.[0] ?? null,
    match(request, rank) {
      let best: number | null = null;
      for (const other of requests.values()) if (other.key === request.key && (best === null || rank(other.id) > rank(best))) best = other.id;
      if (best !== null) return best;
      // The recording keeps only the first bytes that the app wrote: a later request is known by its answer only.
      return requests.has(request.id) ? null : request.id;
    },
    messages: (event) => (readable ? messagesOf.get(event) : undefined),
    answerFor(raw, id) {
      const type = readVarint(raw, 0);
      // Drafts 11 to 16 have a length of 16 bits.
      const start = type && (draft >= 11 ? type.next + 2 : readVarint(raw, type.next)?.next);
      const old = start ? readVarint(raw, start) : null;
      if (!type || !start || !old || old.value === id) return raw;
      const body = join([writeQuicVarint(id), raw.subarray(old.next)]);
      const length = draft >= 11 ? Uint8Array.of(body.length >> 8, body.length & 0xff) : writeQuicVarint(body.length);
      return join([raw.subarray(0, type.next), length, body]);
    },
    rewrite(bytes, id, alias) {
      const type = read(bytes, 0);
      const old = type && read(bytes, type.next);
      const value = type?.value === FETCH_HEADER ? id : alias;
      if (!type || !old || value === null || old.value === value) return bytes;
      return join([bytes.subarray(0, type.next), write(value), bytes.subarray(old.next)]);
    },
  };
}
