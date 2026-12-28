// Where in the code of the app a call came from (ADR-67). The page can change how stacks are made (`Error.prepareStackTrace`,
// `Error.stackTraceLimit`), and Sluice leaves that as it is: what is not text then gives no stack.
import { PROTOCOL_LIMITS } from '../shared/protocol';

type Capture = (target: object, above?: unknown) => void;
// Taken now: the page can replace it later.
const capture = (Error as { captureStackTrace?: Capture }).captureStackTrace;

/** Remembers the calls above `above`, so no frame of Sluice is in it. The text is made only by `stackText`, as that costs more. */
export function captureStack(above: unknown): object | undefined {
  if (typeof capture !== 'function') return undefined;
  const holder = {};
  try {
    capture(holder, above);
    return holder;
  } catch {
    return undefined;
  }
}

/** One line for each call, nearest first. Undefined when there is none. */
export function stackText(holder: object | undefined): string | undefined {
  try {
    const { stack } = (holder ?? {}) as { stack?: unknown };
    if (typeof stack !== 'string') return undefined;
    let text = '';
    for (const line of stack.split('\n')) {
      const call = line.trim();
      if (!call.startsWith('at ')) continue;
      if (text.length + call.length + 1 > PROTOCOL_LIMITS.stack) break;
      text += text ? `\n${call}` : call;
    }
    return text || undefined;
  } catch {
    return undefined;
  }
}
