// A session that plays a recording, with no server. It has the shape of the native objects, and the normal wrappers go on top,
// so rules and the panel work as in a live session. Writes of the app go nowhere (ADR-19).
import { base64ToBytes, type TraceEvent, type TraceFile } from '../shared/protocol';
import { join, writeQuicVarint } from './moqt/objects';
import { readRequest, type Request } from './moqt/request';
import { readVarint } from './moqt/version';
import { createIetfReplay, type IetfRequest } from './replay-ietf';

/** How well a recorded request answers the request of the app now. 0 = not at all. */
function matchScore(recorded: Request, now: Request): number {
  if (recorded.type !== now.type) return 0;
  if (recorded.names !== null || now.names !== null) return recorded.names === now.names ? 3 : 0;
  if (recorded.text !== '' || now.text !== '') {
    if (recorded.text === now.text) return 2;
    // IETF drafts up to 16 use one control stream: the recording has the first bytes the app wrote on it, the setup and the
    // requests after it, while the app has written only its setup so far.
    return now.text !== '' && recorded.text.startsWith(`${now.text} `) ? 1.5 : 0;
  }
  return 1;
}

/** A moq-lite group stream starts with type 0, a size, then the subscribe ID. Null if the chunk does not start with a whole header. */
function readGroupHeader(chunk: Uint8Array): { typeEnd: number; id: number; idEnd: number; end: number } | null {
  const type = readVarint(chunk, 0);
  if (!type || type.value !== 0) return null;
  const size = readVarint(chunk, type.next);
  if (!size || size.next + size.value > chunk.length) return null;
  const id = readVarint(chunk, size.next);
  if (!id || id.next > size.next + size.value) return null;
  return { typeEnd: type.next, id: id.value, idEnd: id.next, end: size.next + size.value };
}

/** Puts the subscribe ID of the app in place of the recorded one, in the header of a moq-lite group stream. */
function rewriteGroupHeader(chunk: Uint8Array<ArrayBuffer>, ids: Map<number, number>): Uint8Array<ArrayBuffer> {
  const header = readGroupHeader(chunk);
  const mapped = header ? ids.get(header.id) : undefined;
  if (!header || mapped === undefined || mapped === header.id) return chunk;
  const body = join([writeQuicVarint(mapped), chunk.subarray(header.idEnd, header.end)]);
  return join([chunk.subarray(0, header.typeEnd), writeQuicVarint(body.length), body, chunk.subarray(header.end)]);
}

/** Of the answer on a request stream, kept for an app that asks again. A control answer is small. */
const MAX_GIVEN_BYTES = 64 * 1024;

/** The track in the names of a moq-lite request: broadcast, then a zero byte, then the track. */
const trackOf = (names: string): string => names.slice(names.indexOf('\u0000') + 1);
/** The end of a track name, after its last dot: `avc3` in `1.avc3`. Null with no such end. */
const extOf = (track: string): string | null => {
  const dot = track.lastIndexOf('.');
  return dot > 0 && dot < track.length - 1 ? track.slice(dot + 1) : null;
};

/** The kind of a moq-lite track, from the end of its name: `avc3` in `2.avc3`. Null with no such end. */
function kindOf(names: string): string | null {
  const track = names.slice(names.indexOf('\u0000') + 1);
  const dot = track.lastIndexOf('.');
  return dot > 0 && dot < track.length - 1 ? `${names.slice(0, names.indexOf('\u0000'))}\u0000${track.slice(dot + 1)}` : null;
}

/** How long a recorded group waits for the app to ask for its track, in the time of the recording, and how many bytes of such groups can wait (ADR-59). */
const HOLD_FOR_REQUEST_MS = 5000;
const MAX_HELD_BYTES = 16 * 1024 * 1024;
/** The clock waits this long for the app to ask for a recorded media track (ADR-70). Then the recording plays with no more waiting. */
export const MAX_START_WAIT_MS = 5 * 60_000;
/** From the request of the app to the first data of its track, as from a server that is near: the answer comes first. */
const ANSWER_MS = 20;
/** A track that starts this much before the one that the app asked for is still played with it: audio starts a bit before video. */
const LEAD_MS = 1000;

/** With no write, a stream of the app gets a recorded stream in the order of opening after this. */
const BIND_WAIT_MS = 300;
/** A request that is not whole yet is taken as it is after this much time with no more writes. */
const SETTLE_MS = 30;

interface ReplayEnv {
  setTimeout(run: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
  now(): number;
  /** Called once, when the last event has played and no close was recorded. The session stays open, so the app holds its last frame. */
  onEnd?: () => void;
}

export interface ReplaySession {
  ready: Promise<void>;
  closed: Promise<WebTransportCloseInfo>;
  draining: Promise<void>;
  datagrams: WebTransportDatagramDuplexStream;
  incomingUnidirectionalStreams: ReadableStream;
  incomingBidirectionalStreams: ReadableStream;
  createBidirectionalStream(): WebTransportBidirectionalStream;
  createUnidirectionalStream(): WritableStream;
  close(info?: WebTransportCloseInfo): void;
  /** `waiting`: the clock stands still until the app asks for a recorded track. */
  progress(): { elapsedMs: number; totalMs: number; ended: boolean; waiting?: boolean };
}

const makeBytes = (): { stream: ReadableStream<Uint8Array>; controller: ReadableByteStreamController } => {
  let controller!: ReadableByteStreamController;
  const stream = new ReadableStream<Uint8Array>({
    type: 'bytes',
    start(c) {
      controller = c as unknown as ReadableByteStreamController;
    },
  });
  return { stream, controller };
};

export function createReplaySession(trace: TraceFile, env: ReplayEnv): ReplaySession {
  const closeBytes = (controller: ReadableByteStreamController): void => {
    try {
      controller.close();
      controller.byobRequest?.respond(0);
    } catch {
      // The app cancelled it.
    }
  };
  const makeOuter = (): { stream: ReadableStream; controller: ReadableStreamDefaultController } => {
    let controller!: ReadableStreamDefaultController;
    const stream = new ReadableStream({
      start(c) {
        controller = c;
      },
    });
    return { stream, controller };
  };

  const datagram = makeBytes();
  const uni = makeOuter();
  const bidi = makeOuter();
  const open = new Map<number, ReadableByteStreamController>();
  // Streams that the app opened in the recording. It gets them in the same order when it opens streams now. By ID, which is the order
  // of opening: the first answers can come in another order.
  const localIds = new Set<number>();
  for (const event of trace.events) {
    if (event.origin === 'local' && event.streamId !== null) localIds.add(event.streamId);
  }
  // The protocol that the server chose, or the one that the page offered when the server chose none.
  const lite = (trace.protocol || trace.offered || '').startsWith('moq-lite');
  const asked = new Map<number, Uint8Array>();
  for (const event of trace.events) {
    if (event.origin === 'local' && event.streamId !== null && event.sent && !asked.has(event.streamId)) asked.set(event.streamId, base64ToBytes(event.sent));
  }
  const byRequest = asked.size > 0;
  const ietf = lite || !byRequest ? null : createIetfReplay(trace);
  /** The first message of a stream of the app. An IETF SUBSCRIBE (draft 17 and later) gets the names of its track, as in moq-lite. */
  const readFirst = (bytes: Uint8Array): Request & { ietf?: IetfRequest } => {
    const request = readRequest(bytes, lite);
    const first = ietf && !ietf.oneStream ? ietf.first(bytes) : null;
    return first ? { ...request, names: first.names, ietf: first } : request;
  };
  interface Slot {
    id: number;
    request: Request | null;
    stream: ReadableStream<Uint8Array>;
    used: boolean;
    /** What the slot has given so far, so an app that asks again for the same thing gets the same answer. */
    given: Uint8Array<ArrayBuffer>[];
    givenBytes: number;
    /** Streams of the app that asked again: they get each new byte too. */
    copies: ReadableByteStreamController[];
    /** The recorded answer is complete: a copy made now ends after what was given. */
    ended: boolean;
  }
  const slots: Slot[] = [];
  for (const id of [...localIds].sort((a, b) => a - b)) {
    const made = makeBytes();
    open.set(id, made.controller);
    const sent = asked.get(id);
    slots.push({ id, request: sent ? readFirst(sent) : null, stream: made.stream, used: false, given: [], givenBytes: 0, copies: [], ended: false });
  }
  const slotById = new Map(slots.map((slot) => [slot.id, slot]));
  /** Recorded subscribe ID to the ID the app uses now, for moq-lite group headers. */
  const ids = new Map<number, number>();
  /**
   * moq-lite: the recorded subscribe IDs that have groups in the recording, with their track when known (ADR-59). A player that
   * starts again often asks first for a quality that the recording has no groups of (it played another one then).
   */
  const media = new Map<number, string | null>();
  if (lite) {
    const seen = new Set<number>();
    for (const event of trace.events) {
      if (event.kind !== 'uni' || event.streamId === null || !event.data || seen.has(event.streamId)) continue;
      seen.add(event.streamId);
      const header = readGroupHeader(base64ToBytes(event.data));
      if (header && !media.has(header.id)) media.set(header.id, null);
    }
    for (const slot of slots) {
      const id = slot.request?.subscribeId;
      const names = slot.request?.names;
      if (id != null && names && media.has(id)) media.set(id, trackOf(names));
    }
    for (const track of trace.summary?.tracks ?? []) if (track.alias !== undefined && media.get(track.alias) === null) media.set(track.alias, track.name);
  }

  /** The recorded request (moq-lite: subscribe ID) that the start of a uni stream, or a datagram, belongs to. Null: play it at its time. */
  const ownerOf = (event: TraceEvent): number | null => {
    if (!byRequest || !event.data) return null;
    if (ietf) return ietf.ownerOf(event);
    return lite && event.kind === 'uni' ? (readGroupHeader(base64ToBytes(event.data))?.id ?? null) : null;
  };
  /** The first event of each uni stream, and each datagram, with its owner. */
  const owners = new Map<TraceEvent, number>();
  {
    const seen = new Set<number>();
    for (const event of trace.events) {
      if (event.kind === 'bidi') continue;
      if (event.kind === 'uni') {
        if (event.streamId === null || seen.has(event.streamId)) continue;
        seen.add(event.streamId);
      }
      const owner = ownerOf(event);
      if (owner !== null) owners.set(event, owner);
    }
  }
  const withData = new Set(owners.values());
  /** What a recorded request asks for. Null when the recording does not say. */
  const trackKey = (recorded: number): string | null => (lite ? (media.get(recorded) ?? null) : (ietf?.request(recorded)?.key ?? null));
  /** Names that only the app of now gave: a recording keeps only the first bytes of a control stream. */
  const appTracks = new Map<number, string>();
  const isCatalog = (recorded: number): boolean =>
    ((lite ? media.get(recorded) : ietf?.request(recorded)?.track) ?? appTracks.get(recorded) ?? '').includes('catalog');
  /** IETF: the alias that the app knows for a recorded SUBSCRIBE. */
  const aliases = new Map<number, number>();
  /** A recorded subscription with groups, of a track of the same kind (`1.avc3` for `0.avc3`). One that no request has yet comes first. */
  const mediaLike = (names: string): number | null => {
    const kind = extOf(trackOf(names));
    if (kind === null) return null;
    const same = [...media].filter(([, track]) => track !== null && extOf(track) === kind).map(([id]) => id);
    return same.find((id) => !ids.has(id)) ?? same[0] ?? null;
  };
  /** The kind of each subscription of the app now (`avc3`), the newest last. */
  const appKinds = new Map<number, string>();
  /**
   * The newest subscription of the app of the same kind as a recorded track. A recording follows the quality that the player
   * picked then (2.avc3, then 1.avc3): the player now gets all of it on the subscription it has, as it would get from a server
   * that changes quality.
   */
  const sameKind = (recorded: number): number | null => {
    // The same track asked twice in the recording (the user stopped the player and started it): the app now asked once.
    const key = trackKey(recorded);
    if (key !== null && !isCatalog(recorded)) {
      const twin = [...ids.keys()].filter((id) => id !== recorded && trackKey(id) === key).at(-1);
      if (twin !== undefined) {
        const alias = aliases.get(twin);
        if (alias !== undefined) aliases.set(recorded, alias);
        return ids.get(twin) as number;
      }
    }
    const track = media.get(recorded);
    const kind = track ? extOf(track) : null;
    if (kind === null) return null;
    let found: number | null = null;
    for (const [id, appKind] of appKinds) if (appKind === kind) found = id;
    return found;
  };
  /** The app has a new ID for a recorded request. The recorded tracks that go to the same subscription follow it. */
  const setId = (recorded: number, id: number): void => {
    const old = ids.get(recorded);
    if (old !== undefined) for (const [other, value] of ids) if (value === old) ids.set(other, id);
    ids.set(recorded, id);
  };
  /** Set below: the app asked for what this recorded request asked. */
  let onAsk: (recorded: number) => void = () => undefined;
  /** IETF: the app asked now, with its own request ID, for what a recorded request asked. */
  const askIetf = (recorded: number, now: IetfRequest): void => {
    setId(recorded, now.id);
    if (now.track !== null) appTracks.set(recorded, now.track);
    const alias = now.alias ?? ietf?.aliasOf(recorded) ?? null;
    if (alias !== null) aliases.set(recorded, alias);
    onAsk(recorded);
  };
  const pair = (readable: ReadableStream<Uint8Array>, writable: WritableStream = new WritableStream()): WebTransportBidirectionalStream =>
    ({ readable, writable }) as unknown as WebTransportBidirectionalStream;
  /** Streams of the app that wait for a recorded stream, or got none: they close at the end. */
  const waiting = new Set<ReadableByteStreamController>();

  /**
   * The recorded stream for a request of the app (ADR-43, ADR-56). First a free one that answers the same request. If none: the
   * same request again (a player that subscribes again after a recovery), or a track of the same kind (`2.avc3` for `1.avc3`:
   * a player that picks another quality). Both get a copy of the recorded answer, and the groups of the recorded track go to the
   * new subscription.
   */
  const pick = (bytes: Uint8Array | null): { slot: Slot; again: boolean } | null => {
    const free = slots.filter((slot) => !slot.used);
    if (!bytes) {
      const slot = free[0];
      return slot ? { slot, again: false } : null;
    }
    const now = readFirst(bytes);
    let best: Slot | null = null;
    let bestScore = 0;
    for (const slot of free) {
      let score = slot.request ? matchScore(slot.request, now) : 0;
      // Drafts 7 to 16 have one control stream, and a setup can hold no text to compare.
      if (slot === controlSlot && slot.request?.type === now.type) score = Math.max(score, 1);
      // The same request made twice in the recording: the one that has data comes first.
      const recorded = slot.request?.subscribeId ?? ietf?.onStream(slot.id)?.id;
      if (score > 0 && recorded != null && withData.has(recorded)) score += 0.1;
      if (score > bestScore) {
        best = slot;
        bestScore = score;
      }
    }
    let again = false;
    if (!best && now.names !== null) {
      best = slots.find((slot) => slot.used && slot.request?.names === now.names) ?? null;
      again = best !== null;
    }
    if (!best && now.names !== null) {
      const kind = kindOf(now.names);
      const same = slots.filter((slot) => slot.request?.names != null && kind !== null && kindOf(slot.request.names) === kind);
      best = same.find((slot) => !slot.used) ?? same.find((slot) => slot.used) ?? null;
      again = best?.used === true;
    }
    // The recording has no groups for this request: the recorded track of the same kind plays in its place (another quality).
    let instead: number | null = null;
    if (lite && now.names !== null && now.subscribeId !== null) {
      const recorded = best?.request?.subscribeId;
      if (recorded == null || !media.has(recorded)) instead = mediaLike(now.names);
      if (!best && instead !== null) {
        best = slots.find((slot) => slot.request?.subscribeId === instead) ?? null;
        again = best?.used === true;
      }
    }
    const map = (recorded: number): void => {
      if (now.subscribeId === null) return;
      setId(recorded, now.subscribeId);
      const kind = now.names === null ? null : extOf(trackOf(now.names));
      if (kind !== null) {
        appKinds.delete(now.subscribeId);
        appKinds.set(now.subscribeId, kind);
      }
      onAsk(recorded);
    };
    if (instead !== null) map(instead);
    if (!best) return null;
    answerNow(best.id);
    const recordedIetf = ietf && !ietf.oneStream ? ietf.onStream(best.id) : undefined;
    if (recordedIetf && now.ietf) askIetf(recordedIetf.id, now.ietf);
    if (best.request?.subscribeId != null && best.request.subscribeId !== instead) map(best.request.subscribeId);
    return { slot: best, again };
  };

  /** Set below: gives the recorded answer on a stream of the app now, also when its time has not come. */
  let answerNow: (slotId: number) => void = () => undefined;

  /** Drafts 7 to 16: the recorded answers to each request, and how many of them their time has come for. */
  const answers = new Map<number, { raws: Uint8Array<ArrayBuffer>[]; due: number }>();
  if (ietf?.oneStream) {
    for (const event of trace.events) {
      for (const { raw, answers: id } of ietf.messages(event) ?? []) {
        if (id === null) continue;
        const entry = answers.get(id) ?? { raws: [], due: 0 };
        entry.raws.push(raw);
        answers.set(id, entry);
      }
    }
  }
  const controlSlot = ietf?.oneStream ? slots[0] : undefined;
  const answer = (raw: Uint8Array<ArrayBuffer>, id: number): void => {
    try {
      if (controlSlot && ietf) open.get(controlSlot.id)?.enqueue(ietf.answerFor(raw, id));
    } catch {
      // The app cancelled it.
    }
  };
  /** Drafts 7 to 16: each new request of the app gets its recorded answer, with the request ID of the app. */
  const readControl = (chunk: Uint8Array): void => {
    for (const now of ietf?.wrote(chunk) ?? []) {
      const recorded = ietf?.match(now, (id) => (ids.has(id) ? 0 : 2) + (withData.has(id) ? 1 : 0)) ?? null;
      if (recorded === null) continue;
      const entry = answers.get(recorded);
      if (entry) {
        entry.due = Math.max(entry.due, 1);
        for (const raw of entry.raws.slice(0, entry.due)) answer(raw, now.id);
      }
      askIetf(recorded, now);
    }
  };

  /** A stream of the app: it gets the recorded stream that answers what it writes first (ADR-43). */
  const lazyPair = (): WebTransportBidirectionalStream => {
    let bind!: (source: ReadableStream<Uint8Array> | null) => void;
    const bound = new Promise<ReadableStream<Uint8Array> | null>((resolve) => {
      bind = resolve;
    });
    let chosen = false;
    const choose = (bytes: Uint8Array | null): void => {
      if (chosen) return;
      chosen = true;
      env.clearTimeout(timer);
      const found = pick(bytes);
      if (!found) return bind(null);
      if (!found.again) {
        found.slot.used = true;
        return bind(found.slot.stream);
      }
      // A copy of what the recorded stream gave so far, then each new byte of it.
      const copy = makeBytes();
      for (const chunk of found.slot.given) copy.controller.enqueue(chunk.slice());
      if (found.slot.ended) closeBytes(copy.controller);
      else {
        found.slot.copies.push(copy.controller);
        waiting.add(copy.controller);
      }
      bind(copy.stream);
    };
    const timer = env.setTimeout(() => choose(null), BIND_WAIT_MS);
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let own: ReadableByteStreamController | null = null;
    const readable = new ReadableStream<Uint8Array>({
      type: 'bytes',
      start(c) {
        own = c as unknown as ReadableByteStreamController;
        waiting.add(own);
      },
      async pull(c) {
        const source = await bound;
        if (!source) return new Promise<void>(() => undefined);
        reader ??= source.getReader();
        const { value, done } = await reader.read();
        if (done) {
          if (own) waiting.delete(own);
          closeBytes(c as unknown as ReadableByteStreamController);
        } else c.enqueue(value as Uint8Array<ArrayBuffer>);
      },
      cancel(reason) {
        if (own) waiting.delete(own);
        return reader?.cancel(reason);
      },
    });
    // An app can write one request in several writes (moq-lite writes the type, then the message). Wait until it is whole.
    let written = new Uint8Array(0);
    let settle: ReturnType<typeof setTimeout> | null = null;
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        if (ietf?.oneStream) readControl(chunk);
        if (chosen) return;
        written = join([written, chunk]).slice(0, 4096);
        if (settle !== null) env.clearTimeout(settle);
        const request = readFirst(written);
        if (request.names !== null || written.length >= 4096) choose(written);
        else settle = env.setTimeout(() => choose(written), SETTLE_MS);
      },
    });
    return pair(readable, writable);
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let ended = false;
  let finishClosed!: (info: WebTransportCloseInfo) => void;
  const closed = new Promise<WebTransportCloseInfo>((resolve) => {
    finishClosed = resolve;
  });
  const end = (info: WebTransportCloseInfo): void => {
    if (ended) return;
    ended = true;
    if (timer !== null) env.clearTimeout(timer);
    if (waitTimer !== null) env.clearTimeout(waitTimer);
    held.clear();
    closeBytes(datagram.controller);
    for (const controller of open.values()) closeBytes(controller);
    for (const controller of waiting) closeBytes(controller);
    for (const { controller } of [uni, bidi]) {
      try {
        controller.close();
      } catch {
        // The app cancelled it.
      }
    }
    finishClosed(info);
  };

  /**
   * Group streams of a recorded subscription that the app has not made now (ADR-59). They wait for it: a video group lost at the
   * start is a key frame lost. If the app does not ask in time, they never go to it: their subscribe ID can be the ID of another
   * track now (a player that starts on another quality), and the decoder would get two tracks. A catalog waits with no limit: it
   * is small, and a user can pick another broadcast late.
   */
  const held = new Map<number, { recorded: number; events: TraceEvent[]; at: number }>();
  let heldBytes = 0;
  /** Group streams that waited too long: the rest of them is dropped too. */
  const unasked = new Set<number>();
  const hold = (id: number, recorded: number, event: TraceEvent): void => {
    const size = event.data?.length ?? 0;
    if (heldBytes + size > MAX_HELD_BYTES) {
      if (!event.fin) unasked.add(id);
      return;
    }
    heldBytes += size;
    held.set(id, { recorded, events: [event], at: event.t });
  };
  /** Forgets the media groups that wait since before this time of the recording. */
  const dropHeld = (before: number): void => {
    for (const [id, entry] of held) {
      if (entry.at >= before || isCatalog(entry.recorded)) continue;
      held.delete(id);
      for (const e of entry.events) heldBytes -= e.data?.length ?? 0;
      if (!entry.events.some((e) => e.fin)) unasked.add(id);
    }
  };
  /** The app asked for a recorded subscription: its groups that waited go to the app now, in order. */
  const release = (recorded: number): void => {
    if (ended) return;
    for (const [id, entry] of [...held]) {
      if (entry.recorded !== recorded) {
        // A track of the same kind that the app did not ask for goes to its subscription of that kind.
        const target = ids.has(entry.recorded) ? null : sameKind(entry.recorded);
        if (target === null) continue;
        ids.set(entry.recorded, target);
      }
      held.delete(id);
      for (const e of entry.events) heldBytes -= e.data?.length ?? 0;
      for (const e of entry.events) play(e);
    }
  };
  /** With the IDs that the app uses now. */
  const withIds = (event: TraceEvent, bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => {
    const owner = owners.get(event);
    const id = owner === undefined ? undefined : ids.get(owner);
    if (owner === undefined || id === undefined) return bytes;
    return ietf ? ietf.rewrite(bytes, id, aliases.get(owner) ?? null) : rewriteGroupHeader(bytes, ids);
  };
  /** The app did not ask for the track of this event. A subscription of the same kind takes it, if there is one. */
  const notAsked = (event: TraceEvent): boolean => {
    const owner = owners.get(event);
    if (owner === undefined || ids.has(owner)) return false;
    const target = sameKind(owner);
    if (target !== null) ids.set(owner, target);
    return target === null;
  };
  /** Drafts 7 to 16: an answer goes to the app only if the app asked. The other messages go at their time. */
  const playControl = (parts: { raw: Uint8Array<ArrayBuffer>; answers: number | null }[], last: ReadableByteStreamController | null): void => {
    for (const { raw, answers: recorded } of parts) {
      const entry = recorded === null ? undefined : answers.get(recorded);
      if (!entry || recorded === null) {
        if (controlSlot) open.get(controlSlot.id)?.enqueue(raw.slice());
        continue;
      }
      const at = entry.raws.indexOf(raw);
      const id = ids.get(recorded);
      // One that the app already has came with its request.
      if (at < entry.due) continue;
      entry.due = at + 1;
      if (id !== undefined) answer(raw, id);
    }
    if (last) closeBytes(last);
  };
  const play = (event: TraceEvent): void => {
    if (event.kind === 'datagram') {
      if (event.data && (freeRun || !notAsked(event))) {
        try {
          datagram.controller.enqueue(withIds(event, base64ToBytes(event.data)));
        } catch {
          // The app cancelled it.
        }
      }
      return;
    }
    const id = event.streamId as number;
    if (unasked.has(id)) {
      if (event.fin) unasked.delete(id);
      return;
    }
    const waits = held.get(id);
    if (waits) {
      heldBytes += event.data?.length ?? 0;
      waits.events.push(event);
      return;
    }
    let controller = open.get(id);
    // An IETF app that never asked in a way that Sluice reads gets all of it, once the clock has waited long enough.
    if (!controller && !(ietf && freeRun) && notAsked(event)) return hold(id, owners.get(event) as number, event);
    if (!controller) {
      const made = makeBytes();
      controller = made.controller;
      open.set(id, controller);
      try {
        if (event.kind === 'uni') uni.controller.enqueue(made.stream);
        else bidi.controller.enqueue(pair(made.stream));
      } catch {
        // The app cancelled it.
      }
    }
    try {
      if (event.data) {
        const parts = ietf?.messages(event);
        if (parts) return playControl(parts, event.fin ? controller : null);
        const bytes = withIds(event, base64ToBytes(event.data));
        const slot = slotById.get(id);
        if (slot) {
          if (slot.givenBytes < MAX_GIVEN_BYTES) {
            slot.given.push(bytes.slice());
            slot.givenBytes += bytes.byteLength;
          }
          for (const copy of slot.copies) {
            try {
              copy.enqueue(bytes.slice());
            } catch {
              // That stream of the app is gone.
            }
          }
        }
        controller.enqueue(bytes);
      }
      if (event.fin) {
        closeBytes(controller);
        // The copies of a request asked again end with the recorded answer.
        const slot = slotById.get(id);
        if (slot) slot.ended = true;
        for (const copy of slot?.copies.splice(0) ?? []) {
          waiting.delete(copy);
          closeBytes(copy);
        }
      }
    } catch {
      // The app cancelled it.
    }
  };

  let start = env.now();
  let next = 0;
  let done = false;
  const totalMs = trace.events.at(-1)?.t ?? 0;
  /** Events that played before their time. */
  const early = new Set<TraceEvent>();
  /** 1: the app asked for a catalog that has data in the recording. 2: for a media track. The clock never waits again after that. */
  let reached = 0;
  /** The clock waited for too long: it does not wait any more. */
  let freeRun = false;
  /** The time in the recording where the clock stands still, or null when it runs. */
  let pausedAt: number | null = null;
  /** Media that no track asked for is not kept from before this time: the clock went past it. */
  let skipBefore = 0;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  const levelOf = (recorded: number): number => (isCatalog(recorded) ? 1 : 2);
  /**
   * The next data is of a track that the app did not ask for, and the app has no track to play yet (ADR-70). A user can start the
   * player late: the recording waits for it, and all of it plays at its recorded pace. Data given late and all at once can stop a player.
   */
  const mustWait = (event: TraceEvent): boolean => {
    if (freeRun || reached === 2) return false;
    const owner = owners.get(event);
    return owner !== undefined && !ids.has(owner) && !early.has(event) && levelOf(owner) > reached;
  };
  const resume = (at: number): void => {
    if (ended || pausedAt === null) return;
    pausedAt = null;
    if (waitTimer !== null) env.clearTimeout(waitTimer);
    waitTimer = null;
    start = env.now() - at;
    step();
  };
  const step = (): void => {
    timer = null;
    if (ended || pausedAt !== null) return;
    const elapsed = env.now() - start;
    for (let event = trace.events[next]; event && event.t <= elapsed; event = trace.events[next]) {
      if (mustWait(event)) {
        const { t } = event;
        pausedAt = t;
        waitTimer = env.setTimeout(() => {
          freeRun = true;
          resume(t);
        }, MAX_START_WAIT_MS);
        return;
      }
      next++;
      if (held.size > 0) dropHeld(Math.max(skipBefore, event.t - HOLD_FOR_REQUEST_MS));
      if (!early.has(event)) play(event);
    }
    const upcoming = trace.events[next];
    if (upcoming) {
      timer = env.setTimeout(step, upcoming.t - elapsed);
    } else if (trace.close) {
      const { closeCode, reason, t } = trace.close;
      if (t <= elapsed) end({ closeCode, reason });
      else timer = env.setTimeout(step, t - elapsed);
    } else if (!done) {
      done = true;
      env.onEnd?.();
    }
  };
  /** Plays these events of the recording now, if their time has not come. */
  const playEarly = (events: TraceEvent[]): void => {
    for (const event of events) {
      if (early.has(event)) continue;
      early.add(event);
      play(event);
    }
  };
  answerNow = (slotId) => {
    if (ietf?.oneStream || ended) return;
    const slot = slotById.get(slotId);
    if (!slot || slot.givenBytes > 0) return;
    const coming = trace.events.slice(next).filter((event) => event.streamId === slotId && event.kind === 'bidi' && event.data);
    const at = coming[0]?.t ?? 0;
    playEarly(coming.filter((event, i) => i === 0 || (event.t - at <= ANSWER_MS && !event.fin)));
  };
  onAsk = (recorded) => {
    env.setTimeout(() => {
      if (ended) return;
      release(recorded);
      if (!withData.has(recorded)) return;
      reached = Math.max(reached, levelOf(recorded));
      if (levelOf(recorded) === 1) {
        // The app needs the catalog to go on, and the clock can wait for what the app does next.
        const first = trace.events.slice(next).find((event) => owners.get(event) === recorded);
        const streams = new Set(trace.events.slice(next).filter((event) => first && owners.get(event) === recorded && event.t - first.t <= LEAD_MS).map((event) => event.streamId));
        playEarly(trace.events.slice(next).filter((event) => event.kind === 'uni' && streams.has(event.streamId)));
      }
      if (pausedAt === null) return;
      const event = trace.events[next];
      if (!event || mustWait(event)) return;
      // The track can start later in the recording than the one the clock waits at: go to its start.
      const from = reached === 2 ? trace.events.slice(next).find((event) => owners.has(event) && !notAsked(event)) : undefined;
      if (from) {
        dropHeld(from.t - LEAD_MS);
        skipBefore = from.t - LEAD_MS;
      }
      resume(from?.t ?? pausedAt);
    }, ANSWER_MS);
  };
  // Not now: the app must first get the object.
  timer = env.setTimeout(step, 0);

  return {
    ready: Promise.resolve(),
    closed,
    draining: new Promise<void>(() => undefined),
    datagrams: {
      readable: datagram.stream,
      writable: new WritableStream(),
      maxDatagramSize: 1200,
      incomingMaxAge: null,
      outgoingMaxAge: null,
      incomingHighWaterMark: 1,
      outgoingHighWaterMark: 1,
    } as unknown as WebTransportDatagramDuplexStream,
    incomingUnidirectionalStreams: uni.stream,
    incomingBidirectionalStreams: bidi.stream,
    createBidirectionalStream: () => {
      if (byRequest) return lazyPair();
      // An old recording, with no requests in it: in the order of opening (ADR-33).
      const found = pick(null);
      if (found) found.slot.used = true;
      return pair(found?.slot.stream ?? makeBytes().stream);
    },
    createUnidirectionalStream: () => new WritableStream(),
    close(info) {
      end({ closeCode: info?.closeCode ?? 0, reason: info?.reason ?? '' });
    },
    progress: () => ({ elapsedMs: Math.min(pausedAt ?? env.now() - start, totalMs), totalMs, ended: done || ended, waiting: pausedAt !== null && !ended }),
  };
}
