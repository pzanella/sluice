import { describe, expect, it } from 'vitest';
import type { MoqControl, PanelMessage, RuntimeReport, StreamEnd, TrafficItem } from '../../shared/protocol';
import { htmlReport } from '../html-report';
import { DEFAULT_THRESHOLDS } from '../monitor';
import { PanelStore, sessionKey } from '../store';
import { answerMs, SUBSCRIPTION_LIMITS, subscriptionDetail, subscriptionState } from '../subscriptions';

type Fields = MoqControl['fields'];

function setup(version: { draft: number | null; lite?: number }) {
  const store = new PanelStore();
  const send = (message: RuntimeReport): void => store.handle({ v: 1, type: 'frame-message', id: 1, payload: { frameId: 0, documentId: 'd', frameUrl: 'https://a.test/', message } } as PanelMessage);
  send({ v: 1, type: 'session-open', id: 1, payload: { sessionId: 1, url: 'https://relay.test/moq', createdAt: 1 } });
  send({ v: 1, type: 'moqt-version', id: 1, payload: { sessionId: 1, source: 'protocol', ...version } });
  const message = (from: 'app' | 'server', name: string, fields: Fields, at: number, streamId = 1): void => {
    const item: TrafficItem = {
      sessionId: 1, streamId, kind: 'bidi', seq: 0, byteLength: 1, outcome: 'passed', modified: false, delayMs: 0, preview: '', at,
      ...(from === 'app' ? { outgoing: true as const } : {}),
      control: [{ type: 1, name, fields }],
    };
    send({ v: 1, type: 'traffic', id: 1, payload: { items: [item] } });
  };
  const end = (by: StreamEnd['by'], how: StreamEnd['how'], at: number, streamId = 1, code: number | null = null): void =>
    send({ v: 1, type: 'stream-end', id: 1, payload: { sessionId: 1, streamId, by, how, code, at } });
  const session = () => store.sessions.get(sessionKey('d', 1)) as NonNullable<ReturnType<typeof store.sessions.get>>;
  const rows = () =>
    Array.from(session().subscriptions.rows.values(), (row) => [row.track, subscriptionState(row, session().closed === null), answerMs(row), row.updates, subscriptionDetail(row, session().closed === null)]);
  return { store, send, message, end, session, rows };
}

const track = (id: number, name = 'video'): Fields => ({ request_id: id, track_namespace: ['live', 'room'], track_name: name });

describe('life of a subscription (ADR-65)', () => {
  it('drafts up to 16: follows each request by its ID on the one control stream', () => {
    const { message, rows } = setup({ draft: 14 });
    message('app', 'SUBSCRIBE', track(0), 100);
    message('app', 'SUBSCRIBE', track(2, 'audio'), 110);
    expect(rows()).toEqual([['video', 'waiting', null, 0, ''], ['audio', 'waiting', null, 0, '']]);
    message('server', 'SUBSCRIBE_ERROR', { request_id: 2, error_code: 4, reason_phrase: 'no such track' }, 130);
    message('server', 'SUBSCRIBE_OK', { request_id: 0, track_alias: 1 }, 142);
    // The update has the ID 4 of its own.
    message('app', 'SUBSCRIBE_UPDATE', { request_id: 4, subscription_request_id: 0 }, 150);
    expect(rows()).toEqual([['video', 'accepted', 42, 1, ''], ['audio', 'refused', 20, 0, 'code 0x4: no such track']]);
    message('server', 'PUBLISH_DONE', { request_id: 0, status_code: 2, stream_count: 9, reason_phrase: 'track ended' }, 200);
    expect(rows()[0]).toEqual(['video', 'done', 42, 1, 'the server ended it, code 0x2: track ended']);
  });

  it('drafts 7 to 10: the answers name the subscribe ID, and UNSUBSCRIBE ends it', () => {
    const { message, rows } = setup({ draft: 7 });
    message('app', 'SUBSCRIBE', track(5), 100);
    message('server', 'SUBSCRIBE_OK', { subscribe_id: 5 }, 101);
    message('app', 'SUBSCRIBE_UPDATE', { subscribe_id: 5 }, 102);
    message('app', 'UNSUBSCRIBE', { subscribe_id: 5 }, 103);
    expect(rows()).toEqual([['video', 'done', 1, 1, 'the app unsubscribed']]);
  });

  it('drafts 7 to 10: the same ID from the two sides is two subscriptions', () => {
    const { message, rows } = setup({ draft: 8 });
    message('app', 'SUBSCRIBE', track(0), 100);
    message('server', 'SUBSCRIBE', track(0, 'mic'), 100);
    message('app', 'SUBSCRIBE_OK', { subscribe_id: 0 }, 107);
    expect(rows()).toEqual([['video', 'waiting', null, 0, ''], ['mic', 'accepted', 7, 0, '']]);
  });

  it('drafts 15 and 16: an answer to another kind of request changes nothing', () => {
    const { message, rows } = setup({ draft: 16 });
    message('app', 'SUBSCRIBE', track(0), 100);
    message('server', 'REQUEST_ERROR', { request_id: 2, error_code: 1, reason_phrase: '' }, 101);
    message('app', 'REQUEST_UPDATE', { request_id: 4, existing_request_id: 0 }, 102);
    message('server', 'REQUEST_OK', { request_id: 4 }, 103);
    expect(rows()).toEqual([['video', 'waiting', null, 1, '']]);
  });

  it('a track that the server offers with PUBLISH: the app accepts it, then unsubscribes', () => {
    const { message, rows } = setup({ draft: 14 });
    message('server', 'PUBLISH', { ...track(1), track_alias: 7 }, 100);
    message('app', 'PUBLISH_OK', { request_id: 1 }, 103);
    message('app', 'UNSUBSCRIBE', { request_id: 1 }, 200);
    expect(rows()).toEqual([['video', 'done', 3, 0, 'the app unsubscribed']]);
  });

  it('from draft 17: the stream tells the requests apart, and a cancel of it ends the subscription', () => {
    const { message, end, rows } = setup({ draft: 18 });
    message('app', 'SUBSCRIBE', track(0), 100, 1);
    message('app', 'SUBSCRIBE', track(2, 'audio'), 100, 2);
    message('server', 'REQUEST_ERROR', { error_code: 16, retry_interval: 0, reason_phrase: '' }, 105, 2);
    message('server', 'SUBSCRIBE_OK', { track_alias: 1 }, 110, 1);
    message('app', 'REQUEST_UPDATE', { request_id: 4 }, 120, 1);
    // The answer to the update.
    message('server', 'REQUEST_ERROR', { error_code: 1, retry_interval: 0, reason_phrase: '' }, 121, 1);
    // An app with no more updates can end its side.
    end('app', 'fin', 130, 1);
    end('server', 'fin', 130, 2);
    expect(rows()).toEqual([['video', 'accepted', 10, 1, ''], ['audio', 'refused', 5, 0, 'code 0x10']]);
    end('app', 'reset', 140, 1);
    expect(rows()[0]).toEqual(['video', 'done', 10, 1, 'the app cancelled the stream']);
  });

  it('moq-lite: accepted, refused by a reset, and ended by the app', () => {
    const { message, end, rows } = setup({ draft: null, lite: 4 });
    const lite = (id: number, name: string): Fields => ({ subscribe_id: id, broadcast: 'live', track: name });
    message('app', 'SUBSCRIBE', lite(0, 'video'), 100, 1);
    message('app', 'SUBSCRIBE', lite(1, 'nothing'), 100, 2);
    message('server', 'SUBSCRIBE_OK', {}, 108, 1);
    message('app', 'SUBSCRIBE_UPDATE', {}, 109, 1);
    end('server', 'reset', 104, 2, 13);
    expect(rows()).toEqual([['video', 'accepted', 8, 1, ''], ['nothing', 'refused', 4, 0, 'the server reset the stream, code 0xd']]);
    end('app', 'fin', 120, 1);
    expect(rows()[0]).toEqual(['video', 'done', 8, 1, 'the app ended the stream']);
  });

  it('an end that comes before the batch with its request and answer still counts right', () => {
    const { message, end, rows } = setup({ draft: null, lite: 4 });
    end('server', 'reset', 120, 1);
    message('app', 'SUBSCRIBE', { subscribe_id: 0, broadcast: 'live', track: 'video' }, 100, 1);
    message('server', 'SUBSCRIBE_OK', {}, 108, 1);
    expect(rows()).toEqual([['video', 'done', 8, 0, 'the server reset the stream']]);
  });

  it('a closed session ends what is open, and Clear keeps only open rows', () => {
    const { store, message, send, rows } = setup({ draft: 14 });
    message('app', 'SUBSCRIBE', track(0), 100);
    message('app', 'SUBSCRIBE', track(2, 'audio'), 100);
    message('app', 'UNSUBSCRIBE', { request_id: 2 }, 101);
    store.clear();
    expect(rows().map((row) => row[0])).toEqual(['video']);
    send({ v: 1, type: 'session-closed', id: 1, payload: { sessionId: 1, closeCode: 0, reason: '', at: 200 } });
    expect(rows()).toEqual([['video', 'done', null, 0, 'the session closed']]);
  });

  it('keeps a limit, and lets ended rows go first', () => {
    const { message, end, session, rows } = setup({ draft: 14 });
    for (let id = 0; id < SUBSCRIPTION_LIMITS.rows; id++) message('app', 'SUBSCRIBE', track(id, `t${id}`), 100);
    message('app', 'UNSUBSCRIBE', { request_id: 5 }, 101);
    message('app', 'SUBSCRIBE', track(1000, 'new'), 102);
    expect(session().subscriptions.rows.size).toBe(SUBSCRIPTION_LIMITS.rows);
    const names = rows().map((row) => row[0]);
    expect(names).toContain('t0');
    expect(names).not.toContain('t5');
    for (let stream = 0; stream < 1000; stream++) end('server', 'fin', 1, stream);
    expect(session().subscriptions.ends.size).toBeLessThanOrEqual(SUBSCRIPTION_LIMITS.ends);
  });

  it('the HTML report has them, with page text escaped', () => {
    const { store, message } = setup({ draft: 14 });
    message('app', 'SUBSCRIBE', track(0, '<b>x</b>'), 100);
    message('server', 'SUBSCRIBE_ERROR', { request_id: 0, error_code: 1, reason_phrase: '<i>no</i>' }, 107);
    const html = htmlReport(Array.from(store.sessions.values()), [], DEFAULT_THRESHOLDS);
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).toContain('code 0x1: &lt;i&gt;no&lt;/i&gt;');
    expect(html).toContain('7 ms');
  });
});
