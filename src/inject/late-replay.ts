// A replay whose recording is still on its way (ADR-68). The app gets its session object now, as with a real server that is slow to
// answer: `ready` and all reads wait, and the time of the replay starts when the recording is here.
import type { TraceFile } from '../shared/protocol';
import type { ReplaySession } from './replay';

export interface LateReplay extends Omit<ReplaySession, 'createBidirectionalStream' | 'createUnidirectionalStream'> {
  createBidirectionalStream(): Promise<WebTransportBidirectionalStream>;
  createUnidirectionalStream(): Promise<WritableStream>;
  /** False if the app closed the session before. */
  start(trace: TraceFile): boolean;
  /** The recording does not come: the session fails, as one that finds no server. */
  fail(): void;
}

const failure = (): Error => {
  const message = 'Sluice: the recording did not arrive.';
  const Native = (globalThis as { WebTransportError?: new (message: string, options?: { source: string }) => Error }).WebTransportError;
  try {
    if (typeof Native === 'function') return new Native(message, { source: 'session' });
  } catch {
    // Another shape of the constructor.
  }
  return new Error(message);
};

export function createLateReplay(create: (trace: TraceFile) => ReplaySession): LateReplay {
  let resolveInner!: (session: ReplaySession) => void;
  let rejectInner!: (error: unknown) => void;
  const inner = new Promise<ReplaySession>((resolve, reject) => {
    resolveInner = resolve;
    rejectInner = reject;
  });
  let session: ReplaySession | null = null;
  let over = false;
  let finishClosed!: (info: WebTransportCloseInfo | Promise<WebTransportCloseInfo>) => void;
  let failClosed!: (error: unknown) => void;
  const closed = new Promise<WebTransportCloseInfo>((resolve, reject) => {
    finishClosed = resolve;
    failClosed = reject;
  });
  const ready = inner.then((found) => found.ready);
  // As in the browser: an app that does not look at these gets no unhandled rejection.
  inner.catch(() => undefined);
  ready.catch(() => undefined);
  closed.catch(() => undefined);

  /** A stream that reads the one of the replay when it is here. An error of `inner` makes this stream fail too. */
  const later = (pick: (session: ReplaySession) => ReadableStream, bytes: boolean): ReadableStream => {
    let reader: ReadableStreamDefaultReader<unknown> | null = null;
    let cancelled = false;
    const source = {
      async pull(controller: ReadableStreamDefaultController | ReadableByteStreamController) {
        const found = await inner;
        if (cancelled) return;
        reader ??= pick(found).getReader() as ReadableStreamDefaultReader<unknown>;
        const { value, done } = await reader.read();
        if (cancelled) return;
        if (!done) return (controller as ReadableStreamDefaultController).enqueue(value);
        controller.close();
        if (bytes) (controller as ReadableByteStreamController).byobRequest?.respond(0);
      },
      async cancel(reason: unknown) {
        cancelled = true;
        if (reader) return reader.cancel(reason);
        // Not read yet: cancel it when it is here. With no recording there is nothing to cancel.
        void inner.then((found) => pick(found).cancel(reason)).catch(() => undefined);
      },
    };
    return bytes ? new ReadableStream({ ...source, type: 'bytes' } as UnderlyingByteSource) : new ReadableStream(source as UnderlyingDefaultSource, { highWaterMark: 0 });
  };

  const stop = (): void => {
    over = true;
    rejectInner(failure());
  };

  return {
    ready,
    closed,
    draining: new Promise<void>(() => undefined),
    datagrams: {
      readable: later((found) => found.datagrams.readable, true),
      writable: new WritableStream(),
      maxDatagramSize: 1200,
      incomingMaxAge: null,
      outgoingMaxAge: null,
      incomingHighWaterMark: 1,
      outgoingHighWaterMark: 1,
    } as unknown as WebTransportDatagramDuplexStream,
    incomingUnidirectionalStreams: later((found) => found.incomingUnidirectionalStreams, false),
    incomingBidirectionalStreams: later((found) => found.incomingBidirectionalStreams, false),
    createBidirectionalStream: () => inner.then((found) => found.createBidirectionalStream()),
    createUnidirectionalStream: () => inner.then((found) => found.createUnidirectionalStream()),
    close(info) {
      if (session) return session.close(info);
      if (over) return;
      stop();
      finishClosed({ closeCode: info?.closeCode ?? 0, reason: info?.reason ?? '' });
    },
    progress: () => session?.progress() ?? { elapsedMs: 0, totalMs: 0, ended: over },
    start(trace) {
      if (over || session) return false;
      session = create(trace);
      finishClosed(session.closed);
      resolveInner(session);
      return true;
    },
    fail() {
      if (over || session) return;
      stop();
      failClosed(failure());
    },
  };
}
