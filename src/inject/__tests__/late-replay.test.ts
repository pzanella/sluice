import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bytesToBase64 } from '../../shared/protocol';
import { TRACE_FORMAT, type ReplayEnd, type TraceEvent, type TraceFile } from '../../shared/protocol';
import { install, type Runtime } from '../patch';
import { createMockWebTransport } from './mock-webtransport';

const URL_ = 'https://r.test/moq';
const b64 = (...bytes: number[]): string => bytesToBase64(Uint8Array.from(bytes));
const trace = (events: TraceEvent[], url = URL_): TraceFile => ({ format: TRACE_FORMAT, version: 1, url, protocol: 'moq-lite-04', close: null, events });
const data = trace([
  { t: 0, kind: 'datagram', streamId: null, origin: 'remote', data: b64(1), fin: false },
  { t: 0, kind: 'uni', streamId: 3, origin: 'remote', data: b64(2, 3), fin: true },
  { t: 0, kind: 'bidi', streamId: 4, origin: 'local', data: b64(4), fin: true },
]);

/** A page that was loaded by "Reload and play": the recording is not here yet. */
function setup(end: ReplayEnd = 'hold') {
  const kit = createMockWebTransport();
  const scope: { WebTransport?: typeof WebTransport } = {};
  Object.defineProperty(scope, 'WebTransport', { value: kit.Native, writable: true, configurable: true });
  const started: string[] = [];
  const runtime = install(scope, { log: () => undefined, expected: { url: URL_, protocol: 'moq-lite-04', end, overlay: false }, events: { replayStarted: (url) => void started.push(url) } }) as Runtime;
  const arm = (): void => runtime.armReplay(data, { end, overlay: false });
  return { kit, runtime, started, arm, Sluice: scope.WebTransport as typeof WebTransport };
}
const LOCAL = 'https://127.0.0.1:9/';

describe('a session that opens before its recording is here', () => {
  it('waits, then gets all of it, also on what it asked for before ready', async () => {
    const { kit, started, arm, Sluice } = setup();
    const session = new Sluice(`${URL_}?jwt=x`) as WebTransport & { protocol: string };
    expect(kit.sessions[0]?.url).toBe(LOCAL);
    expect(session.protocol).toBe('moq-lite-04');
    let isReady = false;
    void session.ready.then(() => (isReady = true));
    const datagram = session.datagrams.readable.getReader().read();
    const uni = session.incomingUnidirectionalStreams.getReader().read();
    const bidi = session.createBidirectionalStream();
    const out = session.createUnidirectionalStream();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isReady).toBe(false);
    expect(started).toEqual([]);
    arm();
    await session.ready;
    expect(started).toEqual([URL_]);
    expect([...((await datagram).value as Uint8Array)]).toEqual([1]);
    const reader = ((await uni).value as ReadableStream<Uint8Array>).getReader({ mode: 'byob' });
    expect([...((await reader.read(new Uint8Array(8))).value as Uint8Array)]).toEqual([2, 3]);
    expect((await reader.read(new Uint8Array(8))).done).toBe(true);
    expect([...((await (await bidi).readable.getReader().read()).value as Uint8Array)]).toEqual([4]);
    await out;
    session.close({ closeCode: 5, reason: 'bye' });
    expect(await session.closed).toMatchObject({ closeCode: 5, reason: 'bye' });
  });

  it('a session to another place is live', () => {
    const { kit, Sluice } = setup();
    new Sluice('https://r.test/other');
    expect(kit.sessions[0]?.url).toBe('https://r.test/other');
  });

  it('fails when no recording comes, and the next session is live', async () => {
    const { kit, runtime, Sluice } = setup();
    const session = new Sluice(URL_);
    const read = session.incomingUnidirectionalStreams.getReader().read();
    runtime.replayMissing?.();
    await expect(session.ready).rejects.toThrow('did not arrive');
    await expect(session.closed).rejects.toThrow('did not arrive');
    await expect(read).rejects.toThrow();
    new Sluice(URL_);
    expect(kit.sessions.map((s) => s.url)).toEqual([LOCAL, URL_]);
  });

  it('closes while it waits, and then takes nothing', async () => {
    const { started, arm, Sluice } = setup();
    const session = new Sluice(URL_);
    session.close({ closeCode: 1, reason: 'x' });
    expect(await session.closed).toMatchObject({ closeCode: 1 });
    await expect(session.ready).rejects.toThrow();
    arm();
    expect(started).toEqual([]);
  });

  it('a clear for the part of a worker does not stop it, and a clear after the start does', async () => {
    const { runtime, arm, Sluice } = setup();
    const session = new Sluice(URL_);
    runtime.armReplay(null);
    arm();
    await session.ready;
    runtime.armReplay(null);
    expect(await session.closed).toMatchObject({ reason: 'Sluice stopped the replay' });
  });

  it('with live at the end, one session plays, and the next ones are live', async () => {
    const { kit, arm, Sluice } = setup('live');
    const [one, two] = [new Sluice(URL_), new Sluice(URL_)];
    arm();
    await one.ready;
    await expect(two.ready).rejects.toThrow();
    new Sluice(URL_);
    expect(kit.sessions.at(-1)?.url).toBe(URL_);
  });

  it('a session that opens after the recording came plays as always', async () => {
    const { runtime, started, arm, Sluice } = setup();
    arm();
    runtime.replayMissing?.();
    const session = new Sluice(URL_);
    await session.ready;
    expect(started).toEqual([URL_]);
  });

  describe('with no answer at all', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());
    it('gives up after a time', async () => {
      const { Sluice } = setup();
      const failed = expect(new Sluice(URL_).ready).rejects.toThrow('did not arrive');
      await vi.advanceTimersByTimeAsync(20_000);
      await failed;
    });
  });
});
