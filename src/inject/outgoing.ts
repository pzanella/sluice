// Wraps what the app writes: a send stream or the writable side of datagrams. See ADR-29. Rules with `direction` act here.
import type { MoqControl } from '../shared/protocol';
import { captureStack, stackText } from './call-stack';
import type { HoldDecision, HoldOffer } from './hold';
import type { ChunkContext, PipelineResult } from './pipeline';

interface OutgoingMeta {
  kind: ChunkContext['kind'];
  sessionId: number;
  url: string;
  streamId: number | null;
  origin: 'remote' | 'local';
}

export interface OutgoingDeps {
  run: (ctx: ChunkContext) => PipelineResult;
  onChunk: (byteLength: number) => void;
  /** Called before the write, so the bytes are still readable. */
  onResult?: (ctx: ChunkContext, input: Uint8Array<ArrayBuffer>, result: PipelineResult) => void;
  /** Reads the bytes that will go out, in order, before the result: it gives the control messages that end in them. */
  decode?: (data: Uint8Array<ArrayBuffer>) => MoqControl[] | undefined;
  /** True while the panel wants to know which code of the app writes control messages. */
  traceWrites?: () => boolean;
  /** Sees the bytes that the network gets, in order. It must copy what it keeps. */
  onSent?: (data: Uint8Array<ArrayBuffer>) => void;
  /** The app ended the stream: a close, or an abort. */
  onEnd?: (how: 'fin' | 'reset') => void;
  hold?: (ctx: ChunkContext, data: Uint8Array<ArrayBuffer>, offer: HoldOffer) => { decision: Promise<HoldDecision>; cancel: () => void };
}

/** What is dropped never reaches the server, so it is not read. */
function withControl(deps: OutgoingDeps, ctx: ChunkContext, data: Uint8Array<ArrayBuffer> | null, calls: object | undefined): ChunkContext {
  const control = data && data.byteLength > 0 ? deps.decode?.(data) : undefined;
  if (!control) return ctx;
  const stack = stackText(calls);
  return { ...ctx, control, ...(stack === undefined ? {} : { stack }) };
}

/** Writes that wait in the queue of the stream. More than this and the newest have no stack. */
const MAX_TRACED = 256;

/**
 * The stream calls its sink later, with no call of the app on the stack. So the writer that the app gets has a `write` that
 * notes the calls first. A write that does not go through it, such as `pipeTo`, has none.
 */
function traceWriter(wrapped: WritableStream, wanted: () => boolean): (chunk: unknown) => object | undefined {
  const waiting: { chunk: unknown; calls: object | undefined }[] = [];
  // A send stream of a newer browser can have a getWriter of its own, and that one stays.
  if (Object.prototype.hasOwnProperty.call(wrapped, 'getWriter')) return () => undefined;
  const getWriter = (...args: unknown[]): WritableStreamDefaultWriter => {
    // From the prototype at each call, as the app would find it.
    const method = Reflect.get(Object.getPrototypeOf(wrapped) as object, 'getWriter', wrapped) as CallableFunction;
    const writer = Reflect.apply(method, wrapped, args) as WritableStreamDefaultWriter;
    const nativeWrite = writer.write as CallableFunction;
    Object.defineProperty(writer, 'write', {
      value: function write(this: unknown, ...rest: unknown[]): unknown {
        if (this === writer && waiting.length < MAX_TRACED && wanted()) waiting.push({ chunk: rest[0], calls: captureStack(write) });
        return Reflect.apply(nativeWrite, this, rest);
      },
      configurable: true,
      writable: true,
    });
    return writer;
  };
  Object.defineProperty(wrapped, 'getWriter', { value: getWriter, configurable: true, writable: true });
  return (chunk) => {
    // In order. One that never came to the sink, as its write failed, goes with the next one that did.
    const at = waiting.findIndex((entry) => entry.chunk === chunk);
    return at === -1 ? undefined : waiting.splice(0, at + 1).at(-1)?.calls;
  };
}

/** Null for a value that is not bytes. The native stream then throws its own TypeError. */
function asBytes(chunk: unknown): Uint8Array<ArrayBuffer> | null {
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk) && chunk.buffer instanceof ArrayBuffer) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return null;
}

/** A send stream has more members than a WritableStream (sendOrder, sendGroup, getStats). They run on the native object. */
function forwardMembers(wrapped: object, native: object): void {
  for (let proto = Object.getPrototypeOf(native) as object | null; proto && proto !== WritableStream.prototype && proto !== Object.prototype; proto = Object.getPrototypeOf(proto) as object | null) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor' || Object.prototype.hasOwnProperty.call(wrapped, name)) continue;
      const member = Object.getOwnPropertyDescriptor(proto, name);
      if (!member) continue;
      if (typeof member.value === 'function') {
        Object.defineProperty(wrapped, name, { value: (...args: unknown[]) => Reflect.apply(member.value as CallableFunction, native, args) as unknown, configurable: true, writable: true });
      } else {
        Object.defineProperty(wrapped, name, {
          ...(member.get ? { get: () => Reflect.get(native, name, native) as unknown } : {}),
          ...(member.set ? { set: (value: unknown) => void Reflect.set(native, name, value, native) } : {}),
          configurable: true,
        });
      }
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function wrapWritable(native: WritableStream, meta: OutgoingMeta, deps: OutgoingDeps): WritableStream {
  let writer: WritableStreamDefaultWriter | null = null;
  let seq = 0;
  let controller!: WritableStreamDefaultController;
  const cancels = new Set<() => void>();
  let callsOf: (chunk: unknown) => object | undefined = () => undefined;

  // Lazy: the native stream is locked only when the app first writes, so it stays unlocked until then, as with no wrapper.
  const nativeWriter = (): WritableStreamDefaultWriter => {
    if (!writer) {
      writer = native.getWriter() as WritableStreamDefaultWriter;
      // A native error reaches the app at once, not on its next write.
      writer.closed.catch((err: unknown) => controller.error(err));
    }
    return writer;
  };

  const wrapped = new WritableStream(
    {
      start(c) {
        controller = c;
      },
      async write(chunk: unknown) {
        const calls = callsOf(chunk);
        const out = nativeWriter();
        const bytes = asBytes(chunk);
        if (!bytes || bytes.byteLength === 0) {
          await out.ready;
          return out.write(chunk) as Promise<void>;
        }
        deps.onChunk(bytes.byteLength);
        const ctx: ChunkContext = { ...meta, outgoing: true, seq: seq++, data: bytes };
        const result = deps.run(ctx);
        let data = result.data;
        if (result.hold && deps.hold && data && data.byteLength > 0) {
          const { decision, cancel } = deps.hold(ctx, data, result.hold);
          cancels.add(cancel);
          const decided = await decision;
          cancels.delete(cancel);
          data = decided.action === 'edit' ? decided.data : decided.action === 'forward' ? data : null;
          if (decided.action !== 'gone') deps.onResult?.(withControl(deps, ctx, data, calls), bytes, { data, delayMs: result.delayMs });
        } else {
          deps.onResult?.(withControl(deps, ctx, data, calls), bytes, result);
        }
        if (!data || data.byteLength === 0) return undefined;
        if (result.delayMs > 0) await sleep(result.delayMs);
        deps.onSent?.(data);
        await out.ready;
        // The original chunk when nothing changed, so a shared or odd buffer goes as the app gave it.
        return out.write(data === bytes ? chunk : data) as Promise<void>;
      },
      close() {
        deps.onEnd?.('fin');
        return nativeWriter().close();
      },
      abort(reason) {
        for (const cancel of cancels) cancel();
        deps.onEnd?.('reset');
        return nativeWriter().abort(reason);
      },
    },
    // One write at a time: the promise of the app resolves when the native write does, so the backpressure stays the native one.
    { highWaterMark: 1 },
  );
  forwardMembers(wrapped, native);
  // Keeps `instanceof WebTransportSendStream` true. Stream methods check internal slots, not the prototype.
  Object.setPrototypeOf(wrapped, Object.getPrototypeOf(native) as object);
  if (deps.traceWrites) callsOf = traceWriter(wrapped, deps.traceWrites);
  return wrapped;
}
