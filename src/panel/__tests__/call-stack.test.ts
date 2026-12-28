import { afterEach, describe, expect, it, vi } from 'vitest';
import { openSource, parseStack } from '../call-stack';

afterEach(() => vi.unstubAllGlobals());

describe('call stack in the panel (ADR-67)', () => {
  it('reads the shapes of a stack line', () => {
    const text = [
      'at subscribe (https://site.test/js/player.js?v=2:10:5)',
      'at async Player.start (https://site.test/js/player.js:20:7)',
      'at https://site.test/:3:1',
      'at async https://site.test/app.js:4:2',
      'at Array.forEach (<anonymous>)',
      'at eval (eval at run (https://site.test/a.js:1:2), <anonymous>:3:4)',
    ].join('\n');
    expect(parseStack(text).map(({ name, label, place }) => [name, label, place?.line ?? null])).toEqual([
      ['subscribe', 'player.js:10:5', 10],
      ['async Player.start', 'player.js:20:7', 20],
      ['', 'https://site.test/:3:1', 3],
      ['', 'app.js:4:2', 4],
      ['Array.forEach', '<anonymous>', null],
      ['eval', 'eval at run (https://site.test/a.js:1:2), <anonymous>:3:4', null],
    ]);
  });

  it('gives no place to open for a URL that is not a page source', () => {
    for (const url of ['javascript:alert(1)', 'file:///etc/hosts', 'chrome://settings', 'chrome-extension://abc/x.js', 'data:text/javascript,1', 'blob:null/1']) {
      expect(parseStack(`at f (${url}:1:1)`)[0]?.place).toBeNull();
    }
    expect(parseStack('at f (blob:https://site.test/1-2:1:1)')[0]?.place?.url).toBe('blob:https://site.test/1-2');
  });

  it('opens a place with lines and columns from 0', () => {
    const openResource = vi.fn();
    vi.stubGlobal('chrome', { devtools: { panels: { openResource } } });
    openSource({ url: 'https://site.test/a.js', line: 10, column: 5 });
    expect(openResource).toHaveBeenCalledWith('https://site.test/a.js', 9, 4, expect.any(Function));
  });
});
