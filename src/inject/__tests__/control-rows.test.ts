// The control messages of a MoQ session reach the row of the chunk where they end, only while a panel shows them.
import { describe, expect, it } from 'vitest';
import type { MoqControl } from '../../shared/protocol';
import { install, type Runtime } from '../patch';
import type { ChunkContext } from '../pipeline';
import { makeConfig, readAll, settle } from './helpers';
import { createMockWebTransport } from './mock-webtransport';

type Scope = { WebTransport?: typeof WebTransport };
interface Row {
  outgoing: boolean;
  bytes: number;
  control: MoqControl[] | undefined;
  stack: string | undefined;
}

const text = (word: string): number[] => [word.length, ...new TextEncoder().encode(word)];
/** Draft 18 SUBSCRIBE_NAMESPACE: request 1, prefix (live, room), no parameters. */
const namespaceBody = [1, 2, ...text('live'), ...text('room'), 0];
const SUBSCRIBE_NAMESPACE = [0x50, 0, namespaceBody.length, ...namespaceBody];
/** Draft 18 SUBSCRIBE_OK: track alias 9, then the rest of the answer. */
const SUBSCRIBE_OK = [0x04, 0, 3, 9, 0, 0];
/** Draft 18 REQUEST_ERROR: code 0, retry 0, no reason. */
const REQUEST_ERROR = [0x05, 0, 3, 0, 0, 0];
/** A type that draft 18 keeps reserved, so Sluice has no name for it. */
const RESERVED = [0x20, 0, 1, 0];

function setup(protocol: string, panel = true) {
  const kit = createMockWebTransport();
  const scope: Scope = {};
  Object.defineProperty(scope, 'WebTransport', { value: kit.Native, writable: true, configurable: true, enumerable: false });
  const rows: Row[] = [];
  const chunk = (ctx: ChunkContext): void => void rows.push({ outgoing: ctx.outgoing === true, bytes: ctx.data.byteLength, control: ctx.control, stack: ctx.stack });
  const opens: (string | undefined)[] = [];
  const streamOpen = (_session: unknown, _id: number, _kind: string, _origin: string, stack?: string): void => void opens.push(stack);
  const ends: unknown[][] = [];
  const streamEnd = (_session: unknown, ...end: unknown[]): void => void ends.push(end);
  const runtime = install(scope, { random: () => 0.5, log: () => undefined, events: { chunk, streamEnd, streamOpen } }) as Runtime;
  runtime.setObjectView?.(panel);
  const Sluice = scope.WebTransport as typeof WebTransport;
  const session = new Sluice('https://relay.test/moq', { protocols: [protocol] });
  return { kit, rows, ends, opens, runtime, session };
}

async function open(session: WebTransport) {
  await session.ready;
  await settle();
  const stream = await session.createBidirectionalStream();
  return { stream, writer: stream.writable.getWriter() };
}

describe('control messages on the rows of the panel', () => {
  it('IETF draft 18: a message the app writes in two parts is on the row of the second part', async () => {
    const { rows, session } = setup('moqt-18');
    const { writer } = await open(session);
    await writer.write(Uint8Array.from(SUBSCRIBE_NAMESPACE.slice(0, 6)));
    await writer.write(Uint8Array.from(SUBSCRIBE_NAMESPACE.slice(6)));
    expect(rows.map((row) => row.control)).toEqual([undefined, [{ type: 0x50, name: 'SUBSCRIBE_NAMESPACE', fields: { request_id: 1, track_namespace_prefix: ['live', 'room'] } }]]);
  });

  it('IETF draft 18: three answers in one chunk give one row with all, the one with no name by its type', async () => {
    const { kit, rows, session } = setup('moqt-18');
    const { stream } = await open(session);
    const reading = readAll(stream.readable.getReader());
    kit.sessions[0]?.createdBidis[0]?.source.push([...SUBSCRIBE_OK, ...REQUEST_ERROR, ...RESERVED]).close();
    await reading;
    expect(rows.filter((row) => !row.outgoing).map((row) => row.control)).toEqual([
      [
        { type: 0x04, name: 'SUBSCRIBE_OK', fields: { track_alias: 9 } },
        { type: 0x05, name: 'REQUEST_ERROR', fields: { error_code: 0, retry_interval: 0, reason_phrase: '' } },
        { type: 0x20, fields: {} },
      ],
    ]);
  });

  it('IETF draft 22: a PUBLISH on a stream the server opens is on its row, and the answer of the app too', async () => {
    const { kit, rows, session } = setup('moqt-22');
    await session.ready;
    await settle();
    const reader = session.incomingBidirectionalStreams.getReader();
    const opened = kit.sessions[0]?.openBidi();
    const { value: stream } = await reader.read();
    if (!stream || !opened) throw new Error('no stream');
    const reading = readAll(stream.readable.getReader());
    // PUBLISH: request 1, namespace (live), track video, alias 7, no parameters, no properties.
    const body = [1, 1, ...text('live'), ...text('video'), 7, 0, 0];
    opened.source.push([0x1d, 0, body.length, ...body]).close();
    await reading;
    // REQUEST_OK of the app, as PUBLISH_OK: no parameters, no properties.
    await stream.writable.getWriter().write(Uint8Array.from([0x07, 0, 2, 0, 0]));
    expect(rows.map((row) => [row.outgoing, row.control?.[0]?.name, row.control?.[0]?.fields])).toEqual([
      [false, 'PUBLISH', { request_id: 1, track_namespace: ['live'], track_name: 'video', track_alias: 7 }],
      [true, 'REQUEST_OK', {}],
    ]);
  });

  it('IETF: a message that a rule drops is not read, and the next one is', async () => {
    const { rows, runtime, session } = setup('moqt-18');
    runtime.setConfig(makeConfig({ rules: [{ id: 'drop-first', action: { type: 'drop' }, direction: 'out', match: { maxSize: SUBSCRIBE_NAMESPACE.length - 1 } }] }));
    const { writer } = await open(session);
    await writer.write(Uint8Array.from(SUBSCRIBE_NAMESPACE.slice(0, 6)));
    await writer.write(Uint8Array.from(SUBSCRIBE_NAMESPACE));
    expect(rows.map((row) => row.control?.map((message) => message.name))).toEqual([undefined, ['SUBSCRIBE_NAMESPACE']]);
  });

  it('moq-lite 4: the SUBSCRIBE that opens a stream is on its row', async () => {
    const { rows, session } = setup('moq-lite-04');
    const { writer } = await open(session);
    const body = [3, ...text('live'), ...text('video'), 0];
    await writer.write(Uint8Array.from([2, body.length, ...body]));
    expect(rows[0]?.control).toEqual([{ type: 2, name: 'SUBSCRIBE', fields: { subscribe_id: 3, broadcast: 'live', track: 'video' } }]);
  });

  it('moq-lite 4: updates of the app and answers of the server are on their rows, also in parts', async () => {
    const { kit, rows, session } = setup('moq-lite-04');
    const { stream, writer } = await open(session);
    const body = [3, ...text('live'), ...text('video'), 0];
    const update = [5, 1, 0, 0, 0, 0];
    await writer.write(Uint8Array.from([2, body.length, ...body, ...update]));
    await writer.write(Uint8Array.from(update.slice(0, 2)));
    await writer.write(Uint8Array.from(update.slice(2)));
    const reading = readAll(stream.readable.getReader());
    // OK: priority, order flag, max age 9, start group 4 (written 5), no end group. Then DROP: groups 4 to 6, code 1.
    kit.sessions[0]?.createdBidis[0]?.source.push([0, 5, 0, 0], [9, 5, 0, 1, 3, 4, 6, 1]).close();
    await reading;
    expect(rows.map((row) => row.control?.map((message) => [message.name, message.fields]))).toEqual([
      [['SUBSCRIBE', { subscribe_id: 3, broadcast: 'live', track: 'video' }], ['SUBSCRIBE_UPDATE', {}]],
      undefined,
      [['SUBSCRIBE_UPDATE', {}]],
      undefined,
      [['SUBSCRIBE_OK', { max_age: 9, start_group: 4 }], ['SUBSCRIBE_DROP', { start_group: 4, end_group: 6, error_code: 1 }]],
    ]);
  });

  it('moq-lite 6: START and END of the server are on their row', async () => {
    const { kit, rows, session } = setup('moq-lite-06');
    const { stream, writer } = await open(session);
    const body = [3, ...text('live'), ...text('video'), 0];
    await writer.write(Uint8Array.from([2, body.length, ...body]));
    const reading = readAll(stream.readable.getReader());
    kit.sessions[0]?.createdBidis[0]?.source.push([0, 1, 7, 1, 1, 9]).close();
    await reading;
    expect(rows[1]?.control).toEqual([
      { type: 0, name: 'SUBSCRIBE_START', fields: { start_group: 7 } },
      { type: 1, name: 'SUBSCRIBE_END', fields: { end_group: 9 } },
    ]);
  });

  it('tells how each side ended a request stream', async () => {
    const { kit, ends, session } = setup('moq-lite-04');
    const one = await open(session);
    const two = await open(session);
    const three = await open(session);
    const reading = readAll(one.stream.readable.getReader());
    kit.sessions[0]?.createdBidis[0]?.source.close();
    await reading;
    await one.writer.close();
    const broken = two.stream.readable.getReader().read();
    kit.sessions[0]?.createdBidis[1]?.source.error(Object.assign(new Error('reset'), { source: 'stream', streamErrorCode: 13 }));
    await expect(broken).rejects.toThrow('reset');
    await three.stream.readable.cancel();
    await three.writer.abort();
    await settle();
    expect(ends.map((end) => end.slice(1))).toEqual([['server', 'fin', null], ['app', 'fin', null], ['server', 'reset', 13], ['app', 'reset', null], ['app', 'reset', null]]);
  });

  it('says nothing of stream ends when the session broke, on a draft with one control stream, or with no panel', async () => {
    const broken = setup('moqt-18');
    const { stream } = await open(broken.session);
    const read = stream.readable.getReader().read();
    broken.kit.sessions[0]?.createdBidis[0]?.source.error(Object.assign(new Error('gone'), { source: 'session' }));
    await expect(read).rejects.toThrow('gone');
    const old = setup('moqt-16');
    await (await open(old.session)).writer.close();
    const closed = setup('moqt-18', false);
    await (await open(closed.session)).writer.close();
    await settle();
    expect([broken.ends, old.ends, closed.ends]).toEqual([[], [], []]);
  });

  it('with no panel open, rows have no control messages', async () => {
    const { rows, session } = setup('moqt-18', false);
    const { writer } = await open(session);
    await writer.write(Uint8Array.from(SUBSCRIBE_NAMESPACE));
    expect(rows[0]?.control).toBeUndefined();
  });
});

describe('the calls of the app that send (ADR-67)', () => {
  const body = [3, ...text('live'), ...text('video'), 0];
  const SUBSCRIBE = Uint8Array.from([2, body.length, ...body]);
  const first = (stack: string | undefined): string => stack?.split('\n')[0] ?? 'none';

  it('names the function that wrote each control message, also when the writes wait in the queue', async () => {
    const { rows, opens, session } = setup('moq-lite-04');
    await session.ready;
    await settle();
    const stream = await (function openStream() {
      return session.createBidirectionalStream();
    })();
    const writer = stream.writable.getWriter();
    // The first write waits for the start of the stream, and the others for the first.
    const update = Uint8Array.from([5, 1, 0, 0, 0, 0]);
    const writes = [
      (function askTrack() {
        return writer.write(SUBSCRIBE);
      })(),
      (function changeTrack() {
        return writer.write(update);
      })(),
      (function changeAgain() {
        return writer.write(update);
      })(),
    ];
    await Promise.all(writes);
    expect(first(opens[0])).toMatch(/^at openStream .*control-rows\.test\.ts/);
    expect(rows.map((row) => first(row.stack).split(' ')[1])).toEqual(['askTrack', 'changeTrack', 'changeAgain']);
    expect(rows.map((row) => row.stack).join()).not.toContain('src/inject/outgoing.ts');
    expect(opens[0]).not.toContain('src/inject/patch.ts');
  });

  it('bytes that end no control message have no stack, and neither has anything with no panel', async () => {
    const lite = setup('moq-lite-04');
    const { writer } = await open(lite.session);
    await writer.write(SUBSCRIBE.slice(0, 4));
    expect(lite.rows[0]?.stack).toBeUndefined();
    const closed = setup('moq-lite-04', false);
    await (await open(closed.session)).writer.write(SUBSCRIBE);
    expect([closed.opens, closed.rows.map((row) => row.stack)]).toEqual([[undefined], [undefined]]);
  });

  it('a page that changes how stacks are made does not stop its writes', async () => {
    const { rows, opens, session } = setup('moq-lite-04');
    const holder = Error as { prepareStackTrace?: unknown };
    const before = holder.prepareStackTrace;
    try {
      holder.prepareStackTrace = () => {
        throw new Error('page');
      };
      await (await open(session)).writer.write(SUBSCRIBE);
      holder.prepareStackTrace = (_error: unknown, calls: unknown) => calls;
      await (await open(session)).writer.write(SUBSCRIBE);
    } finally {
      holder.prepareStackTrace = before;
    }
    expect(rows.map((row) => [row.control?.[0]?.name, row.stack])).toEqual([['SUBSCRIBE', undefined], ['SUBSCRIBE', undefined]]);
    expect(opens).toEqual([undefined, undefined]);
  });

  it('the writer stays a native one: errors, a lock and a write through the prototype work', async () => {
    const { rows, session } = setup('moq-lite-04');
    const { stream, writer } = await open(session);
    expect(writer).toBeInstanceOf(WritableStreamDefaultWriter);
    expect(Object.keys(writer)).toEqual([]);
    expect(() => stream.writable.getWriter()).toThrow(TypeError);
    await WritableStreamDefaultWriter.prototype.write.call(writer, SUBSCRIBE);
    expect(rows[0]?.control?.[0]?.name).toBe('SUBSCRIBE');
    expect(rows[0]?.stack).toBeUndefined();
    writer.releaseLock();
    await expect(writer.write(SUBSCRIBE)).rejects.toThrow(TypeError);
    // The write that failed does not give its calls to the next one.
    const next = stream.writable.getWriter();
    await (function later() {
      return next.write(Uint8Array.from([5, 1, 0, 0, 0, 0]));
    })();
    expect(first(rows[1]?.stack)).toContain('later');
  });
});
