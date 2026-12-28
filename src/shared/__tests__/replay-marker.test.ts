import { describe, expect, it } from 'vitest';
import { hasReplayMarker, takeReplayMarker, writeReplayMarker, type ReplayMarker } from '../replay-marker';

const marker: ReplayMarker = { url: 'https://r.test/moq', protocol: 'moq-lite-04', end: 'hold', overlay: true };

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

describe('replay marker', () => {
  it('is read once', () => {
    const store = storage();
    expect(hasReplayMarker(() => store)).toBe(false);
    expect(writeReplayMarker(() => store, marker, 1000)).toBe(true);
    expect(hasReplayMarker(() => store)).toBe(true);
    expect(takeReplayMarker(() => store, 2000)).toEqual(marker);
    expect(takeReplayMarker(() => store, 2000)).toBeNull();
  });

  it('is dropped when it is old, or from the future', () => {
    for (const now of [62_000, 999]) {
      const store = storage();
      writeReplayMarker(() => store, marker, 1000);
      expect(takeReplayMarker(() => store, now)).toBeNull();
      expect(store.values.size).toBe(0);
    }
  });

  it.each(['', '{', 'null', '1', '{}', JSON.stringify({ ...marker, at: 1, end: 'x' }), JSON.stringify({ ...marker, at: 1, url: 7 })])('says nothing for %j', (text) => {
    const store = storage();
    store.setItem('sluice:replay', text);
    expect(takeReplayMarker(() => store, 2)).toBeNull();
  });

  it('does not throw with no storage', () => {
    const none = (): never => {
      throw new DOMException('no storage', 'SecurityError');
    };
    expect(writeReplayMarker(none, marker, 1)).toBe(false);
    expect(hasReplayMarker(none)).toBe(false);
    expect(takeReplayMarker(none, 1)).toBeNull();
  });
});
