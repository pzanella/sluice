// Track names for IETF MoQT, drafts 7 to 23 (ADR-45). Objects carry only a track alias. SUBSCRIBE gives the name, and the alias
// comes in SUBSCRIBE (drafts 7 to 11), in SUBSCRIBE_OK with the request ID (12 to 16), or in SUBSCRIBE_OK on the same request
// stream (17 and later). Layouts checked with the MIT test vectors in the fixtures (see THIRD_PARTY_NOTICES.md).
import { parseCatalog, type Rendition } from '../../shared/catalog';
import { analyzeFrame, type FrameFacts } from './media';
import type { FetchRequest } from './fetch';
import { readVi64, type MoqtObjectInfo } from './objects';
import { readVarint } from './version';

const SUBSCRIBE = 0x03;
const SUBSCRIBE_OK = 0x04;
/** A catalog larger than this is not read. */
const MAX_CATALOG_BYTES = 256 * 1024;
const FETCH = 0x16;
const STANDALONE_FETCH = 0x1;
/** Drafts 18 to 23. Before, the type was 0x11 and the layout was another one. */
const SUBSCRIBE_NAMESPACE = 0x50;
/** PUBLISH, from draft 12. */
const PUBLISH = 0x1d;
/**
 * Drafts 18 to 23: the other control messages, by type, from the tables of the draft texts. A name that holds only for some
 * drafts says which. Layouts checked with the MIT test vectors in the fixtures.
 */
const LATE_NAMES: Record<number, string | ((draft: number) => string | undefined)> = {
  0x02: 'REQUEST_UPDATE',
  0x05: 'REQUEST_ERROR',
  0x06: 'PUBLISH_NAMESPACE',
  0x07: 'REQUEST_OK',
  0x08: 'NAMESPACE',
  0x0b: 'PUBLISH_DONE',
  0x0d: 'TRACK_STATUS',
  0x0e: 'NAMESPACE_DONE',
  0x0f: (draft) => (draft === 18 ? 'PUBLISH_BLOCKED' : 'PUBLISH_SKIPPED'),
  0x10: 'GOAWAY',
  0x18: (draft) => (draft <= 22 ? 'FETCH_OK' : undefined),
  [PUBLISH]: 'PUBLISH',
  0x1e: (draft) => (draft === 18 ? 'PUBLISH_OK' : undefined),
  0x22: (draft) => (draft >= 20 ? 'PUBLISH_STATE_NOTIFY' : undefined),
  [SUBSCRIBE_NAMESPACE]: 'SUBSCRIBE_NAMESPACE',
  0x51: 'SUBSCRIBE_TRACKS',
};
/**
 * Drafts 7 to 17: the name of each control message by type, and the fields before its parameters, as a layout. In a layout,
 * `i` is a number, `b` one byte, `t` a text, `n` a namespace (a tuple), `v` a list of versions and `h` one version, both as hex
 * text. `c` is one byte that, when it is 0, leaves out the next two fields: a location that is there only when content exists.
 * SUBSCRIBE and FETCH have their own readers. From the tables of the draft texts, checked with the MIT test vectors.
 */
function earlyLayout(draft: number, type: number): readonly [string, string] | undefined {
  const d = draft;
  const id = d <= 10 ? 'subscribe_id' : 'request_id';
  const error = `i:${id} i:error_code t:reason_phrase`;
  switch (type) {
    case 0x02:
      if (d === 7) return ['SUBSCRIBE_UPDATE', 'i:subscribe_id i:start_group i:start_object i:end_group i:end_object b:subscriber_priority'];
      if (d <= 10) return ['SUBSCRIBE_UPDATE', 'i:subscribe_id i:start_group i:start_object i:end_group b:subscriber_priority'];
      if (d <= 13) return ['SUBSCRIBE_UPDATE', 'i:request_id i:start_group i:start_object i:end_group b:subscriber_priority b:forward'];
      if (d === 14) return ['SUBSCRIBE_UPDATE', 'i:request_id i:subscription_request_id i:start_group i:start_object i:end_group b:subscriber_priority b:forward'];
      if (d === 15) return ['SUBSCRIBE_UPDATE', 'i:request_id i:subscription_request_id'];
      return ['REQUEST_UPDATE', d === 16 ? 'i:request_id i:existing_request_id' : 'i:request_id i:required_request_id_delta'];
    case SUBSCRIBE_OK:
      if (d <= 10) return ['SUBSCRIBE_OK', 'i:subscribe_id i:expires b:group_order c:content_exists i:largest_group_id i:largest_object_id'];
      if (d === 11) return ['SUBSCRIBE_OK', 'i:request_id i:expires b:group_order c:content_exists i:largest_group i:largest_object'];
      if (d <= 14) return ['SUBSCRIBE_OK', 'i:request_id i:track_alias i:expires b:group_order c:content_exists i:largest_group i:largest_object'];
      return ['SUBSCRIBE_OK', d <= 16 ? 'i:request_id i:track_alias' : 'i:track_alias'];
    case 0x05:
      if (d <= 11) return ['SUBSCRIBE_ERROR', `${error} i:track_alias`];
      if (d <= 14) return ['SUBSCRIBE_ERROR', error];
      if (d === 15) return ['REQUEST_ERROR', error];
      return ['REQUEST_ERROR', d === 16 ? 'i:request_id i:error_code i:retry_interval t:reason_phrase' : 'i:error_code i:retry_interval t:reason_phrase'];
    case 0x06:
      if (d <= 10) return ['ANNOUNCE', 'n:track_namespace'];
      if (d <= 13) return ['ANNOUNCE', 'i:request_id n:track_namespace'];
      return ['PUBLISH_NAMESPACE', d <= 16 ? 'i:request_id n:track_namespace' : 'i:request_id i:required_request_id_delta n:track_namespace'];
    case 0x07:
      if (d <= 10) return ['ANNOUNCE_OK', 'n:track_namespace'];
      if (d <= 13) return ['ANNOUNCE_OK', 'i:request_id'];
      if (d === 14) return ['PUBLISH_NAMESPACE_OK', 'i:request_id'];
      return ['REQUEST_OK', d <= 16 ? 'i:request_id' : ''];
    case 0x08:
      if (d <= 10) return ['ANNOUNCE_ERROR', 'n:track_namespace i:error_code t:reason_phrase'];
      if (d <= 13) return ['ANNOUNCE_ERROR', error];
      if (d === 14) return ['PUBLISH_NAMESPACE_ERROR', error];
      return d >= 16 ? ['NAMESPACE', 'n:namespace_suffix'] : undefined;
    case 0x09:
      if (d <= 13) return ['UNANNOUNCE', 'n:track_namespace'];
      if (d <= 15) return ['PUBLISH_NAMESPACE_DONE', 'n:track_namespace'];
      return d === 16 ? ['PUBLISH_NAMESPACE_DONE', 'i:request_id'] : undefined;
    case 0x0a:
      return d <= 16 ? ['UNSUBSCRIBE', `i:${id}`] : undefined;
    case 0x0b: {
      const name = d <= 13 ? 'SUBSCRIBE_DONE' : 'PUBLISH_DONE';
      if (d === 7) return [name, 'i:subscribe_id i:status_code t:reason_phrase c:content_exists i:final_group i:final_object'];
      return [name, d <= 16 ? `i:${id} i:status_code i:stream_count t:reason_phrase` : 'i:status_code i:stream_count t:reason_phrase'];
    }
    case 0x0c:
      if (d <= 15) return [d <= 13 ? 'ANNOUNCE_CANCEL' : 'PUBLISH_NAMESPACE_CANCEL', 'n:track_namespace i:error_code t:reason_phrase'];
      return d === 16 ? ['PUBLISH_NAMESPACE_CANCEL', error] : undefined;
    case 0x0d:
      if (d <= 10) return ['TRACK_STATUS_REQUEST', 'n:track_namespace t:track_name'];
      if (d <= 12) return ['TRACK_STATUS_REQUEST', 'i:request_id n:track_namespace t:track_name'];
      if (d <= 14) return ['TRACK_STATUS', 'i:request_id n:track_namespace t:track_name b:subscriber_priority b:group_order b:forward i:filter_type'];
      return ['TRACK_STATUS', d <= 16 ? 'i:request_id n:track_namespace t:track_name' : 'i:request_id i:required_request_id_delta n:track_namespace t:track_name'];
    case 0x0e:
      if (d <= 10) return ['TRACK_STATUS', 'n:track_namespace t:track_name i:status_code i:last_group_id i:last_object_id'];
      if (d <= 12) return ['TRACK_STATUS', 'i:request_id i:status_code i:largest_group i:largest_object'];
      if (d <= 14) return ['TRACK_STATUS_OK', 'i:request_id i:track_alias i:expires b:group_order c:content_exists i:largest_group i:largest_object'];
      return d >= 16 ? ['NAMESPACE_DONE', 'n:namespace_suffix'] : undefined;
    case 0x0f:
      if (d === 13 || d === 14) return ['TRACK_STATUS_ERROR', error];
      return d === 17 ? ['PUBLISH_BLOCKED', 'n:namespace_suffix t:track_name'] : undefined;
    case 0x10:
      return ['GOAWAY', d <= 16 ? 't:new_session_uri' : 't:new_session_uri i:timeout'];
    case 0x11: {
      const name = d <= 12 ? 'SUBSCRIBE_ANNOUNCES' : 'SUBSCRIBE_NAMESPACE';
      if (d <= 10) return [name, 'n:track_namespace_prefix'];
      if (d <= 15) return [name, 'i:request_id n:track_namespace_prefix'];
      return [name, d === 16 ? 'i:request_id n:track_namespace_prefix i:subscribe_options' : 'i:request_id i:required_request_id_delta n:track_namespace_prefix i:subscribe_options'];
    }
    case 0x12:
      if (d >= 15) return undefined;
      return [d <= 12 ? 'SUBSCRIBE_ANNOUNCES_OK' : 'SUBSCRIBE_NAMESPACE_OK', d <= 10 ? 'n:track_namespace_prefix' : 'i:request_id'];
    case 0x13:
      if (d >= 15) return undefined;
      return [d <= 12 ? 'SUBSCRIBE_ANNOUNCES_ERROR' : 'SUBSCRIBE_NAMESPACE_ERROR', d <= 10 ? 'n:track_namespace_prefix i:error_code t:reason_phrase' : error];
    case 0x14:
      if (d >= 16) return undefined;
      return [d <= 12 ? 'UNSUBSCRIBE_ANNOUNCES' : 'UNSUBSCRIBE_NAMESPACE', d <= 14 ? 'n:track_namespace_prefix' : 'i:request_id'];
    case 0x15:
      if (d >= 17) return undefined;
      return d <= 10 ? ['MAX_SUBSCRIBE_ID', 'i:max_subscribe_id'] : ['MAX_REQUEST_ID', 'i:max_request_id'];
    case 0x17:
      return d <= 16 ? ['FETCH_CANCEL', `i:${id}`] : undefined;
    case 0x18:
      if (d <= 10) return ['FETCH_OK', 'i:subscribe_id b:group_order b:end_of_track i:largest_group_id i:largest_object_id'];
      if (d <= 14) return ['FETCH_OK', 'i:request_id b:group_order b:end_of_track i:end_group i:end_object'];
      return ['FETCH_OK', d <= 16 ? 'i:request_id b:end_of_track i:end_group i:end_object' : 'b:end_of_track i:end_group i:end_object'];
    case 0x19:
      return d <= 14 ? ['FETCH_ERROR', error] : undefined;
    case 0x1a:
      if (d === 7 || d === 17) return undefined;
      return d <= 10 ? ['SUBSCRIBES_BLOCKED', 'i:maximum_subscribe_id'] : ['REQUESTS_BLOCKED', 'i:maximum_request_id'];
    case PUBLISH:
      if (d <= 11) return undefined;
      if (d <= 14) return ['PUBLISH', 'i:request_id n:track_namespace t:track_name i:track_alias b:group_order c:content_exists i:largest_group i:largest_object b:forward'];
      return ['PUBLISH', d <= 16 ? 'i:request_id n:track_namespace t:track_name i:track_alias' : 'i:request_id i:required_request_id_delta n:track_namespace t:track_name i:track_alias'];
    case 0x1e:
      if (d <= 11) return undefined;
      if (d <= 14) return ['PUBLISH_OK', 'i:request_id b:forward b:subscriber_priority b:group_order i:filter_type'];
      return ['PUBLISH_OK', d <= 16 ? 'i:request_id' : ''];
    case 0x1f:
      return d >= 12 && d <= 14 ? ['PUBLISH_ERROR', error] : undefined;
    case 0x20:
    case 0x21:
    case 0x40:
    case 0x41: {
      // Drafts 7 to 10 use 0x40 and 0x41, 11 to 16 use 0x20 and 0x21. From draft 15 the version comes from the protocol name.
      if (type >= 0x40 !== d <= 10 || d >= 17) return undefined;
      const client = type === 0x20 || type === 0x40;
      return client ? ['CLIENT_SETUP', d <= 14 ? 'v:supported_versions' : ''] : ['SERVER_SETUP', d <= 14 ? 'h:selected_version' : ''];
    }
    case 0x2f00:
      return d === 17 ? ['SETUP', ''] : undefined;
  }
  return undefined;
}
/** Drafts 18 to 23: the parameters that can come before GROUP_ORDER, and how each value is written. */
type ParameterShape = 'varint' | 'bytes' | 'location' | 'byte' | 'filter';
const PARAMETER_SHAPES: Record<number, ParameterShape> = {
  0x02: 'varint',
  0x03: 'bytes',
  0x04: 'varint',
  0x06: 'varint',
  0x08: 'varint',
  0x09: 'location',
  0x0a: 'varint',
  0x10: 'byte', // FORWARD, up to draft 22.
  0x11: 'byte', // PAUSED, draft 23.
  0x20: 'byte',
  0x21: 'bytes', // SUBSCRIPTION_FILTER, then LOCATION_FILTER: length-prefixed up to draft 21, a filter type from draft 22.
};
/** Draft 22, LOCATION_FILTER: how many numbers follow each filter type. */
const FILTER_FIELDS = [0, 1, 2, 3, 4, 0];
const GROUP_ORDER = 0x22;
const DESCENDING = 0x2;
/** More than any control message that Sluice reads needs. A stream with more stops being read. */
const MAX_STREAM_BYTES = 64 * 1024;
const MAX_TEXT = 4096;
const MAX_TUPLE = 32;
const MAX_NAMES = 4096;

type ReadInt = (data: Uint8Array, at: number) => { value: number; next: number } | null;

export interface IetfTracker {
  /** What the app wrote on a stream it opened. */
  sent(streamId: number, data: Uint8Array): void;
  /** What came back on that stream. */
  received(streamId: number, data: Uint8Array): void;
  /** The name of a track by its alias, once SUBSCRIBE (and its answer) went by. */
  nameOf(alias: number): string | undefined;
  /** What a FETCH of the app asked for, by its request ID: the objects of a fetch stream carry only this ID. */
  fetchOf(requestId: number): FetchRequest | undefined;
  /**
   * A whole object that the app got. A JSON object of a track whose name has `catalog` in it is the catalog of its namespace. For
   * another track: what the frame says (key frame), with its rendition from the catalog, so audio has no key frames.
   */
  object(info: MoqtObjectInfo, payload: Uint8Array): FrameFacts;
  /** Is this the start of a key frame? `payload` can be only the first bytes of the frame, and `size` is the size of all of it. */
  startsWithKey(track: string | undefined, payload: Uint8Array, size: number): boolean;
  /** Called each time a track alias gets its name: objects can come before the answer that names their alias. */
  onName(listener: (alias: number, name: string) => void): void;
}

const decoder = new TextDecoder();

/** One whole control message, for a tool that lists them (the `.moqtrace` export). `fields` has what Sluice reads of it. */
export interface ControlMessage {
  local: boolean;
  streamId: number;
  type: number;
  /** The whole message: type, length and body. */
  raw: Uint8Array;
  fields: Record<string, number | string | string[]>;
}

/** The name of a control message that Sluice reads the fields of, or undefined. */
export function controlName(draft: number, type: number): string | undefined {
  if (type === SUBSCRIBE) return 'SUBSCRIBE';
  if (type === SUBSCRIBE_OK) return 'SUBSCRIBE_OK';
  if (type === FETCH) return 'FETCH';
  if (draft < 18) return earlyLayout(draft, type)?.[0];
  const name = LATE_NAMES[type];
  return typeof name === 'function' ? name(draft) : name;
}

/** `onCatalog` gets each new catalog, with its namespace joined by `/`. */
export function createIetfTracker(draft: number, onMessage?: (message: ControlMessage) => void, onCatalog?: (namespace: string, json: string) => void): IetfTracker {
  const readInt: ReadInt = draft >= 17 ? readVi64 : readVarint;
  const readLength: ReadInt =
    draft >= 11 && draft <= 22
      ? (data, at) => (at + 2 <= data.length ? { value: ((data[at] as number) << 8) | (data[at + 1] as number), next: at + 2 } : null)
      : readInt;
  const names = new Map<number, string>();
  const byRequest = new Map<number, string>();
  const byStream = new Map<number, string>();
  /** Track names of SUBSCRIBE by request ID, for a FETCH that joins a subscription. */
  const subscribed = new Map<number, string>();
  const fetches = new Map<number, FetchRequest>();
  /** The namespace of each track name that the app asked for. */
  const namespaces = new Map<string, string>();
  const lastCatalog = new Map<string, string>();
  /** The renditions of the last catalog, by track name. */
  const renditions = new Map<string, Rendition>();
  const buffers = new Map<string, Uint8Array>();
  const stopped = new Set<string>();

  let nameListener: ((alias: number, name: string) => void) | null = null;
  const remember = (map: Map<number, string>, key: number, name: string): void => {
    if (map.size >= MAX_NAMES && !map.has(key)) return;
    const changed = map === names && map.get(key) !== name;
    map.set(key, name);
    if (changed) nameListener?.(key, name);
  };

  const readText = (data: Uint8Array, at: number): { value: string; next: number } | null => {
    const length = readInt(data, at);
    if (!length || length.value > MAX_TEXT || length.next + length.value > data.length) return null;
    return { value: decoder.decode(data.subarray(length.next, length.next + length.value)), next: length.next + length.value };
  };

  /** A namespace, or the first part of one: a count, then that many texts. */
  const readTuple = (body: Uint8Array, start: number): { value: string[]; next: number } | null => {
    const count = readInt(body, start);
    if (!count || count.value > MAX_TUPLE) return null;
    let at = count.next;
    const value: string[] = [];
    for (let i = 0; i < count.value; i++) {
      const part = readText(body, at);
      if (!part) return null;
      value.push(part.value);
      at = part.next;
    }
    return { value, next: at };
  };

  /** The fields of a layout of `earlyLayout`. Each field is kept once it is read, so a message cut short keeps what it has. */
  const readLayout = (body: Uint8Array, layout: string): ControlMessage['fields'] => {
    const fields: ControlMessage['fields'] = {};
    let at = 0;
    let skip = 0;
    for (const field of layout ? layout.split(' ') : []) {
      if (skip > 0) {
        skip--;
        continue;
      }
      const kind = field[0];
      const key = field.slice(2);
      if (kind === 'b' || kind === 'c') {
        if (at >= body.length) break;
        const value = body[at] as number;
        fields[key] = value;
        at++;
        if (kind === 'c' && value === 0) skip = 2;
      } else if (kind === 't') {
        const value = readText(body, at);
        if (!value) break;
        fields[key] = value.value;
        at = value.next;
      } else if (kind === 'n') {
        const value = readTuple(body, at);
        if (!value) break;
        fields[key] = value.value;
        at = value.next;
      } else if (kind === 'v') {
        const count = readInt(body, at);
        if (!count || count.value > MAX_TUPLE) break;
        const versions: string[] = [];
        let next: number | null = count.next;
        for (let i = 0; i < count.value && next !== null; i++) {
          const value = readInt(body, next);
          if (value) versions.push(`0x${value.value.toString(16)}`);
          next = value ? value.next : null;
        }
        if (next === null) break;
        fields[key] = versions;
        at = next;
      } else {
        const value = readInt(body, at);
        if (!value) break;
        fields[key] = kind === 'h' ? `0x${value.value.toString(16)}` : value.value;
        at = value.next;
      }
    }
    return fields;
  };

  /** SUBSCRIBE: the IDs that come first in this draft, the namespace (a tuple), then the name. One that the server sends names nothing. */
  const subscribe = (streamId: number, body: Uint8Array, local = true): ControlMessage['fields'] => {
    const fields: ControlMessage['fields'] = {};
    const first = readInt(body, 0);
    if (!first) return fields;
    fields.request_id = first.value;
    let at = first.next;
    let alias: number | null = null;
    if (draft <= 11) {
      const value = readInt(body, at);
      if (!value) return fields;
      alias = value.value;
      fields.track_alias = alias;
      at = value.next;
    } else if (draft === 17) {
      // Required Request ID Delta.
      const value = readInt(body, at);
      if (!value) return fields;
      at = value.next;
    }
    const tuple = readTuple(body, at);
    if (!tuple) return fields;
    const namespace = tuple.value;
    fields.track_namespace = namespace;
    const name = readText(body, tuple.next);
    if (!name) return fields;
    fields.track_name = name.value;
    if (!local) return fields;
    if (namespaces.size < MAX_NAMES || namespaces.has(name.value)) namespaces.set(name.value, namespace.join('/'));
    remember(subscribed, first.value, name.value);
    if (alias !== null) remember(names, alias, name.value);
    else if (draft >= 17) remember(byStream, streamId, name.value);
    else remember(byRequest, first.value, name.value);
    return fields;
  };

  /** Namespace (a tuple), then the name. */
  const readTrack = (body: Uint8Array, start: number): { namespace: string[]; name: string; next: number } | null => {
    const namespace = readTuple(body, start);
    const name = namespace && readText(body, namespace.next);
    return name ? { namespace: namespace.value, name: name.value, next: name.next } : null;
  };

  /** Draft 18: the GROUP_ORDER parameter, read past the parameters before it. Null when it is not there or cannot be reached. */
  const groupOrder = (body: Uint8Array, start: number): number | null => {
    const count = readInt(body, start);
    if (!count) return null;
    let at = count.next;
    let type = 0;
    for (let i = 0; i < count.value; i++) {
      const delta = readInt(body, at);
      if (!delta) return null;
      type += delta.value;
      at = delta.next;
      if (type === GROUP_ORDER) return body[at] ?? null;
      const shape = type === 0x21 && draft >= 22 ? 'filter' : PARAMETER_SHAPES[type];
      if (shape === 'byte') at++;
      else if (shape === 'filter') {
        const kind = readInt(body, at);
        const fields = kind ? FILTER_FIELDS[kind.value] : undefined;
        if (!kind || fields === undefined) return null;
        at = kind.next;
        for (let i = 0; i < fields && at <= body.length; i++) at = readInt(body, at)?.next ?? body.length + 1;
      }
      else if (shape === 'varint') at = readInt(body, at)?.next ?? body.length + 1;
      else if (shape === 'location') {
        const groupField = readInt(body, at);
        at = (groupField && readInt(body, groupField.next)?.next) ?? body.length + 1;
      } else if (shape === 'bytes') {
        const length = readInt(body, at);
        at = length ? length.next + length.value : body.length + 1;
      } else return null;
      if (at > body.length || type > GROUP_ORDER) return null;
    }
    return null;
  };

  /**
   * FETCH: its request ID, and the track it asks for, by name or by the subscription it joins. From draft 20 a FETCH has only the
   * track and parameters: the range is a parameter, and joining a subscription is a fill fetch of the SUBSCRIBE itself.
   */
  const fetch = (body: Uint8Array, local: boolean): ControlMessage['fields'] => {
    const fields: ControlMessage['fields'] = {};
    // A FETCH that the server sends asks the app for objects: it says nothing about the fetch streams that the app gets.
    const keep = (): boolean => local;
    const request = readInt(body, 0);
    if (!request) return fields;
    fields.request_id = request.value;
    let at = request.next;
    if (draft >= 20) {
      const track = readTrack(body, at);
      if (!track) return fields;
      fields.track_namespace = track.namespace;
      fields.track_name = track.name;
      if (keep() && (namespaces.size < MAX_NAMES || namespaces.has(track.name))) namespaces.set(track.name, track.namespace.join('/'));
      const found: FetchRequest = { track: track.name };
      if (groupOrder(body, track.next) === DESCENDING) found.descending = true;
      if (keep() && (fetches.size < MAX_NAMES || fetches.has(request.value))) fetches.set(request.value, found);
      return fields;
    }
    if (draft <= 14) at += 2; // Subscriber Priority and Group Order, one byte each.
    else if (draft === 17) at = readInt(body, at)?.next ?? body.length + 1; // Required Request ID Delta.
    const type = readInt(body, at);
    if (!type) return fields;
    fields.fetch_type = type.value;
    at = type.next;
    const found: FetchRequest = {};
    if (type.value === STANDALONE_FETCH) {
      const track = readTrack(body, at);
      if (!track) return fields;
      fields.track_namespace = track.namespace;
      fields.track_name = track.name;
      found.track = track.name;
      if (keep() && (namespaces.size < MAX_NAMES || namespaces.has(track.name))) namespaces.set(track.name, track.namespace.join('/'));
      at = track.next;
      // Start and End Location: two numbers each. Draft 11 has the same four numbers with other names.
      for (let i = 0; i < 4 && at <= body.length; i++) at = readInt(body, at)?.next ?? body.length + 1;
    } else {
      const joining = readInt(body, at);
      if (!joining) return fields;
      fields.joining_request_id = joining.value;
      const name = subscribed.get(joining.value);
      if (name !== undefined) found.track = name;
      at = readInt(body, joining.next)?.next ?? body.length + 1;
    }
    if (draft >= 18 && at <= body.length && groupOrder(body, at) === DESCENDING) found.descending = true;
    if (keep() && (fetches.size < MAX_NAMES || fetches.has(request.value))) fetches.set(request.value, found);
    return fields;
  };

  /**
   * The other messages of drafts 18 to 23: the fields that come before their parameters. Each field is kept once it is read,
   * so a message cut short keeps what it has.
   */
  const late = (type: number, body: Uint8Array): ControlMessage['fields'] => {
    const fields: ControlMessage['fields'] = {};
    let at = 0;
    const int = (key: string): boolean => {
      const value = readInt(body, at);
      if (!value) return false;
      fields[key] = value.value;
      at = value.next;
      return true;
    };
    const text = (key: string): boolean => {
      const value = readText(body, at);
      if (!value) return false;
      fields[key] = value.value;
      at = value.next;
      return true;
    };
    const tuple = (key: string): boolean => {
      const value = readTuple(body, at);
      if (!value) return false;
      fields[key] = value.value;
      at = value.next;
      return true;
    };
    switch (type) {
      case 0x02:
        int('request_id');
        break;
      case 0x05:
        if (int('error_code') && int('retry_interval')) text('reason_phrase');
        break;
      case 0x06:
        if (int('request_id')) tuple(draft >= 22 ? 'track_namespace_prefix' : 'track_namespace');
        break;
      case 0x08:
      case 0x0e:
        tuple('namespace_suffix');
        break;
      case 0x0b:
        if (int('status_code') && int('stream_count')) text('reason_phrase');
        break;
      case 0x0d:
        return subscribe(0, body, false);
      case 0x0f:
        if (tuple('namespace_suffix')) text('track_name');
        break;
      case 0x10:
        // Draft 18 can end it with a Request ID.
        if (text('new_session_uri') && int('timeout') && draft === 18 && at < body.length) int('request_id');
        break;
      case 0x18: {
        if (draft > 22 || body.length === 0) break;
        fields.end_of_track = body[0] as number;
        at = 1;
        if (int('end_group')) int('end_object');
        break;
      }
      case PUBLISH:
        if (int('request_id') && tuple('track_namespace') && text('track_name')) int('track_alias');
        break;
      case SUBSCRIBE_NAMESPACE:
      case 0x51:
        if (int('request_id')) tuple('track_namespace_prefix');
        break;
    }
    return fields;
  };

  /** SUBSCRIBE_OK. One that the server sends names the alias of the SUBSCRIBE it answers, from draft 12. */
  const subscribeOk = (streamId: number, body: Uint8Array, local: boolean): ControlMessage['fields'] => {
    const fields = readLayout(body, draft >= 18 ? 'i:track_alias' : (earlyLayout(draft, SUBSCRIBE_OK)?.[1] ?? ''));
    const alias = fields.track_alias;
    if (local || draft <= 11 || typeof alias !== 'number') return fields;
    const request = fields.request_id;
    const name = draft >= 17 ? byStream.get(streamId) : typeof request === 'number' ? byRequest.get(request) : undefined;
    if (name !== undefined) remember(names, alias, name);
    return fields;
  };

  /** A PUBLISH that the server sends names its track alias. */
  const published = (fields: ControlMessage['fields']): void => {
    const name = fields.track_name;
    const alias = fields.track_alias;
    const namespace = fields.track_namespace;
    if (typeof name !== 'string' || typeof alias !== 'number' || !Array.isArray(namespace)) return;
    if (namespaces.size < MAX_NAMES || namespaces.has(name)) namespaces.set(name, namespace.join('/'));
    remember(names, alias, name);
  };

  const feed = (key: string, streamId: number, data: Uint8Array, local: boolean): void => {
    if (stopped.has(key)) return;
    const before = buffers.get(key) ?? new Uint8Array(0);
    let all = new Uint8Array(before.length + data.length);
    all.set(before);
    all.set(data, before.length);
    for (;;) {
      const type = readInt(all, 0);
      const length = type && readLength(all, type.next);
      if (!type || !length) break;
      const end = length.next + length.value;
      if (length.value > MAX_STREAM_BYTES) {
        stopped.add(key);
        buffers.delete(key);
        return;
      }
      if (end > all.length) break;
      const body = all.subarray(length.next, end);
      let fields: ControlMessage['fields'] = {};
      if (type.value === SUBSCRIBE) fields = subscribe(streamId, body, local);
      else if (type.value === FETCH) fields = fetch(body, local);
      else if (type.value === SUBSCRIBE_OK) fields = subscribeOk(streamId, body, local);
      else if (draft >= 18) fields = late(type.value, body);
      else {
        const layout = earlyLayout(draft, type.value);
        if (layout) fields = readLayout(body, layout[1]);
      }
      if (type.value === PUBLISH && !local) published(fields);
      onMessage?.({ local, streamId, type: type.value, raw: all.slice(0, end), fields });
      all = all.slice(end);
    }
    if (all.length > MAX_STREAM_BYTES) {
      // Not control messages, such as objects: stop reading this stream.
      stopped.add(key);
      buffers.delete(key);
      return;
    }
    buffers.set(key, all);
  };

  return {
    sent: (streamId, data) => feed(`out ${streamId}`, streamId, data, true),
    received: (streamId, data) => feed(`in ${streamId}`, streamId, data, false),
    nameOf: (alias) => names.get(alias),
    // From draft 20 a fetch stream can answer a SUBSCRIBE (a fill fetch), with the request ID of that SUBSCRIBE.
    fetchOf: (requestId) => fetches.get(requestId) ?? (draft >= 20 && subscribed.has(requestId) ? { track: subscribed.get(requestId) as string } : undefined),
    object(info, payload) {
      const track = info.track;
      if (track === undefined || !track.includes('catalog')) return analyzeFrame(payload, track === undefined ? undefined : renditions.get(track));
      if (payload[0] !== 0x7b || payload.length > MAX_CATALOG_BYTES) return {};
      const namespace = namespaces.get(track) ?? '';
      const json = decoder.decode(payload);
      if (lastCatalog.get(namespace) === json) return {};
      const list = parseCatalog(json);
      if (!list || (lastCatalog.size >= MAX_NAMES && !lastCatalog.has(namespace))) return {};
      lastCatalog.set(namespace, json);
      for (const rendition of list) if (renditions.size < MAX_NAMES || renditions.has(rendition.name)) renditions.set(rendition.name, rendition);
      onCatalog?.(namespace, json);
      return {};
    },
    startsWithKey: (track, payload, size) => analyzeFrame(payload, track === undefined ? undefined : renditions.get(track), size).key === true,
    onName: (listener) => {
      nameListener = listener;
    },
  };
}
