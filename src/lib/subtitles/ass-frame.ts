/** One libass image as JASSUB's `rawRender` returns it (`bitmap` = its address in the wasm heap). */
export interface AssImage {
  w: number;
  h: number;
  dst_x: number;
  dst_y: number;
  stride: number;
  color: number;
  bitmap: number;
}

/**
 * Identifies a rendered frame: equal keys of consecutive frames mean the same picture. libass keeps
 * the previous frame's bitmaps alive while it renders the next one, so a new bitmap never takes the
 * address of one it replaces (libass's own change detection compares the same fields).
 */
export const assFrameKey = (images: readonly AssImage[]): string =>
  images
    .map((i) => `${i.bitmap},${i.w},${i.h},${i.stride},${i.dst_x},${i.dst_y},${i.color}`)
    .join(';');
