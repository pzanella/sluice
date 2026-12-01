import { describe, expect, it } from 'vitest';
import { panelTitle } from '../panel-title';

describe('DevTools tab name', () => {
  it('says DEV for a package loaded from dist/', () => {
    expect(panelTitle({})).toBe('Sluice DEV');
  });

  it('is plain for a package from the store', () => {
    expect(panelTitle({ update_url: 'https://example.test/update' })).toBe('Sluice');
  });
});
