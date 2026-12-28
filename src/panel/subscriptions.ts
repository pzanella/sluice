// The life of each subscription of a session (ADR-65), from the control messages on the rows and from the ends of request
// streams. All of it is page data, so it is capped. Each fact has a field of its own and the state comes from the fields:
// messages come in batches and stream ends at once, so an end can come before the request that it ends.
import type { MoqControl, StreamEnd, TrafficItem } from '../shared/protocol';

type Side = 'app' | 'server';
const other = (side: Side): Side => (side === 'app' ? 'server' : 'app');

export interface SubscriptionRow {
  /** Stays the same while the list loses its oldest rows. */
  n: number;
  /** PUBLISH: the side that has the track offered it, and the other one accepts. */
  kind: 'SUBSCRIBE' | 'PUBLISH';
  /** Who sent the SUBSCRIBE or PUBLISH. */
  by: Side;
  track: string;
  /** Parts of the IETF namespace joined by `/`, or the moq-lite broadcast. */
  namespace: string;
  askedAt: number;
  /** When it was accepted or refused, in the clock of the page. */
  answeredAt: number | null;
  /** Set when it was refused: the code and the reason. */
  refused: string | null;
  updates: number;
  /** `reset`: by the server. With no answer before it, this is a refusal: moq-lite has no error message. */
  ended: { at: number; text: string; reset?: true } | null;
}

export type SubscriptionState = 'waiting' | 'accepted' | 'refused' | 'done';

export const SUBSCRIPTION_LIMITS = { rows: 256, ends: 256 } as const;

export interface SubscriptionLog {
  /** True when each request has a stream of its own (moq-lite, and IETF from draft 17). False: an ID tells them apart. */
  perStream: boolean;
  rows: Map<string, SubscriptionRow>;
  /** Ends of streams with no request yet. */
  ends: Map<number, StreamEnd>;
  next: number;
}

export const newSubscriptionLog = (): SubscriptionLog => ({ perStream: false, rows: new Map(), ends: new Map(), next: 0 });

/** After a Clear: the open ones stay, as the page would not announce them again. */
export function clearEnded(log: SubscriptionLog): void {
  for (const [key, row] of log.rows) if (row.refused !== null || row.ended) log.rows.delete(key);
}

const refusedByReset = (row: SubscriptionRow): boolean => row.by === 'app' && row.answeredAt === null && row.ended?.reset === true;

export function subscriptionState(row: SubscriptionRow, sessionOpen: boolean): SubscriptionState {
  if (row.refused !== null || refusedByReset(row)) return 'refused';
  if (row.ended || !sessionOpen) return 'done';
  return row.answeredAt === null ? 'waiting' : 'accepted';
}

/** Time from the request to its answer, in ms. Null with no answer. */
export function answerMs(row: SubscriptionRow): number | null {
  const at = row.answeredAt ?? (refusedByReset(row) ? (row.ended?.at ?? null) : null);
  return at === null ? null : Math.max(0, Math.round(at - row.askedAt));
}

/** Why it was refused, or how it ended. */
export function subscriptionDetail(row: SubscriptionRow, sessionOpen: boolean): string {
  if (row.refused !== null) return row.refused;
  if (row.ended) return row.ended.text;
  return sessionOpen ? '' : 'the session closed';
}

const number = (value: MoqControl['fields'][string] | undefined): number | null => (typeof value === 'number' ? value : null);
const text = (value: MoqControl['fields'][string] | undefined): string => (typeof value === 'string' ? value : Array.isArray(value) ? value.join('/') : '');
const code = (value: number | null): string => (value === null ? '' : `code 0x${value.toString(16)}`);
const withReason = (fields: MoqControl['fields'], field: string): string =>
  [code(number(fields[field])), text(fields.reason_phrase)].filter(Boolean).join(': ');

const idKey = (by: Side, id: number): string => `${by} ${id}`;
const streamKey = (streamId: number): string => `stream ${streamId}`;

/** Ended rows go first, then the oldest one. */
function makeRoom(log: SubscriptionLog): void {
  if (log.rows.size < SUBSCRIPTION_LIMITS.rows) return;
  let first: string | undefined;
  for (const [key, row] of log.rows) {
    first ??= key;
    if (row.refused === null && !row.ended) continue;
    log.rows.delete(key);
    return;
  }
  if (first !== undefined) log.rows.delete(first);
}

function applyEnd(row: SubscriptionRow, end: StreamEnd): void {
  if (row.ended || row.refused !== null) return;
  const what = end.how === 'fin' ? 'ended' : end.by === 'app' ? 'cancelled' : 'reset';
  row.ended = {
    at: end.at,
    text: [`the ${end.by} ${what} the stream`, code(end.code)].filter(Boolean).join(', '),
    ...(end.by === 'server' && end.how === 'reset' ? { reset: true as const } : {}),
  };
}

/** One control message, in the order of its stream. */
function noteControl(log: SubscriptionLog, item: TrafficItem, message: MoqControl): void {
  const { fields, name } = message;
  const { at, streamId } = item;
  if (name === undefined || streamId === null) return;
  const from: Side = item.outgoing ? 'app' : 'server';
  const id = number(fields.request_id) ?? number(fields.subscribe_id);

  if (name === 'SUBSCRIBE' || name === 'PUBLISH') {
    if (!log.perStream && id === null) return;
    const key = log.perStream ? streamKey(streamId) : idKey(from, id as number);
    log.rows.delete(key);
    makeRoom(log);
    const row: SubscriptionRow = {
      n: log.next++,
      kind: name,
      by: from,
      track: text(fields.track_name ?? fields.track),
      namespace: text(fields.track_namespace ?? fields.broadcast),
      askedAt: at,
      answeredAt: null,
      refused: null,
      updates: 0,
      ended: null,
    };
    log.rows.set(key, row);
    const end = log.perStream ? log.ends.get(streamId) : undefined;
    if (end) {
      log.ends.delete(streamId);
      applyEnd(row, end);
    }
    return;
  }

  /** `by`: who sent the request that this message is about. For a PUBLISH the two sides change places. */
  const find = (by: Side, about: number | null): SubscriptionRow | undefined => {
    if (log.perStream) return log.rows.get(streamKey(streamId));
    if (about === null) return undefined;
    const row = log.rows.get(idKey(by, about));
    if (row?.kind === 'SUBSCRIBE') return row;
    const offered = log.rows.get(idKey(other(by), about));
    return offered?.kind === 'PUBLISH' ? offered : undefined;
  };
  /** The row of a request that this side can answer. */
  const asked = (): SubscriptionRow | undefined => {
    const row = log.perStream ? log.rows.get(streamKey(streamId)) : id === null ? undefined : log.rows.get(idKey(other(from), id));
    return row && row.by !== from && row.answeredAt === null ? row : undefined;
  };

  switch (name) {
    case 'SUBSCRIBE_OK':
    case 'SUBSCRIBE_START':
    case 'PUBLISH_OK':
    case 'REQUEST_OK': {
      const row = asked();
      if (row) row.answeredAt = at;
      return;
    }
    case 'SUBSCRIBE_ERROR':
    case 'PUBLISH_ERROR':
    case 'REQUEST_ERROR': {
      // After the first answer it is about an update, and PUBLISH_DONE says if the subscription ends.
      const row = asked();
      if (!row) return;
      row.answeredAt = at;
      row.refused = withReason(fields, 'error_code') || 'no reason given';
      row.ended = null;
      return;
    }
    case 'SUBSCRIBE_UPDATE':
    case 'REQUEST_UPDATE': {
      // From draft 14 an update has an ID of its own, and names the subscription in another field.
      const row = find(from, number(fields.subscription_request_id) ?? number(fields.existing_request_id) ?? id);
      if (row) row.updates++;
      return;
    }
    case 'UNSUBSCRIBE': {
      const row = find(from, id);
      if (row && !row.ended) row.ended = { at, text: `the ${from} unsubscribed` };
      return;
    }
    case 'SUBSCRIBE_DONE':
    case 'PUBLISH_DONE': {
      const row = find(other(from), id);
      const why = withReason(fields, 'status_code');
      if (row) row.ended = { at, text: `the ${from} ended it${why ? `, ${why}` : ''}` };
      return;
    }
    case 'SUBSCRIBE_END': {
      const row = find(other(from), null);
      if (row) row.ended = { at, text: 'the track ended' };
      return;
    }
  }
}

export function noteControls(log: SubscriptionLog, item: TrafficItem): void {
  for (const message of item.control ?? []) noteControl(log, item, message);
}

/** The end of one side of a request stream. */
export function noteStreamEnd(log: SubscriptionLog, end: StreamEnd, lite: boolean): void {
  if (!log.perStream) return;
  // IETF: an app that sends no more updates can end its side, and the subscription goes on.
  if (!lite && end.by === 'app' && end.how === 'fin') return;
  const row = log.rows.get(streamKey(end.streamId));
  if (row) return applyEnd(row, end);
  if (log.ends.has(end.streamId)) return;
  if (log.ends.size >= SUBSCRIPTION_LIMITS.ends) {
    for (const oldest of log.ends.keys()) {
      log.ends.delete(oldest);
      break;
    }
  }
  log.ends.set(end.streamId, end);
}

/** A reset by a rule of Sluice. */
export function noteReset(log: SubscriptionLog, streamId: number, at: number): void {
  const row = log.perStream ? log.rows.get(streamKey(streamId)) : undefined;
  if (row && !row.ended && row.refused === null) row.ended = { at, text: 'Sluice reset the stream' };
}
