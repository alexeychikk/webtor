import { describe, expect, it } from 'vitest';
import { assFrameKey, type AssImage } from './ass-frame';

const glyph: AssImage = {
  w: 240,
  h: 38,
  dst_x: 368,
  dst_y: 481,
  stride: 240,
  color: 0,
  bitmap: 21788688,
};
const shadow: AssImage = { ...glyph, bitmap: 21798928, color: 100 };

describe('assFrameKey', () => {
  it('is the same for the same images', () => {
    expect(assFrameKey([shadow, glyph])).toBe(assFrameKey([{ ...shadow }, { ...glyph }]));
  });

  it('changes with any field of any image', () => {
    const key = assFrameKey([shadow, glyph]);
    for (const field of Object.keys(glyph) as (keyof AssImage)[]) {
      expect(assFrameKey([shadow, { ...glyph, [field]: glyph[field] + 1 }])).not.toBe(key);
    }
  });

  it('changes with the order and number of images', () => {
    expect(assFrameKey([glyph, shadow])).not.toBe(assFrameKey([shadow, glyph]));
    expect(assFrameKey([shadow])).not.toBe(assFrameKey([shadow, glyph]));
  });

  it('tells an empty frame from any drawn one', () => {
    expect(assFrameKey([])).toBe('');
    expect(assFrameKey([glyph])).not.toBe('');
  });
});
