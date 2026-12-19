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
  const chunk = (ctx: ChunkContext): void => void rows.push({ outgoing: ctx.outgoing === true, bytes: ctx.data.byteLength, control: ctx.control });
  const runtime = install(scope, { random: () => 0.5, log: () => undefined, events: { chunk } }) as Runtime;
  runtime.setObjectView?.(panel);
  const Sluice = scope.WebTransport as typeof WebTransport;
  const session = new Sluice('https://relay.test/moq', { protocols: [protocol] });
  return { kit, rows, runtime, session };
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

  it('with no panel open, rows have no control messages', async () => {
    const { rows, session } = setup('moqt-18', false);
    const { writer } = await open(session);
    await writer.write(Uint8Array.from(SUBSCRIBE_NAMESPACE));
    expect(rows[0]?.control).toBeUndefined();
  });
});
