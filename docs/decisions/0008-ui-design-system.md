# 0008 — UI: dark icon-first design system, every player control inside the player

Date: 2026-10-19 · Status: accepted (implementation pending) · Extends 0004 (fullscreen, ASS overlay)

## Context

The first UI was a page of form controls: native `<video controls>`, then selects, text buttons and
panels below the video. The owner asked for a modern redesign: everything that belongs to playback
inside the player, as little text as possible, icons first, intuitive on phones. Outside the player
only the link input, the relay and help remain.

## Decision

- **Dark only.** One theme, tokens in `src/styles/tokens.css` (colour, type, space, radius,
  elevation, motion, player layers). Components use the custom properties, never literal colours.
  Text tokens keep at least 4.5:1 against the background. System fonts only, no web fonts.
- **Icons: Lucide, through `@lucide/svelte`** (ISC licence, Svelte 5 components). Import each icon
  from its own module, `import Play from '@lucide/svelte/icons/play'`, so the bundle only carries
  the icons in use. No icon font, sprite or CDN. Icons draw with `currentColor` at `--icon` (20 px),
  stroke 2.
- **Icon-only buttons** always have an `aria-label` and our own tooltip (label plus its shortcut
  key). We don't use `title`: native tooltips lag, look foreign and doubled ours. Text appears only
  where an icon can't carry the meaning: state and error messages, track and file names, menu rows
  in the phone sheet, dialogs.
- **Our control layer on every platform**, iOS included. It overlays the picture in windowed and in
  fullscreen mode and hides with the cursor after the last activity while playing: 5 s windowed,
  1 s in fullscreen (3 s after a touch), at once when the pointer leaves (`auto-hide.ts`). It stays while paused, loading, a menu is open or the pointer is on a control.
  Fullscreen keeps the ADR 0004 split: the player container where it can go fullscreen (the ASS
  canvas stays over the picture), `webkitEnterFullscreen` on the bare `<video>` on iPhone (native
  fullscreen UI, text subtitles), no fullscreen button where neither exists.
- **Fullscreen layout.** In container fullscreen the `<video>` is absolutely positioned over the
  whole screen element (`inset: 0`, 100 % × 100 %) and `object-fit: contain` letterboxes the picture
  in it. Nothing else in the screen is in flow, so the controls hiding, menus or subtitles can't move
  it, and the ASS canvas (placed by JASSUB from the video's box) stays on it. While fullscreen, the
  viewport meta carries `viewport-fit=cover` (`coverViewport`, `viewport-fit.ts`; restored on exit,
  so the windowed page is unchanged). iPad Safari otherwise lays the page out inside the window's
  safe area, which changes when the status bar and Safari's fullscreen overlay hide a few seconds
  in: WebKit resizes the page and the picture jumps (WebKit bug 267468, fixed only for some cases).
  With `cover` the page keeps the whole screen and the safe area reaches CSS only as `env()`: the
  title strip and control bar pad by `env(safe-area-inset-*)`, the picture never does.
- **Touch gestures on the picture** (touch and pen; the mouse keeps click = play/pause): a tap
  toggles the controls, a double-tap on the left/right third seeks ∓5 s in doubling streaks
  (`touch-seek.ts`), and **press and hold** on a side (`touch-hold.ts`, 450 ms without moving
  10 px) plays at 2× on the right (`playbackRate`, pitch kept; restored on release, a paused video
  pauses again) and rewinds on the left. MSE can't play backwards, so the rewind pauses and seeks
  back 2 s per second held, one seek at a time (the next only once the last is done, so slow seeks
  make longer steps), down to 0; the release plays on if it was playing. A hold is never a tap: a
  first side tap still down when the double-tap window ends acts on release, and a hold drops it.
  The middle third has no hold. An overlay on the held side reads "2×" with ⏪/⏩ while held. The
  screen suppresses the iOS long-press callout and selection; `contextmenu` from a touch on the
  video is prevented.
- **Menus are panels inside the player's screen container**, positioned by us above the control
  bar. Not the Popover API or CSS anchor positioning: the screen element is what goes fullscreen,
  so anything outside it disappears there, and anchor positioning is not in every browser we
  support. When the screen is too short for a panel (a phone in portrait, not fullscreen), the same
  menu opens as a bottom sheet (`<dialog>` at the bottom of the page). Page dialogs (relay, help)
  opened from inside the player leave fullscreen first.
- **States are shown in the player**: loading, no peers, errors and notices are cards, toasts or
  the spinner over the video, not text below it. Every state keeps its `PlaybackErrorCode`. The
  long copy in `errors.ts` stays available inside the card; a short title per code leads it.

## Consequences

- One look for Chrome, Firefox and WebKit, but we own keyboard, focus and touch behaviour that
  native controls gave us for free. Volume can't be set from script on iOS, so phones show mute only.
- Firefox can't move native text cues (`::-webkit-media-text-track-container`), so while the
  control bar shows it can cover the lowest subtitle line there. It hides after 5 s of playback
  (1 s in fullscreen).
