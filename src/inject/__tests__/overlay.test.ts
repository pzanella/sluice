import { describe, expect, it } from 'vitest';
import { createOverlay } from '../overlay';

/** The box with a fake document. `lines` gives its text after the head. */
function box() {
  const made: { textContent: string }[] = [];
  const doc = {
    documentElement: { append: () => undefined },
    createElement: () => {
      const element = { style: {}, textContent: '', attachShadow: () => ({ append: () => undefined }), remove: () => undefined };
      made.push(element);
      return element;
    },
  };
  const overlay = createOverlay(doc as unknown as Document, (run) => run());
  if (!overlay) throw new Error('no box');
  return { overlay, lines: () => (made[1]?.textContent ?? '').split('\n').slice(1) };
}

describe('the box on the page during a replay', () => {
  it('has one line for a track with no name, with its alias (#45)', () => {
    const { overlay, lines } = box();
    overlay.note({ trackAlias: 1, group: 700, object: 0, key: true });
    overlay.note({ trackAlias: 1, group: 701, object: 3 });
    overlay.note({ trackAlias: 2, group: 701, object: 0 });
    expect(lines()).toEqual(['alias 1  group 701  frame 3', 'alias 2  group 701  frame 0']);
  });

  it('keeps room for new tracks after many groups of a track with no name', () => {
    const { overlay, lines } = box();
    for (let group = 0; group < 50; group++) overlay.note({ trackAlias: 1, group, object: 0 });
    overlay.note({ track: 'video', trackAlias: 2, group: 1, object: 0 });
    expect(lines()).toEqual(['alias 1  group 49  frame 0', 'video  group 1  frame 0']);
  });

  it('shows the request ID of a fetch stream', () => {
    const { overlay, lines } = box();
    overlay.note({ trackAlias: 4, fetch: 4, group: 0, object: 0 });
    expect(lines()).toEqual(['fetch 4  group 0  frame 0']);
  });

  it('a track that gets its name late has only the line with its name', () => {
    const { overlay, lines } = box();
    overlay.note({ trackAlias: 1, group: 5, object: 0 });
    // Same number, but a request ID: another track.
    overlay.note({ track: 'catalog', trackAlias: 1, fetch: 1, group: 0, object: 0 });
    expect(lines()).toHaveLength(2);
    overlay.note({ track: 'video', trackAlias: 1, group: 5, object: 1 });
    expect(lines()).toEqual(['catalog  group 0  frame 0', 'video  group 5  frame 1']);
  });
});
