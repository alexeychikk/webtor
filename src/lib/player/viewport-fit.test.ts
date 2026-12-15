import { describe, expect, it } from 'vitest';
import { withViewportFit } from './viewport-fit';

describe('withViewportFit', () => {
  const page = 'width=device-width, initial-scale=1.0';

  it('adds viewport-fit=cover', () => {
    expect(withViewportFit(page, 'cover')).toBe(
      'width=device-width, initial-scale=1.0, viewport-fit=cover',
    );
  });

  it('replaces an existing viewport-fit instead of adding a second one', () => {
    expect(withViewportFit('width=device-width,viewport-fit=auto', 'cover')).toBe(
      'width=device-width, viewport-fit=cover',
    );
  });

  it('removes viewport-fit for null', () => {
    expect(withViewportFit(`${page}, Viewport-Fit = cover`, null)).toBe(page);
  });

  it('copes with an empty content', () => {
    expect(withViewportFit('', 'cover')).toBe('viewport-fit=cover');
  });
});
