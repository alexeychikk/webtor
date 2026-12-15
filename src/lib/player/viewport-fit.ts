/**
 * `viewport-fit=cover` while the player is fullscreen (docs/decisions/0008 "Fullscreen layout").
 * Without it, iPad Safari lays the page out inside the window's safe area, and that area changes
 * when the status bar and Safari's fullscreen overlay hide a few seconds in: the page is resized and
 * the picture moves. With `cover` the page keeps the whole screen; the safe area reaches CSS only as
 * `env()`.
 */

/** The viewport meta `content` with `viewport-fit` set to `fit` (replacing any it had). */
export function withViewportFit(content: string, fit: 'cover'): string {
  const parts = content
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '' && keyOf(part) !== 'viewport-fit');
  parts.push(`viewport-fit=${fit}`);
  return parts.join(', ');
}

function keyOf(part: string): string {
  return (part.split('=')[0] ?? '').trim().toLowerCase();
}

/** Sets `viewport-fit=cover` on the page's viewport meta; the returned function restores it. */
export function coverViewport(doc: Document = document): () => void {
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!meta) return () => {};
  const original = meta.content;
  meta.content = withViewportFit(original, 'cover');
  return () => {
    meta.content = original;
  };
}
