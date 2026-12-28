// The calls that led to a write or to a new stream, from the text that the page sent (ADR-67). It is page data.

export interface StackCall {
  /** The name of the function. Empty at the top level of a script. */
  name: string;
  /** Null when the call has no place in a file, such as a built-in function. */
  place: { url: string; line: number; column: number } | null;
  /** What to show for the place: the file name with its line and column, or the text as it came. */
  label: string;
}

const NAMED = /^(.*?) \((.*)\)$/;
const PLACE = /^(.+):(\d{1,9}):(\d{1,9})$/;

/** Only what DevTools can have as a source. */
const canOpen = (url: string): boolean => /^(https?:\/\/|blob:https?:\/\/)/.test(url) && !/\s/.test(url);

const fileName = (url: string): string => {
  const path = url.replace(/[?#].*$/, '');
  return path.slice(path.lastIndexOf('/') + 1) || path;
};

export function parseStack(text: string): StackCall[] {
  return text.split('\n').flatMap((line): StackCall[] => {
    const call = line.trim().replace(/^at /, '');
    if (!call) return [];
    const named = NAMED.exec(call);
    const name = named?.[1] ?? '';
    const where = named?.[2] ?? call.replace(/^async /, '');
    const [, url, row, column] = PLACE.exec(where) ?? [];
    if (url === undefined || !canOpen(url) || Number(row) < 1 || Number(column) < 1) return [{ name, place: null, label: where }];
    return [{ name, place: { url, line: Number(row), column: Number(column) }, label: `${fileName(url)}:${row}:${column}` }];
  });
}

/** Opens the source in DevTools, which counts lines and columns from 0. A source that DevTools does not know stays closed. */
export function openSource({ url, line, column }: NonNullable<StackCall['place']>): void {
  chrome.devtools.panels.openResource(url, line - 1, column - 1, () => undefined);
}
