import { describe, expect, it } from 'vitest';
import { panelTitle } from '../panel-title';

describe('DevTools tab name', () => {
  it('says LOCAL for a package loaded from dist/', () => {
    expect(panelTitle({})).toBe('Sluice LOCAL');
  });

  it('is plain for a package from the store', () => {
    expect(panelTitle({ update_url: 'https://example.test/update' })).toBe('Sluice');
  });
});
