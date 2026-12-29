import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TraceEvent, TraceFile } from '../../shared/protocol';
import { createReplaySession, MAX_START_WAIT_MS, type ReplaySession } from '../replay';

// The clock of a replay waits for the app to ask for a recorded media track (ADR-70).

const b64 = (bytes: number[]): string => btoa(String.fromCharCode(...bytes));
const text = (value: string): number[] => [value.length, ...Array.from(value, (c) => c.charCodeAt(0))];
const env = { setTimeout: (run: () => void, ms: number) => setTimeout(run, ms), clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id), now: () => Date.now() };
const local = (t: number, streamId: number, sent: number[], data: number[] | null = null): TraceEvent => ({ t, kind: 'bidi', streamId, origin: 'local', data: data && b64(data), fin: false, sent: b64(sent) });
const answer = (t: number, streamId: number, data: number[]): TraceEvent => ({ t, kind: 'bidi', streamId, origin: 'local', data: b64(data), fin: false });
const uni = (t: number, streamId: number, data: number[], fin = false): TraceEvent => ({ t, kind: 'uni', streamId, origin: 'remote', data: b64(data), fin });
const file = (protocol: string, events: TraceEvent[]): TraceFile => ({ format: 'sluice-trace', version: 1, url: 'https://relay.test/moq', protocol, close: null, events });

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Notes each chunk of each uni stream, with its time since `zero()`. */
function watch(session: ReplaySession): { got: { at: number; bytes: number[] }[]; zero(): void } {
  const got: { at: number; bytes: number[] }[] = [];
  let start = Date.now();
  void (async () => {
    const streams = session.incomingUnidirectionalStreams.getReader();
    for (;;) {
      const { value, done } = await streams.read();
      if (done) return;
      void (async () => {
        const reader = (value as ReadableStream<Uint8Array>).getReader();
        for (;;) {
          const part = await reader.read();
          if (part.done) return;
          got.push({ at: Date.now() - start, bytes: [...(part.value as Uint8Array)] });
        }
      })();
    }
  })();
  return { got, zero: () => void (start = Date.now()) };
}
/** Opens a stream, writes a request, and notes what comes back. */
function ask(session: ReplaySession, bytes: number[]): { got: number[]; write(more: number[]): void } {
  const stream = session.createBidirectionalStream();
  const writer = stream.writable.getWriter();
  void writer.write(Uint8Array.from(bytes));
  const got: number[] = [];
  void (async () => {
    const reader = (stream.readable as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const part = await reader.read();
      if (part.done) return;
      got.push(...part.value);
    }
  })();
  return { got, write: (more) => void writer.write(Uint8Array.from(more)) };
}
const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

describe('moq-lite', () => {
  const subscribe = (id: number, track: string): number[] => {
    const body = [id, ...text('b'), ...text(track), 0];
    return [2, body.length, ...body];
  };
  const head = (id: number, group: number): number[] => [0, 2, id, group];
  const trace = file('moq-lite-04', [
    local(0, 1, subscribe(0, 'catalog.json')),
    local(0, 2, subscribe(1, 'video')),
    local(0, 3, subscribe(2, 'audio')),
    uni(1, 10, [...head(0, 0), 1, 0x7b], true),
    uni(100, 11, [...head(2, 5), 1, 0x61]),
    uni(110, 12, [...head(1, 5), 1, 0x76]),
    uni(150, 12, [1, 0x77]),
    uni(190, 12, [1, 0x78], true),
    uni(1110, 13, [...head(1, 6), 1, 0x79], true),
  ]);

  for (const late of [0, 3000, 60_000]) {
    it(`plays all of it at the recorded pace when the player starts ${late} ms after the catalog`, async () => {
      const session = createReplaySession(trace, env);
      const { got, zero } = watch(session);
      ask(session, subscribe(0, 'catalog.json'));
      await pass(200);
      expect(got.map((g) => g.bytes)).toEqual([[...head(0, 0), 1, 0x7b]]);
      await pass(late);
      expect(got).toHaveLength(1);
      expect(session.progress()).toMatchObject({ elapsedMs: 100, waiting: true, ended: false });
      zero();
      ask(session, subscribe(7, 'video'));
      ask(session, subscribe(8, 'audio'));
      await pass(1200);
      expect(session.progress()).toMatchObject({ waiting: false, ended: true });
      const media = got.slice(1);
      expect(media.map((g) => g.bytes)).toEqual([[...head(8, 5), 1, 0x61], [...head(7, 5), 1, 0x76], [1, 0x77], [1, 0x78], [...head(7, 6), 1, 0x79]]);
      const first = media[1]?.at as number;
      expect(media.slice(1).map((g) => g.at - first)).toEqual([0, 40, 80, 1000]);
      expect(first).toBeLessThan(100);
      session.close();
    });
  }

  it('waits for the catalog request too, and a session that asks for nothing plays in the end', async () => {
    const session = createReplaySession(trace, env);
    const { got } = watch(session);
    await pass(30_000);
    expect(session.progress()).toMatchObject({ waiting: true, elapsedMs: 1 });
    await pass(MAX_START_WAIT_MS);
    expect(session.progress()).toMatchObject({ waiting: false, ended: true });
    // As before: a group whose track nobody asked for never goes to the app (ADR-59).
    expect(got).toEqual([]);
    session.close();
  });

  it('a close while it waits stops all timers', async () => {
    const session = createReplaySession(trace, env);
    await pass(100);
    session.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a track asked twice in the recording goes to the one request of the app', async () => {
    const session = createReplaySession(
      file('moq-lite-04', [local(0, 1, subscribe(0, 'video')), local(0, 2, subscribe(1, 'video')), uni(10, 11, [...head(0, 1), 1, 1], true), uni(20, 12, [...head(1, 2), 1, 2], true)]),
      env,
    );
    const { got } = watch(session);
    ask(session, subscribe(4, 'video'));
    await pass(200);
    expect(got.map((g) => g.bytes)).toEqual([[...head(4, 1), 1, 1], [...head(4, 2), 1, 2]]);
    session.close();
  });
});

describe('IETF MoQT', () => {
  const message = (type: number, body: number[]): number[] => [type, 0, body.length, ...body];
  const track = (name: string): number[] => [1, ...text('live'), ...text(name)];

  describe('draft 22, a stream for each request', () => {
    const subscribe = (id: number, name: string): number[] => message(3, [id, ...track(name), 0]);
    const ok = (alias: number): number[] => message(4, [alias, 0, 0]);
    // No priority field: type, alias, group, then objects.
    const head = (alias: number, group: number): number[] => [0x30, alias, group];
    const trace = file('moqt-22', [
      local(0, 1, subscribe(0, 'catalog'), ok(0)),
      local(5, 2, subscribe(2, 'video'), ok(1)),
      local(6, 3, subscribe(4, 'audio'), ok(2)),
      uni(10, 10, [...head(0, 0), 0, 1, 0x7b], true),
      uni(300, 11, [...head(1, 5), 0, 1, 0x76]),
      uni(340, 11, [0, 1, 0x77]),
      uni(380, 11, [0, 1, 0x78], true),
      uni(385, 12, [...head(2, 5), 0, 1, 0x61], true),
    ]);

    for (const late of [0, 700, 60_000]) {
      it(`gives no burst when the player starts ${late} ms after the catalog`, async () => {
        const session = createReplaySession(trace, env);
        const { got, zero } = watch(session);
        expect(ask(session, subscribe(0, 'catalog')).got).toEqual([]);
        await pass(400 + late);
        expect(got.map((g) => g.bytes)).toEqual([[...head(0, 0), 0, 1, 0x7b]]);
        zero();
        const video = ask(session, subscribe(2, 'video'));
        const audio = ask(session, subscribe(4, 'audio'));
        await pass(300);
        expect(video.got).toEqual(ok(1));
        expect(audio.got).toEqual(ok(2));
        const media = got.slice(1);
        expect(media.map((g) => g.bytes)).toEqual([[...head(1, 5), 0, 1, 0x76], [0, 1, 0x77], [0, 1, 0x78], [...head(2, 5), 0, 1, 0x61]]);
        const first = media[0]?.at as number;
        expect(media.map((g) => g.at - first)).toEqual([0, 40, 80, 85]);
        session.close();
      });
    }

    it('a track that the recording has no data of does not start the clock, and the recorded one does', async () => {
      const session = createReplaySession(file('moqt-22', [...trace.events.slice(0, 3), local(7, 4, subscribe(6, 'hd'), ok(3)), ...trace.events.slice(3)]), env);
      const { got } = watch(session);
      ask(session, subscribe(0, 'catalog'));
      const hd = ask(session, subscribe(2, 'hd'));
      await pass(2000);
      expect(hd.got).toEqual(ok(3));
      expect(session.progress().waiting).toBe(true);
      ask(session, subscribe(4, 'video'));
      await pass(300);
      // Audio was not asked: it never goes to the app.
      expect(got.map((g) => g.bytes)).toEqual([[...head(0, 0), 0, 1, 0x7b], [...head(1, 5), 0, 1, 0x76], [0, 1, 0x77], [0, 1, 0x78]]);
      session.close();
    });

    it('goes to where the asked track starts, and answers its request at once', async () => {
      // The user of the recording saw `video` for 10 s, then went to `hd`. The player of now starts on `hd`.
      const session = createReplaySession(file('moqt-22', [...trace.events, local(10_000, 4, subscribe(6, 'hd'), ok(3)), uni(10_100, 13, [...head(3, 9), 0, 1, 1]), uni(10_140, 13, [0, 1, 2], true)]), env);
      const { got } = watch(session);
      ask(session, subscribe(0, 'catalog'));
      await pass(1000);
      const hd = ask(session, subscribe(2, 'hd'));
      await pass(15);
      expect(hd.got).toEqual(ok(3));
      await pass(200);
      expect(got.slice(1).map((g) => g.bytes)).toEqual([[...head(3, 9), 0, 1, 1], [0, 1, 2]]);
      session.close();
    });

    it('a catalog that is asked late, after a long wait, still comes', async () => {
      const session = createReplaySession(
        file('moqt-22', [local(0, 1, subscribe(0, 'catalog'), ok(0)), local(1, 2, subscribe(2, 'other-catalog'), ok(1)), local(2, 3, subscribe(4, 'video'), ok(2)), uni(5, 10, [...head(0, 0), 0, 1, 1], true), uni(6, 11, [...head(1, 0), 0, 1, 2], true), uni(50, 12, [...head(2, 1), 0, 1, 3], true)]),
        env,
      );
      const { got } = watch(session);
      ask(session, subscribe(0, 'catalog'));
      await pass(20_000);
      ask(session, subscribe(2, 'other-catalog'));
      await pass(100);
      ask(session, subscribe(4, 'video'));
      await pass(100);
      expect(got.map((g) => g.bytes.at(-1))).toEqual([1, 2, 3]);
      session.close();
    });

    it('the same track asked again gets the answer again', async () => {
      const session = createReplaySession(trace, env);
      watch(session);
      ask(session, subscribe(2, 'video'));
      await pass(50);
      const again = ask(session, subscribe(8, 'video'));
      await pass(50);
      expect(again.got).toEqual(ok(1));
      session.close();
    });

    it('a stream with no known request plays at its time (a PUBLISH of the server)', async () => {
      const session = createReplaySession(file('moqt-22', [local(0, 1, message(0x50, [0, 0, 0]), message(7, [0])), uni(30, 10, [...head(9, 1), 0, 1, 1], true)]), env);
      const { got } = watch(session);
      await pass(100);
      expect(got).toHaveLength(1);
      session.close();
    });

    it('after the longest wait, an app whose requests are not known gets all', async () => {
      const session = createReplaySession(trace, env);
      const { got } = watch(session);
      await pass(MAX_START_WAIT_MS + 1000);
      expect(got.length).toBe(5);
      session.close();
    });
  });

  describe('drafts up to 16, one control stream', () => {
    const setup = message(0x20, [0]);
    const serverSetup = message(0x21, [0]);

    it('draft 16: each answer waits for its request, and has the ID of the app', async () => {
      const subscribe = (id: number, name: string): number[] => message(3, [id, ...track(name), 0]);
      const ok = (id: number, alias: number): number[] => message(4, [id, alias, 0, 0]);
      const session = createReplaySession(
        file('moqt-16', [
          local(0, 1, [...setup, ...subscribe(0, 'catalog'), ...subscribe(2, 'hd'), ...subscribe(4, 'video')], serverSetup),
          answer(5, 1, [...ok(0, 0), ...ok(2, 1).slice(0, 2)]),
          answer(6, 1, [...ok(2, 1).slice(2), ...ok(4, 2)]),
          uni(10, 10, [0x30, 0, 0, 0, 1, 0x7b], true),
          uni(300, 11, [0x30, 2, 5, 0, 1, 0x76]),
          uni(340, 11, [0, 1, 0x77], true),
        ]),
        env,
      );
      const { got } = watch(session);
      const control = ask(session, setup);
      await pass(100);
      expect(control.got).toEqual(serverSetup);
      control.write(subscribe(0, 'catalog'));
      await pass(10_000);
      expect(control.got).toEqual([...serverSetup, ...ok(0, 0)]);
      expect(got).toHaveLength(1);
      // The recording has ID 4 for this track.
      control.write(subscribe(2, 'video'));
      await pass(100);
      expect(control.got).toEqual([...serverSetup, ...ok(0, 0), ...ok(2, 2)]);
      expect(got.slice(1).map((g) => g.bytes)).toEqual([[0x30, 2, 5, 0, 1, 0x76], [0, 1, 0x77]]);
      expect((got[2]?.at as number) - (got[1]?.at as number)).toBe(40);
      session.close();
    });

    it('draft 11: the groups have the alias that the app chose now', async () => {
      const subscribe = (id: number, alias: number, name: string): number[] => message(3, [id, alias, ...track(name), 0]);
      const ok = (id: number): number[] => message(4, [id, 0, 0, 0]);
      const session = createReplaySession(file('moqt-11', [local(0, 1, [...setup, ...subscribe(0, 7, 'video')], serverSetup), answer(5, 1, ok(0)), uni(50, 10, [0x08, 7, 1, 0, 0, 1, 9], true)]), env);
      const { got } = watch(session);
      const control = ask(session, setup);
      await pass(3000);
      control.write(subscribe(2, 3, 'video'));
      await pass(100);
      expect(control.got).toEqual([...serverSetup, ...ok(2)]);
      expect(got.map((g) => g.bytes)).toEqual([[0x08, 3, 1, 0, 0, 1, 9]]);
      session.close();
    });
  });
});
