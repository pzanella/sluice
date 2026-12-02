// Sessions and players that are not active now: one short line each, in a closed list, so the view shows first what runs.
// A line opens to the full card. All text comes from the page, so it is only shown as text.
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { formatTime as clock } from './format';
import type { SessionRow } from './store';

export type EarlierKind = 'live' | 'replay' | 'file' | 'player';

export interface EarlierItem {
  key: string;
  title: string;
  kind: EarlierKind;
  /** Ms since 1970. Undefined when the panel did not see it. */
  openedAt?: number | undefined;
  closedAt?: number | undefined;
  render: () => ComponentChildren;
}


function length(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

/** `12:03:10 → 12:03:31, 21 s`, or the part that is known. */
export function span(openedAt: number | undefined, closedAt: number | undefined): string {
  if (openedAt !== undefined && closedAt !== undefined) return `${clock(openedAt)} → ${clock(closedAt)}, ${length(closedAt - openedAt)}`;
  if (closedAt !== undefined) return `ended ${clock(closedAt)}`;
  if (openedAt !== undefined) return `from ${clock(openedAt)}`;
  return '';
}

/** A session that closed this recently still shows in full: its last events say why it closed. */
export const RECENT_CLOSE_MS = 30_000;

/** Open, or closed a short time ago. */
export const isRecent = (session: SessionRow, now: number): boolean => session.closed === null || session.closedAt === undefined || now - session.closedAt < RECENT_CLOSE_MS;

/** What a session was: a replay, a file that was opened, or the real connection. */
export const sessionKind = (session: SessionRow): EarlierKind => (session.documentId.startsWith('moqtrace-') ? 'file' : session.replay ? 'replay' : 'live');

/** One line. Its card is drawn only while the line is open: the view draws again each second. */
function EarlierRow({ item, startOpen }: { item: EarlierItem; startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen);
  return (
    <li>
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>
          <span class="earlier-title">{item.title}</span>
          <span class="chip">{item.kind}</span>
          <span class="earlier-span">{span(item.openedAt, item.closedAt)}</span>
        </summary>
        {open ? <div class="earlier-body">{item.render()}</div> : null}
      </details>
    </li>
  );
}

/** `openFirst`: with nothing active, the newest line starts open, so a file just opened or a replay just ended shows at once. */
export function EarlierList({ items, label, openFirst }: { items: EarlierItem[]; label: string; openFirst: boolean }) {
  const [open, setOpen] = useState(openFirst);
  const newest = items[0]?.key;
  // A new newest line with nothing active (a file just opened) opens the list, also when it was drawn before.
  useEffect(() => {
    if (openFirst) setOpen(true);
  }, [openFirst, newest]);
  if (items.length === 0) return null;
  return (
    <details class="earlier" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {label} ({items.length})
      </summary>
      {open ? (
        <ul>
          {items.map((item, index) => (
            <EarlierRow key={item.key} item={item} startOpen={openFirst && index === 0} />
          ))}
        </ul>
      ) : null}
    </details>
  );
}
