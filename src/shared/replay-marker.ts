// A note for the page that comes after "Reload and play" (ADR-68). The recording comes later, by messages, but a player can open its
// session at once, and a constructor cannot wait. So the note is in `sessionStorage`, which the script reads at document_start.
// The page can read and write it too: it holds only what the page knows, and a false one harms only the sessions of that page.
import type { ReplayEnd } from './protocol';

const KEY = 'sluice:replay';
/** From the reload to the start of the new page. An older note is from a reload that did not happen. */
const MAX_AGE_MS = 60_000;

export interface ReplayMarker {
  /** Of the recording: a session to this place waits for it. */
  url: string;
  protocol: string;
  end: ReplayEnd;
  overlay: boolean;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** False with no storage, for example in a sandboxed page. */
export function writeReplayMarker(store: () => Store, marker: ReplayMarker, now: number): boolean {
  try {
    store().setItem(KEY, JSON.stringify({ ...marker, at: now }));
    return true;
  } catch {
    return false;
  }
}

/** Leaves the note for the script that takes it. */
export function hasReplayMarker(store: () => Store): boolean {
  try {
    return store().getItem(KEY) !== null;
  } catch {
    return false;
  }
}

/** Reads the note once: the next reload is live. */
export function takeReplayMarker(store: () => Store, now: number): ReplayMarker | null {
  try {
    const text = store().getItem(KEY);
    if (text === null) return null;
    store().removeItem(KEY);
    const { url, protocol, end, overlay, at } = JSON.parse(text) as Record<string, unknown>;
    if (typeof at !== 'number' || at > now || now - at > MAX_AGE_MS) return null;
    if (typeof url !== 'string' || typeof protocol !== 'string' || typeof overlay !== 'boolean') return null;
    if (end !== 'hold' && end !== 'loop' && end !== 'live') return null;
    return { url, protocol, end, overlay };
  } catch {
    return null;
  }
}
