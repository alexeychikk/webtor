# webtor

Stream torrents in the browser with **no backend**: paste a magnet → the video plays, with audio-track
and subtitle selection. Everything runs in the tab: WebTorrent (WebRTC peers) → Mediabunny (demux,
remux, audio transcode) → MSE `<video>`. Static site on GitHub Pages.

## Hard limits (say them plainly in UI and docs)

- **Peers must speak WebRTC.** Browsers can't reach TCP/UDP peers, DHT or UDP trackers. Most public
  torrents have zero WebRTC peers and will not start. Web seeds (`ws=`) and `xs=` .torrent URLs
  help. See `docs/decisions/0002-torrent-engine.md`. The opt-in way past this is **`webtor-relay`**
  (`relay/`, Go), a BitTorrent client the user runs themselves. The app uses it as an `xs=` source
  and a web seed (`docs/decisions/0006-regular-peers-relay.md`). The team runs no public relay.
- **Video is never transcoded.** HEVC and 10-bit H.264 play only where the browser decodes them.
  Audio the browser can't play (AC-3, E-AC-3, DTS, Vorbis…) is transcoded in-browser to Opus/AAC.
  TrueHD and bitmap subtitles (PGS) are unsupported.
- **HDR passes through, untouched.** HDR10/HLG (HEVC, AV1, VP9.2) keep their colour tags in the remux and
  show as HDR where the browser does (Chrome/Edge on Windows with HDR on and a HEVC GPU decoder, Firefox ≥ 153,
  Safari). The stats panel shows an HDR10/HLG chip; on an SDR display (`(dynamic-range: high)` false)
  the toast `hdr-sdr-display` says it plays tone-mapped. Dolby Vision itself never shows: profile 7/8.x
  plays its HDR10/HLG base (toast `dolby-vision-base-layer`); profile 5, compatibility id 0 and MP4
  `dvh1`/`dvhe` are refused (`dolby-vision-unsupported`). See `docs/decisions/0010-hdr-video.md`.

## Stack

Vite 8 · Svelte 5 (runes) · TypeScript 6 (not 7: svelte-check) · pnpm 12 · Vitest 5 ·
Playwright 1.64 (Chromium). SPA without SvelteKit. Relay: Go (version in `mise.toml`) +
anacrolix/torrent. Decisions: `docs/decisions/` (0001 stack & hosting, 0002 torrent engine, 0003
media pipeline, 0004 subtitles, 0005 manual CI & release, 0006 regular-peers relay, 0007 AVI
playback: own demuxer on Mediabunny internals, relay-side video conversion with ffmpeg, 0008 UI
design system: dark, Lucide icons, every player control inside the player, 0009 per-video watch
state: remembered tracks and resume, 0010 HDR video: what the remux keeps, where it shows, 0011
watch history: on the watch entry, .torrent bytes in IndexedDB, 0012 piece storage: a bounded window
around the playhead, in memory, 0013
optional VPN in the relay: userspace WireGuard, own token).

## Commands

```sh
pnpm install
pnpm dev            # http://localhost:5173
pnpm check          # svelte-check (types, Svelte)
pnpm test           # vitest unit tests (src/**/*.test.ts)
pnpm test:e2e       # playwright: builds, serves on :4173, starts e2e fixture server (:9000, :8000)
                    #   and the relay stack (:9100, relay :7882; needs Go, first build is slow).
                    #   Projects: chromium runs every spec; firefox runs smoke.spec.ts, webkit smoke + seek-end + seek-tail + start-stress
                    #   + piece-window + seek-downloaded + seek-quick + touch-hold + background + seek-stress + perf
                    #   + fullscreen-layout
                    #   (`--project=chromium` to skip them; `playwright install firefox webkit` once)
pnpm format         # prettier (CI runs format:check)
pnpm build          # → dist/
pnpm run deploy:pages      # build main and publish dist/ to gh-pages (scripts/deploy-pages.sh)
scripts/release-relay.sh <version> [all|binaries|image|build]   # relay release, see below
scripts/make-fixtures.sh   # regenerate e2e/fixtures/sample.mkv (needs ffmpeg)
scripts/make-perf-fixture.sh   # e2e/fixtures/perf-1080p.mkv (gitignored, ~80 MB; e2e/perf.spec.ts skips without it)
node scripts/make-dv-fixtures.mjs   # dolby-vision-p5/p8.mkv from short-audio/sample.mkv (make-fixtures.sh runs it)
node scripts/make-icons.mjs   # public/favicon-32.png + apple-touch-icon.png from public/favicon.svg (Playwright)
scripts/deploy-relay-oci.sh [--destroy] [--dry-run | --print-cloud-init]   # relay on Oracle Cloud, see below
cd relay && go test ./...  # relay checks: gofmt -l . && go vet ./... && go test ./...  (relay/CLAUDE.md)
```

## Checks and release: local only, no GitHub Actions

By the owner's decision CI is **manual-only** (`.github/workflows/ci.yml` has just
`workflow_dispatch`; never add `push`/`pull_request`/`schedule` back, never trigger or wait on runs).
`main` has no required status checks. See `docs/decisions/0005-manual-ci-and-release.md`.

- **Before review / in QA**, run locally: `pnpm format:check && pnpm check && pnpm test && pnpm build`,
  plus `pnpm test:e2e` (always in QA; for the developer when playback or UI changed).
- **Release:** merge the PR, then from an up-to-date, clean `main` (`git checkout main && git pull`)
  run `pnpm run deploy:pages`. It refuses a dirty tree, a branch other than `main` or a `main` that
  differs from `origin/main`; runs `pnpm install --frozen-lockfile && pnpm build`; adds
  `dist/.nojekyll`; and force-pushes `dist/` as one parentless commit (`deploy: <sha>`) to
  `origin gh-pages`, which GitHub Pages serves at https://alexeychikk.github.io/webtor/. It builds the
  commit with a temporary index, so `main`, the index and the working tree are never touched.

**The one exception: `.github/workflows/deploy-relay-oci.yml`** (`workflow_dispatch` only, input
`action` = deploy|destroy). The owner runs it by hand to deploy webtor-relay to their Oracle Cloud
Always Free account with credentials held in repository secrets, which agents can't read. Agents
never trigger, re-run or watch it, and never add another trigger.

## Relay on Oracle Cloud (`scripts/deploy-relay-oci.sh`)

OCI CLI only (HTTPS, no SSH: the sandbox reaches TCP 80/443 only). Inputs are env vars named like
the repo secrets (script header, `relay/README.md` "Oracle Cloud in one click"). Everything it creates
is named `webtor-relay` and tagged `managed-by=webtor-relay`; lookups use both, so re-runs reuse and
`--destroy` deletes only those. The VM is configured by cloud-init rendered from
`scripts/deploy-relay-oci/` (`setup.sh` → `/usr/local/sbin/webtor-relay-setup`, run on every boot by
`webtor-relay-setup.service`: iptables, `<ip>.sslip.io` host, Caddyfile, latest release checked
against `SHA256SUMS`; `webtor-relay.service`). A re-run reboots the VM, which updates the relay.
User-data can't change after launch: the `config` tag (hash of user-data + SSH key) tells a re-run
when only destroy + deploy applies new settings. Shapes, fastest free first: A1.Flex
`RELAY_OCPUS` (default 2; 1 Gbit/s per OCPU), then the 50 Mbit/s E2.1.Micro, or with
`RELAY_ALLOW_PAID=1` the paid E4/E5.Flex (cost logged first) instead. Anything billed needs that flag.
`--upgrade` launches a faster VM next to a slower one (or one of the same speed when the `config` tag
changed, e.g. for the optional `RELAY_VPN_TOKEN`: VPN on, 51820/udp open), moves the reserved public IP (`webtor-relay`,
keeps the URL) to it once it answers, reboots it, then terminates the old one; any failure keeps the
old VM. A fresh VM whose setup doesn't answer in time is kept (summary printed, exit 1) and
tagged `reserved-ip=want`: the next run moves the free reserved IP to it (`claim_reserved_ip`). Never print `RELAY_TOKEN` or `RELAY_VPN_TOKEN`: output masks
them as `<RELAY_TOKEN>`/`<RELAY_VPN_TOKEN>`, and URLs holding it go to curl via `-K -`, not argv. Checks without credentials:
`shellcheck scripts/deploy-relay-oci.sh scripts/deploy-relay-oci/setup.sh`, `--dry-run` (stand-in
responses; `DRY_RUN_NO_A1=1` simulates "Out of host capacity", `DRY_RUN_EXISTING_SHAPE`/`_OCPUS`
an existing VM, `DRY_RUN_EXISTING_RESERVED=1` it holding the reserved IP, `DRY_RUN_NO_RESERVED_IP=1`
no reserved IP, `DRY_RUN_FAIL_MOVE=1` a failing reserved-IP move, `DRY_RUN_FAIL_WAIT=1` a failing state read of the booting new VM: the upgrade rolls back;
`DRY_RUN_NO_ANSWER=1` a relay that doesn't answer in time, `DRY_RUN_EXISTING_RESERVED=free` a VM still waiting for the reserved IP,
`DRY_RUN_TERMINATE=slow|stuck|ignored|rejected` a termination that is slow, never ends, doesn't take or that the CLI refuses,
`DRY_RUN_EXISTING_STATE=TERMINATING`, `DRY_RUN_WAIT_TIMEOUT=1` delete waits timing out). An upgrade
that fails after the launch (an EXIT trap) terminates the new VM and gives the reserved IP back;
call `bring_up` plainly (it reports `UP`), as bash drops `set -e` in a function used in a condition.
Terminations poll the instance's state (`terminate_instance`: TERMINATED or 404 = gone, one more
request if it isn't TERMINATING after a minute, the work request's errors logged; returns 2 when it is
still TERMINATING at `TERMINATE_WAIT_SECONDS`): oci-cli 3.95.0's `instance terminate --wait-for-state`
takes work-request states only. `oci_` logs a usage error (exit 2, printed on stdout) and returns 64
for it, so exit 2 from `oci_` always means a `--wait-for-state` timed out (the request was accepted).
`destroy` and `deploy` wait for our VMs still TERMINATING. More checks: `scripts/deploy-relay-oci.test.sh` (dry-run assertions, e.g. the storage check:
`DRY_RUN_USED_GB=<n>[,<n>…]` = unattached volumes next to the old VM's own 50 GB boot volume; an
upgrade is judged on the total after it terminates the old VM, every counted volume is logged with its
attachment; with `oci` on PATH it also runs every dry-run call through that CLI to catch options it
rejects: `pipx install oci-cli==<the workflow's version>`), `--print-cloud-init` piped to
`cloud-init schema -c` (cloud-init from its git checkout works), and `actionlint` on the workflow.

## Relay release (manual, no GitHub Actions)

`webtor-relay` (`relay/`) is versioned on its own: tags `relay-v<semver>`. From a clean, pushed
`main`, run `scripts/release-relay.sh <version>`. It builds the web app and embeds it
(`relay/internal/webapp/dist`, placeholder restored on exit), cross-compiles `CGO_ENABLED=0`
binaries for linux/darwin amd64+arm64 and windows/amd64 into `relay/dist/` with the version in
`-ldflags` (checked with `-version`), writes `SHA256SUMS`, and runs `gh release create
relay-v<version> --latest`. Asset names carry no version, so `releases/latest/download/<name>` links
(relay README, the app's relay dialog → `releases/latest`) stay valid. Relay releases must stay the
repository's only "latest" releases. It then pushes the base
`ghcr.io/alexeychikk/webtor-relay-base:<ffmpeg version>` (distroless + the static ffmpeg pinned in
`scripts/relay-ffmpeg.sh`, one layer per arch, joined with `crane`) and, on it,
`ghcr.io/alexeychikk/webtor-relay:<version>` and `:latest` (linux amd64+arm64) with `ko`
(`relay/.ko.yaml`; no Docker daemon), then smoke-tests the exported image (`transcode.available`).
`scripts/release-relay.sh <version> image --dry-run` does all that against a throwaway loopback
registry (no login). `relay/Dockerfile` builds the same image with Docker (context: repository
root). ffmpeg is GPL: it ships as a separate executable with `/licenses/ffmpeg/`, never in the
release binaries. Container builds set `main.defaultListen` (`0.0.0.0:7881`) and
`main.defaultDataDir` (`/home/nonroot/webtor-relay`) via `-ldflags`; keep the two in step. The image
push needs a token that can write packages (`ko login ghcr.io`, which crane reads too); if it fails
after the binaries are out, run the `image` step alone. Re-releasing a version: `gh release delete
relay-v<version> --cleanup-tag` first.

## Layout

```
src/App.svelte                 shell: hero (phase idle: mark, tagline, pill input) → watch (64 px header, player);
                               paste-to-play, page-wide .torrent drop, wordmark = home (stops, clears the hash)
src/styles/tokens.css          design tokens (colour, type, space, radius, motion, player z-layers), ADR 0008
src/lib/torrent/               WebTorrent client, trackers, file classification; memory-store.ts (the only piece store),
                               piece-window.ts (budget, which pieces to evict; ADR 0012)
  files.ts FileList.svelte     video file list (playable / greyed-out unsupported), pick, picker UI
  webtorrent.d.ts              typings for the WebTorrent API subset we use; extend as needed
src/lib/player/                MSE session, Mediabunny conversions, codec decisions
  types.ts                     contracts between torrent layer, pipeline and UI
  errors.ts                    PlaybackError codes + user-facing copy
  mse-player.ts                Input → per-SourceBuffer Conversion → MSE; back-pressure, seek restart
  controller.svelte.ts         torrent → file pick → MsePlayer; phase/stats/notices for the UI
  codecs.ts buffer.ts watchdog.ts   pure decisions (codec copy/transcode, buffer math, no-peers/stalled)
  append.ts                    appendBuffer with back-pressure: QuotaExceededError waits, never fails (ADR 0003)
  codec-extensions.ts          lazy import + register of @mediabunny/ac3, dts, aac-encoder
  downmix.ts                   stereo downmix of every transcode (ITU matrix by channel count, limiter;
                               Mediabunny `process` step, ADR 0003 "Downmix")
  dolby-vision.ts              DV record (MKV `BlockAdditionMapping` dvcC/dvvC via `readMkvHeader().videoTracks`,
                               MP4 `dv*` sample entries) → base-layer toast or refusal (ADR 0010)
  hdr.ts                       HDR format from the colour space (transfer PQ/HLG only), tone-mapped rule (ADR 0010)
  remote-video.ts              relay-converted video (ADR 0007 §2): RemoteVideo, MIME, slow/resume rules
  PlayerControls.svelte        control layer over the picture: scrims, title strip, seek bar (track, downloaded,
                               buffered, played; hover time), play, volume, time, the one fullscreen icon
  PlayerStates.svelte states.ts   in-player states (ADR 0008): error card (Retry, relay CTA),
                               no-peers card (spinner keeps going), toasts (hide with the controls, dismissable);
                               `playerStates`/`errorActions` are the pure rules, titles in `PLAYBACK_ERROR_TITLES`
  PlayerCentre.svelte centre.ts   centre of the picture: play/pause/replay circle, toggle flash, loading/buffering
                               spinner, touch ±5 s (`centreState` is the pure rule)
  media-state.svelte.ts seek.ts   `<video>` state as runes; `downloadedBytes` (piece bitfield → file byte ranges)
  byte-time.ts                 seek bar's downloaded layer in time: byte ranges → element time through the
                               MKV Cues / AVI keyframes / MP4 sample table (mp4-index.ts, Mediabunny internals) /
                               MPEG-TS packet offsets (packet-points.ts: the video track backing's packets'
                               `sequenceNumber`) / learned read points (ADR 0012 "Seek bar")
  avi/                         AVI demuxer (ADR 0007): `createAviFormat` = Mediabunny `InputFormat` subclass
                               on its internal demuxer/track-backing API; riff.ts (hdrl, idx1), h264.ts (POC → PTS),
                               audio.ts (re-framing MP3/AC-3/DTS/PCM/AAC), fourcc.ts (codec names for `video-needs-relay`)
  shortcuts.ts                 keyboard shortcuts (key → action, SHORTCUTS for the help); Player.svelte runs them
  AudioMenu.svelte StatsPanel.svelte MoreMenu.svelte   menu contents (audio-options.ts: option text)
  share-link.svelte.ts         "Copy share link" state (`shareUrl`, idle/copied/failed)
src/lib/ui/IconButton.svelte   icon-only button + our tooltip (400 ms hover / focus-visible, kbd chip, clamped
                               to `[data-tooltip-bounds]`, hidden with the controls); tooltip-context.ts
  page-dialog.ts               `showPageDialog`: leave fullscreen, then `showModal()` (help, relay dialogs)
  menu.ts Menu.svelte          player menus: panel (inside the screen) or bottom sheet, listbox keys
src/lib/history/               watch history (ADR 0011): history.ts (pure: list, remove/undo, clear, row text,
                               `boundedMagnet`, `torrentFilesToEvict`), torrent-files.ts (IndexedDB .torrent bytes),
                               history-dialog.svelte.ts (open state), HistoryDialog.svelte (panel / sheet)
src/lib/help/WhyDialog.svelte  "Why won't my torrent play?" (WebRTC-only peers, WebTorrent Desktop, relay;
                               last section: keyboard shortcuts, opened scrolled there by `?`);
                               open state in help-dialog.svelte.ts (header button, no-peers/stalled notices)
  fullscreen.ts                capabilities (styled ASS, container/video fullscreen), fullscreen method,
                               `controlsFor` (always `own` now: no native controls anywhere),
                               ASS styled-vs-text decision; prefixed Fullscreen API glue
src/lib/subtitles/             subtitle sources, parsers and rendering (ADR 0004)
  manager.svelte.ts            selector state; one TextTrack of VTTCues per source; default pick;
                               ASS/SSA → AssOverlay when `assRenderMode` is styled, else its text track
  ass-overlay.ts               JASSUB glue: lazy import, canvas after the <video>, fonts, processChunk
  ass-worker.ts ass-frame.ts   JASSUB's worker, patched to skip frames whose images didn't change (ADR 0004 "Redraws")
  srt.ts vtt.ts ass.ts         own parsers → SubtitleCue (ass.ts: plain-text fallback of ASS/SSA)
  encoding.ts language.ts tracks.ts   BOM/UTF-8/1251/1252 decode, filename language, default rule
  mkv/                         embedded MKV/WebM subtitles: EBML reader (header, Cues, Attachments),
                               cluster scanner, embedded.ts (selector entries + scan ~30 s ahead of the playhead)
src/lib/vpn/                   the relay's VPN (ADR 0013): vpn.ts (pure: URL, parsing, texts), vpn-client.ts,
                               vpn-settings.svelte.ts (`webtor:vpn-token`), VpnDialog.svelte (token → config file / QR)
src/lib/torrent/relay.ts       webtor-relay contract: URL check, endpoints, error mapping, stats merge
  relay-client.ts              fetch glue (metainfo, /v1/info, /stats, /v1/diagnostics); relay-settings.svelte.ts
  RelayDialog.svelte           settings dialog (setup steps, Test, privacy copy)
relay/                         Go module: cmd/webtor-relay, cmd/tcp-seeder (test seeder), internal/relay,
                               internal/vpn (optional WireGuard VPN)
e2e/                           Playwright specs; e2e/support/fixture-server.mjs; e2e/fixtures/
docs/decisions/                ADRs
```

## Conventions

- **UI (ADR 0008).** Dark only; style with the `src/styles/tokens.css` custom properties, never
  literal colours. Icons are Lucide, one module per icon (`@lucide/svelte/icons/<name>`). Every
  icon-only button has an `aria-label` and our tooltip (label + shortcut), no `title`. Player
  controls, menus and states live inside the screen container, so they also work in fullscreen.
- Svelte 5 runes only (`$state`, `$derived`, `$effect`, `$props`); shared reactive state in
  `*.svelte.ts` modules, no Svelte 4 stores. Components in PascalCase, modules in kebab-case.
- Import WebTorrent as `import WebTorrent from 'webtorrent/dist/webtorrent.min.js'` (prebuilt browser
  ESM; no Node polyfills). Never import `webtorrent` bare in browser code. **WebTorrent is pinned
  exactly** (no `^`): `request-cancel.ts` patches its internals (`WebConn.httpRequest` starting its
  fetch synchronously, the bundle's captured `self.fetch`, `Wire.requests`/`cancel`, `_selections`).
  An upgrade re-checks those internals and keeps `e2e/switch-file.spec.ts` green.
- **JASSUB is pinned exactly** (no `^`): `ass-worker.ts` replaces `ASSRenderer._draw` and wraps
  `_resizeCanvas`/`_setColorSpace`. An upgrade re-checks them (and whether JASSUB skips unchanged
  frames itself by then) and keeps `e2e/ass.spec.ts` and the ASS case of `e2e/perf.spec.ts` green.
- **Mediabunny is pinned exactly** (`mediabunny`, `@mediabunny/*` at the same version, no `^`): the AVI
  demuxer implements internals. Upgrade all together and keep `src/lib/player/avi/demuxer.test.ts` green.
- AVI scope: H.264 video (non-H.264 → `video-needs-relay`, naming the format). Indexes (`avi/index.ts`):
  OpenDML `indx` → `ix##` (any number of `RIFF AVIX`) wins over `idx1`; each `ix##` loads lazily, in
  order, when reads or seeks reach it. No usable index (no `AVIF_HASINDEX`/`idx1`, entries outside
  `movi`, truncated file) → `movi` scan while playing, notice `avi-no-index`, `MsePlayer` clamps
  seeks to `AviDemuxer.seekLimit()`, duration from the headers. Backings keep growing tables
  (`sync`/`growUntil`); scan-mode lookups by time never scan ahead, and audio `resync` takes the
  frame at the asked position before its look-ahead search. The scan reads 512 KiB a step
  (`localStorage['webtor:avi-scan-step-bytes']` in e2e). PTS comes from POC type 0 ranks
  within a GOP (open GOPs and POC type 1 are approximated). MP3 is copied as `mp4a.6b`.
- Lazy-load heavy parts: `mediabunny` when the first torrent is added, `@mediabunny/ac3|dts|aac-encoder`
  and `jassub` only when a track needs them.
- Decide capabilities by feature detection (`MediaSource.isTypeSupported`, `canEncodeAudio`,
  `ManagedMediaSource`), never by user-agent.
- Every failure ends in a `PlaybackError` with a code from `errors.ts`, shown as a message. Never
  leave an endless spinner. Add new codes there with their copy.
- Byte ranges: `ByteSource.read(start, end)` uses an exclusive end (Mediabunny). WebTorrent's
  `file.stream({start, end})` uses an inclusive end, and `end: 0` means EOF there.
- Keep codec, track and parser logic in pure functions with Vitest tests. Keep the DOM/MSE glue thin.
- Feature e2e tests use the fixture server. `fixtureMagnet('sample.mkv')` returns a magnet that plays
  with zero peers (`xs=` .torrent + `ws=` web seed). For real WebRTC, seed from a second page with
  `client.seed(...)` announcing to `ws://127.0.0.1:8000`. Every file in `e2e/fixtures/` is served
  this way automatically.
- **Piece window (ADR 0012).** Pieces live only in memory (`MemoryChunkStore`; OPFS is cleared at
  start, never written). Every `tick` evicts the stored pieces outside `MsePlayer.keepRange()`
  (`ByteWindow`, `byte-window.ts`: 10 s behind the playhead to the reads since the last seek, ±16 MiB
  slack; the start only from fragments since the last seek or an earlier run that spans the start, else
  the lowest read of the new pipelines (`pipelinesStart`: not the keyframe lookup's or the stopped
  pipelines'), raised to the container index's keyframe there (`indexedByteBefore`), everything kept
  during the keyframe lookup, and
  `restart()` after `open`'s header reads) with `evictPieces` (client.ts: `_markUnverified`, so they're not "have" and a seek back
  re-downloads); reads in flight (`trackedSource`) and `_selections` are never evicted: a `done` file
  reads the store with no selection, and a missing piece destroys the stream. Every read of the
  playing file goes through the window: other readers (subtitle scan, MKV header, fonts) use
  `MsePlayer.windowed(source, 'scan' | 'once')`; the scan's Cluster reach since the last seek stays kept
  (its Cues lookup, often near EOF, reads a separate `once` source: else the window keeps everything).
  Budget `windowBudget(navigator.deviceMemory)` caps the buffer-ahead (`aheadWithin`, ≥ 20 s).
  `torrent.downloaded`/`progress` drop on eviction: the starvation watchdog uses `verifiedBytes` (client.ts; `received` counts a failing web seed's protocol bytes). Small fixtures
  are read whole by Mediabunny's cache, so `e2e/piece-window.spec.ts` (chromium + webkit) sets
  `localStorage['webtor:read-cache-bytes']` (small `maxCacheSize`, no prefetch) and
  `['webtor:read-slack-bytes']`, and reads `window.__webtorStoredBytes` and `__webtorKeepRange` (the kept
  bytes at the last tick; null = all). Seek-bar layer assertions: `e2e/support/downloaded.ts`
  (`heldLayer` adds `window.__webtorHeldBytes`, the held byte ranges it was drawn from; the frames'
  true offsets: `e2e/support/byte-truth.ts`).
- e2e can shrink the 60 s back-pressure window with `localStorage['webtor:buffer-ahead-s']` (set it
  in `page.addInitScript`) so the 12 s fixture exercises back-pressure and seek restarts.
  `localStorage['webtor:sb-quota-bytes']` gives every SourceBuffer a Safari-like byte quota
  (`simulateQuota`: 5 % of it until an init segment went in, like WebKit; hits counted in
  `window.__webtorQuotaHits`, and in the video's `data-quota-hits` and the stats panel's
  `stats-buffer` with `data-ahead`/`data-target`/`data-quota-hits` for real quotas too).
  `QuotaExceededError` is back-pressure, never a failure (ADR 0003): keep every append going
  through `appendChunk`, which sends an init segment alone and the rest in pieces (WebKit's
  pre-init 5 % was the iPad failure). Any pipeline's `relieve()` may `remove()` on another's
  SourceBuffer at any await, so every `remove`/`abort`/`changeType`/`timestampOffset` goes through
  `whenIdle` (`resetFrom`, `startAt` in `append.ts`): check idle and stale, then write in one task.
- Icons live in `public/` (`favicon.svg` = the header mark; PNGs rendered by `scripts/make-icons.mjs`),
  linked from `index.html` with root paths that Vite rewrites to the relative base.
- **Files.** `#magnet=<encoded>&file=<n>`: `n` is the index into `torrent.files` of the file playing
  (`readFileFromHash`; an unplayable or missing `n` falls back to the default video). The default
  (`pickVideoFile`) is the largest playable video, unless it is under `SERIES_SIZE_RATIO` (2×) the
  second largest: a series, which opens its first episode in `listVideoFiles` (natural path) order.
  The hash follows the controller (`magnet`, `fileIndex`) with `replaceState`. `controller.selectFile(n)`
  destroys the MsePlayer and subtitle sources and opens a new one on the same torrent; after a fatal
  error it reloads the torrent on that file. Every read of the open file goes through its
  `closableSource` (byte-source.ts), closed with the file: a pending read (demuxer, Cues index,
  subtitle header or scan) keeps its WebTorrent selection. WebTorrent never takes a sent piece
  request back, and a slow web seed has one slot, so `cancelUnwantedRequests` (request-cancel.ts; at
  the switch and every `tick`) cancels the requests outside every selection and aborts their web seed
  fetches (`withAbortableFetch` wraps the `fetch` the bundle captures, `trackWebSeed` patches
  `WebConn.httpRequest`; checked against 3.0.21). Without them the new file's header waited up to the
  60 s fetch timeout ("stuck in metadata"). e2e: `e2e/switch-file.spec.ts`. An opened/dropped `.torrent` (`TorrentInput` =
  `Uint8Array`) goes straight to WebTorrent (no relay); its `magnetURI` then goes into the hash.
- **File inputs carry no `accept`.** iOS/iPadOS turns an `accept` list into UTIs and greys out
  every file that matches none; `.torrent`, `.srt`, `.ass`, `.ssa` have no system UTI there, so a
  filter made them unpickable. Validate after picking instead: `readTorrentFile` (files.ts: a
  bencoded dictionary with an `info` dictionary, whatever the name) or the inline "Not a .torrent
  file"; subtitles go through `SubtitleManager.addFile` (else the `subtitle-failed` toast).
- **Switching torrents** (`controller.load` while one plays): `teardown()` runs synchronously before
  any await (saves the position, bumps `run`, releases player, timers, relay polling, listeners),
  so the phase goes straight to `connecting`, never `idle` (the landing view). Never await a
  torrent's destroy unbounded: WebTorrent calls back only after its store and trackers closed, and
  never when a store's cleanup throws (OPFS did). `destroyTorrent` (client.ts) is deduplicated and
  settles after `DESTROY_TIMEOUT_MS`; adds wait for pending destroys and skip a superseded load
  (`isStale`). `tick` ignores a destroyed torrent (it has no files and no peers). e2e:
  `e2e/switch.spec.ts`; the destroy timeout: `client.test.ts`.
- UI test hooks: `data-testid` `torrent-file` (the .torrent input), `video`, `status` (sr-only live
  region "<phase> · <file name>", with `data-phase`), `error` and `notice` (with `data-code` = the
  `PlaybackErrorCode`), `subtitle-upload` (hidden file input, always in the screen), `screen` (the
  container our fullscreen button, the `f` shortcut and a double-click on the video fullscreen),
  `title` (file name, top strip), `controls` (our control bar; class `shown`) with `play-pause` (not
  on touch), `seek` (`seek-downloaded`, `seek-buffered`: one child per range,
  `data-start`/`data-end` = fractions of the duration; `seek-hover` time chip), `time`, `mute`,
  `volume` and `fullscreen` (the icon button, `aria-pressed`, `aria-label` "Fullscreen" / "Exit fullscreen"; absent without any fullscreen), `tooltip` (inside an icon button
  while shown), `centre` (`data-state` `loading|buffering|play|pause|replay|none`) with
  `centre-button` and, on touch, `seek-back` / `seek-forward`, `seek-streak` (skip overlay: double-tap, ←/→, centre ±5 s),
  `hold-speed` (press-and-hold overlay, `data-side`),
  and `ass-canvas` (the JASSUB overlay; exists only while an ASS track is drawn styled). Read its pixels with `drawImage` onto a 2D canvas
  after a paused seek. The video carries `data-audio-codec` (Mediabunny codec fed to MSE: `aac`,
  `opus`…; empty when muted) and `data-audio-track` (the selected `AudioTrackInfo.id`). Polish
  hooks: `why-button` (header), `why-link` (in no-peers/stalled notices), `why-dialog`, `why-relay`;
  `shortcuts-help` (last section of the help dialog; `?` opens it, also while idle). States: `error`
  is the card (`role=alert`) with `retry` (same file again) and "Relay settings"/"Set up a relay";
  `notice[data-code=no-peers]` is a card, every other notice a toast (`role=status`, `notice-dismiss`)
  that hides with the controls: assert toasts with `toBeAttached`/`toContainText` while playing.
  Drops: `page-drop` (a .torrent anywhere outside the player) and `drop-overlay` (on the player:
  subtitles or a .torrent). Dialogs (`page-dialog`, `src/lib/ui/page-dialog.ts`) leave fullscreen
  before `showModal()`. Check shown cues through `video.textTracks` (`mode === 'showing'`,
  `activeCues`) after a paused seek.
- **Menu hooks (ADR 0008 §4).** Bar triggers (`aria-haspopup`, `aria-expanded`): `subtitles`
  (`data-value`: `sidecar:<file index>`, `upload:<n>`, `""` = Off), `audio-track` (`data-value` = track
  id), `files-button` (2+ video files), `stats-button` (chip), `share-link` (`data-state`
  `idle|copied|failed`); under 40rem of player width `more-button` replaces audio/files/stats/share.
  Menus exist only while open, one at a time, as `[data-player-menu]` with `data-presentation`
  `panel|sheet` (`menuPresentation`, `src/lib/ui/menu.ts`; `Menu.svelte`): `subtitles-menu`
  (`subtitle-option` with `data-value`/`data-kind`, `subtitles-loading`, `subtitle-delay`
  (`data-delay` in s), `subtitle-delay-minus|plus|reset`), `audio-menu` (`audio-option`,
  `data-value`, accessible name `audioOptionText`), `files-panel` (`file-list` / `file` with
  `data-index`, `data-kind`, `aria-current`), `stats-panel` (`stats` with `stats-peers`,
  `relay-peers`, `stats-download`, `stats-upload`, `stats-buffer`, `stats-progress`, `stats-hdr` (HDR
  only, `data-format` `hdr10|hlg`) with `stats-hdr-tone-mapped`), `share-panel` (`share-url`,
  only after a refused copy), `more-menu` (`more-sound`, `more-audio|files|stats`, `share-link`). In
  e2e use `e2e/support/player.ts`: `openMenu(page, trigger)`, `closeMenu`, `selectSubtitle` /
  `selectAudio(page, {label} | {value})`, `subtitleGroup`.
- Embedded MKV tracks are `embedded:<TrackNumber>` (sample.mkv: `embedded:4` "English · SRT",
  `embedded:5` "Russian · ASS"). Their cues stream in: `SubtitleManager.addEmbedded` lists them,
  `appendCues` adds what the scanner finds, and the scanner runs only while one is selected.
- New subtitle sources plug into `SubtitleManager`: list a
  `SubtitleTrackInfo` (key `<kind>:<id>`) with a loader for its cues; the selector groups by `kind`.
- **Styled ASS/SSA (JASSUB 2.5).** A source is styled when it has an `assScript`: the whole file
  (sidecar/upload) or the track's CodecPrivate header (embedded, `assHeaderOf`). Embedded cues carry
  the raw block in `SubtitleCue.assChunk`, fed to libass with `renderer.processChunk` (it skips
  duplicates by ReadOrder). Every ASS source also gets its plain-text TextTrack, shown instead of the
  canvas on iOS (no container fullscreen), while the bare `<video>` is fullscreen, or after JASSUB
  failed. The default font (Liberation Sans, metric-compatible with Arial) is preloaded in `fonts`:
  a font fetched on demand isn't drawn until the next video frame, which never comes while paused.
  `queryFonts: false` (no local-font prompts, no Google Fonts). Single-threaded without COOP/COEP.
  Its worker is ours (`ass-worker.ts`: JASSUB's, with `_draw` skipping a frame equal to the last drawn,
  `assFrameKey`): JASSUB redraws on every video frame, and each canvas frame costs the compositor.
  JASSUB uses `requestVideoFrameCallback` `mediaTime` (element timeline), like the text tracks.
  The remembered choice is `localStorage['webtor:subtitle-language']` (a language code or `off`).
  **Per-video watch state (ADR 0009, `watch-state.ts`)**: `localStorage['webtor:watch:<infohash>:<path>']`
  keeps the user's audio track, subtitle track (or Off), delay and position (uploads ≤ 1 M chars, ≤ 1.5 M all
  together, in `webtor:watch-upload:…`); it wins over the language preferences, which stay the fallback. Resume
  starts the pipelines at the keyframe before the saved position (`MsePlayer` `startAt`), not under
  10 s or in the last 5 % (≤ 60 s); toast `resume-toast` with `start-over`.
  **Watch history (ADR 0011)** is every watch entry with a `source` (`WatchSource`: torrent name, file,
  index, magnet, `fromFile`), newest `updated` first; no store of its own, so it is evicted with the watch
  entries. `controller.forget()` stops writing the open file's entry (after a removal or Clear; reopens keep it
  forgotten), `controller.remember(key)` (Undo) resumes it. Opened
  .torrent bytes: IndexedDB `webtor`/`torrent-files` (≤ 20, ≤ 16 MB), every IDB error ignored (magnet
  fallback). Hooks: `history-button` (header, `H`), `history-dialog` (`data-state` `list|empty|unavailable`),
  `history-close`, `history-list`, `history-entry` (`data-key` = `<infohash>:<path>`, `data-state`
  `progress|watched|playing`, `data-position` s), `history-remove`, `history-undo`, `history-clear`,
  `history-clear-confirm`, `history-clear-cancel`, `history-empty`.
  **Subtitle delay** (`SubtitleManager.delay`, ±0.5 s, reset per file) re-fills the showing track
  with `shiftCues` (pure, `cue.ts`); embedded tracks refill from `source.live`, and `appendCues` shifts
  new cues by the track's delay. The JASSUB overlay gets unshifted events and renders with
  `timeOffset = −delay` (`AssOverlay.setDelay`). Any renderer must draw cues shifted by it. Note: a disabled
  `TextTrack` returns `cues === null`, so `clearTrack` unhides it before removing cues.
- Keyboard shortcuts (`shortcuts.ts`) are ignored in form controls, buttons, links, dialogs and with
  Ctrl/Meta/Alt; they act only while a file is open (not idle/error), except `?` (help) and `H` (history). On our control bar
  (`[data-player-controls]`) they work, except arrows on its sliders. Player.svelte handles them in
  the window's capture phase (preventDefault + stopPropagation, keyup of a handled Space too, no
  auto-repeat except seeks and volume), so a focused button or native control never toggles a second time. Inside an open menu
  (`[data-player-menu]`) only the menu handles keys: Esc closes it first (focus back on the
  trigger), and Enter/Space/↓ on an `aria-haspopup` trigger open it. An open menu pins the controls.
- **Player controls (ADR 0004, 0008).** The `<video>` never has `controls`: `PlayerControls.svelte`
  overlays the picture, windowed and fullscreen (text cues are lifted above it via
  `::-webkit-media-text-track-container`). `shown = !playing || menuOpen || pointerOnControls ||
activity`: any move, key or touch shows them for `hideDelay` (`auto-hide.ts`: `HIDE_DELAY_MS` 5 s
  windowed; in fullscreen 1 s, 3 s after a touch; a fullscreen change re-times the running timer),
  leaving the player or window hides them at once; focus does not keep them. Touch (and pen): a tap
  on the picture toggles them (never play/pause; play/pause and ±5 s sit in the centre).
  **Double-tap seek** (`touch-seek.ts`, pure `onTap`): a double-tap (2nd tap ≤ `DOUBLE_TAP_MS` 300 ms)
  on the left/right third seeks −/+5 s; each further same-side tap ≤ `SEEK_STREAK_MS` 700 ms after
  the last doubles the step (10, 20, 40 s…, ≤ 5 min); the other side mid-streak starts a new 5 s
  streak there. A first side tap waits 300 ms before acting as a plain tap (no flicker); seek taps
  are summed and sent as one `currentTime` write `SEEK_COALESCE_MS` after the last; a side
  double-tap's `dblclick` is ignored (the middle's still fullscreens). **Skip overlay**
  `seek-streak` (`data-side` `back|forward`, `data-total` s, label "+15 s" / "−1 min 15 s",
  `streakLabel`) shows every relative skip, controls shown or not: the double-tap streak's total,
  and ←/→ (auto-repeat too) and the centre ±5 s buttons via `skip` → pure `onSkip`
  (`seek-streak.ts`): same-way skips ≤ `SKIP_STREAK_MS` 1 s apart add up, the other way starts
  again on its side; it fades after the window. Seek-bar and programmatic seeks show none.
  **Press and hold** (`touch-hold.ts`, pure `onPress`; ADR 0008): a first side tap held `HOLD_MS`
  (450 ms) within `HOLD_MOVE_PX` (10 px) is a hold until its pointer goes up: right = `playbackRate`
  2 (restored on release; paused → plays, pauses again), left = paused rewind, `rewindStep` seeks
  2 s per second held every `REWIND_TICK_MS`, never while `seeking`, down to 0; release plays on if
  it was playing (WebKit/GStreamer plays on after a `pause()` that follows a rate change, so the release
  pauses first). A side tap still down after `DOUBLE_TAP_MS` acts on release (`tap-due`), a hold
  drops it; middle and streak taps never hold. Overlay `hold-speed` (`data-side` `back|forward`).
  e2e dispatches touch `PointerEvent`s (`e2e/touch-hold.spec.ts`, chromium + webkit). The screen has
  `touch-action: manipulation`, `-webkit-touch-callout: none`, `user-select: none`.
  Hidden = opacity 0, then `visibility: hidden` (Playwright `toBeHidden`), no pointer events, `cursor: none`. No "Exit
  fullscreen" text anywhere (aria-label/tooltip only). Click on the picture = play/pause,
  double-click = fullscreen; while paused the centre button covers the middle, so e2e clicks the
  picture at an offset (`{ position: { x: 80, y: 120 } }`). iPhone (video-only fullscreen): the same
  controls, the fullscreen icon calls `webkitEnterFullscreen`; no fullscreen at all = no icon.
  Under 40rem of player width (container query `screen`) the bar is compact.
  **Fullscreen layout** (ADR 0008): the `<video>` is `position: absolute; inset: 0` over the whole
  screen (`object-fit: contain`), never in a flex/flow layout, so nothing in the screen moves the
  picture. While fullscreen the viewport meta gets `viewport-fit=cover` (`coverViewport`): iPad Safari
  otherwise resizes the page when its status bar/overlay hide a few seconds in, and the picture shifted
  down. Controls pad by `env(safe-area-inset-*)`, the picture never. e2e: `e2e/fullscreen-layout.spec.ts`
  (chromium + webkit, 1024×768 touch: still through hide/show/menus/subtitles, re-centred on resize).
- AVI fixtures (ADR 0007): `avi-h264-mp3.avi` (12 s 640×360 H.264 High with B-frames + VBR MP3; plays
  in the browser), `avi-h264-noidx.avi` (the same without `idx1`: the scan path; scanned whole within
  a second, Mediabunny's packet prefetch reads ~10 s ahead), `avi-h264-noidx-long.avi` (40 s 320×180,
  no `idx1`: with a 16 KiB scan step a seek to the end right after the start is clamped), `avi-xvid-mp3.avi`
  and `avi-xvid-ac3.avi` (12 s 320×180 Xvid; need the relay). Synthetic RIFFs (OpenDML, AVIX, `rec `,
  truncation) are built in `src/lib/player/avi/index.test.ts`.
- `hdr10-av1.mkv`: 6 s 320×180 AV1 10-bit BT.2020/PQ + AAC (HDR10 that Chromium plays; headless Chromium
  is an SDR display, so the `hdr-sdr-display` toast shows, with `hdr-help-link` → help section `hdr-help`).
- `short-audio.mkv`: 12 s 320×180 H.264 whose audio tracks ("English AAC", "Russian AC3") end at 6 s.
- `surround.mkv`: 8 s 320×180 H.264, one tone per channel (L 400, R 600, C 1000, LFE 60, Ls 1400,
  Rs 1800 Hz) in "DTS 5.1" (default), "AC-3 5.1", "E-AC-3 5.1", "DTS 5.0". `e2e/surround.spec.ts`
  measures each tone per stereo output (Web Audio splitter + analysers on the `<video>`).
- `dolby-vision-p5.mkv` (= `short-audio.mkv` + `dvcC` profile 5: error card) and `dolby-vision-p8.mkv`
  (= `sample.mkv` + `dvvC` profile 8.1: plays, toast), written by `scripts/make-dv-fixtures.mjs` into the
  Void ffmpeg leaves before Info/Tracks. Synthetic headers: `src/lib/subtitles/mkv/test-ebml.ts`.
- `sample.mkv`: 12 s 640×360 H.264 · audio 1 "English AAC" (eng, default) · audio 2 "Russian AC3" (rus) ·
  subtitles SRT (eng) and ASS (rus). `sidecar.en.srt` is a standalone SRT.
- A directory in `e2e/fixtures/` is served as a multi-file torrent named after it (web seed = the
  server root). `with-sidecar/` = `sample.mkv` + `sidecar.en.srt` (symlinks to the top-level files).
- `multi-file/` = `episode-1.ts` (→ offset.ts, file 0) + `episode-2.mkv` (→ sample.mkv, file 1,
  largest) + `extras.wmv` (fake, unsupported) + `readme.txt`. `<FIXTURE_BASE>/<name>.torrent` is the
  .torrent for any fixture (for upload tests).
- `resume/` = `movie.mkv` (40 s 320×180; audio "English AAC" + "Russian AC3"; subtitles `embedded:4`
  "English", `embedded:5` "English SDH", `embedded:6` "Russian") + `trailer.mkv` (→ sample.mkv).
- `vbr.mp4`: 30 s 320×180 H.264 + AAC, faststart; 0–15 s noise (~93 % of the bytes), 15–30 s near-static
  (the seek bar's downloaded layer without an index, `e2e/seek-downloaded.spec.ts`). `vbr.ts`: the same in
  MPEG-TS (first frame at ~1.46 s), for seeks without an index under the piece window.
- `offset.ts`: 10 s 320×180 H.264 + AAC MPEG-TS whose first frame is at ~1.4 s. The player maps
  every file onto a 0-based element timeline (`src/lib/player/timeline.ts`): `timestampOffset =
k − startTime`, seeks look up the keyframe at `t + startTime`. Small holes in front of the
  playhead are skipped (`gapJumpTarget`), because the browser waits on any gap forever.
- **The end of the media (WebKit/GStreamer, `e2e/seek-end.spec.ts` on Chromium + WebKit).** GStreamer
  (Playwright WebKit; iPad Safari uses AVFoundation, unverified) fails seeks near an EOS, so:
  - A seek at or past the last frame never restarts (`MsePlayer.seekNeedsRestart`, `bufferedToEnd`):
    a pipeline that appended through the end (`done`), its last range reaching the duration, has
    nothing left to append. A restart (remove + re-append the last GOP into an `ended`
    MediaSource) is fatal there ("Failed to push buffer"). The debounced restart re-checks: the
    seek wakes the appends, and they can reach the end within `SEEK_DEBOUNCE_MS`.
  - `endOfStream()` waits for the playhead: appends done and, while playing, `EOS_AHEAD_S` (0.1 s)
    before the end of the buffered media, on a timer armed by `timeupdate` (`armEndOfStream`,
    `endOfStreamIn`); else at a stall or a seek there (`maybeEndOfStream`, `atBufferedEnd`).
    Called as soon as the appends were done, GStreamer drained the EOS through its decoder in the
    last ~0.3 s, and any seek after that failed ("No valid frames decoded before end of stream") or
    froze. Called only at the stall, GStreamer resumes its paused pipeline asynchronously; a short
    tail (audio past the last video frame) can end the element first, and WebKit then replays from 0
    (`mediaPlayerPlaybackStateChanged` → `playInternal` on an ended element; ~1 run in 12).
  - A seek into the last `END_SNAP_S` (0.25 s, counted from where the video ends if that is
    earlier), short of `duration`, goes back to its start (`endSnap`): GStreamer drops every frame
    of a segment past the last frame's start, then errors at the EOS. A seek to `duration` (or
    past it) stays and just ends the video. The snap applies as the seek is written (`snapToEnd` in
    the `currentTime` accessor): a seek into the last frame, then the snap from its `seeking`, on a
    MediaSource just reopened after `ended`, never completed.
  - No `endOfStream()` while a seek is queued (written, its `seeking` not run yet: `seekQueued`),
    and while seeking only within `EOS_AHEAD_S` of the end: GStreamer failed the queued seek
    ("Failed to push buffer", the reopen's `updateend` ending it under the snap) or left it pending.
  - Our controls (keys, double-tap, centre ±5 s, seek bar) go through `seekVideo`, which skips a
    seek to the end while the video is there already (`endSeekRedundant`: ended, last moment,
    seeking there). A script setting `currentTime` to the end again and again can still hit it.
  - Between `endOfStream()` and `ended` (≤ `EOS_AHEAD_S` of media while playing) GStreamer can't
    seek at all: its decoder drained the EOS, so any seek errors ("No valid frames decoded before
    end of stream") or never completes, reopened MediaSource or not. `MsePlayer` puts an own
    `currentTime` accessor on the element (`interceptSeeks`; every write, ours or a script's, passes
    it before the element queues the seek, and `seeking` comes too late). It holds a seek made in
    that window until `ended` (`holdSeek`; a paused element plays the rest to get there, at most
    `HELD_SEEK_MAX_MS`), then runs it and plays on if it was playing (`releaseSeek`). While held,
    `currentTime` reads the held target, and a written seek's target until it is done (WebKit reads
    the running one while a newer waits), so each key of a streak adds to it. Any other
    seek on an ended MediaSource reopens it first (`reopen`: `remove()` of nothing past the end);
    the stream ends again at the end.
  - **The lost end.** At the end of the stream, GStreamer MSE tears down its pipeline
    (`didEnd` → `tearDown`). The element keeps showing its cached position until something
    refreshes it. With `ManagedMediaSource`, that is `startstreaming` once time 0 isn't buffered,
    0.5–4 s later or never. From then on it reads `currentTime` 0, `ended` false and
    `readyState` 1, with no event. A seek then errors ("media error"); a `play()` waits forever.
    `MsePlayer` keeps where the element ended (`endedAt`, cleared by any seek or play). Once the
    element no longer reports it (`endLost`), its own `currentTime`/`ended` getters return the end,
    and a seek or `play()` (= from 0) opens the file again there in a new MsePlayer
    (`onLostEnd` → `reopenFile`).
  - **A track that ends early** (audio shorter than the video; `e2e/seek-tail.spec.ts`,
    `short-audio.mkv`). A conversion trimmed past its track's last packet outputs media the browser
    rejects, which emptied the element: a (re)start past it begins 1 s before the track's end
    (`startOf`, `trackStart`; `Pipeline.end`). After the track's last media the pipeline appends
    silence up to the duration (`fillSilence`), because GStreamer can't seek where one
    SourceBuffer has no samples, even after `endOfStream()` stretched its ranges. Copied AAC-LC gets
    silent frames under its own decoder config (`silence.ts`): another init segment (e.g. from
    an encoder) is a caps change that hangs a paused seek there. Other codecs are encoded
    (`silencePlans`: the same codec and layout, else `changeType` to the transcode target).
    Without either, the pipeline just ends (`trackEndedBefore`): MSE stretches its last range
    once the stream ends, which Chromium plays.
- **Playback quality (ADR 0003 "Playback quality").** `PlaybackQuality` (playback-quality.ts, fed
  by the controller, reset per file, kept across reopens): dropped/total frames, `waiting` after
  playback started with its buffered-ahead (< `UNDERRUN_AHEAD_S` 0.5 s = underrun), seconds ahead,
  long tasks, evicted/re-downloaded bytes; in `diagnostics().playbackQuality` and
  `window.__webtorPlaybackQuality()`. `e2e/perf.spec.ts` (chromium + webkit) plays `perf-1080p.mkv`
  over the fixture server (1 MiB pieces for `perf-*`) and over the relay stack's `perf-magnet` via
  `perf-relay-url` (a delay proxy, `PERF_RTT_MS`, default 80), and with its ASS track drawn styled:
  0 underruns, ahead ≥ half the target, no reopens, < 5 % dropped on Chromium, with ASS too (counted
  from after the start, the menu and the overlay's first second). Knobs: `PERF_AHEAD_S` (8), `PERF_QUOTA_MB`, `PERF_SECONDS`,
  `PERF_REPORT=1` (prints the numbers). The relay stack seeds the file only if it existed at start.
  The quota cap (`QuotaState.cap`) falls on hits and grows back as pieces fit at it (`grownCap`).
- **The start (WebKit/GStreamer, `e2e/start-stress.spec.ts`).** WebKit places a B-frame H.264
  video's fMP4 (Mediabunny writes trun v1 with negative composition offsets) ~2 frames (0.084 s)
  after its `timestampOffset`; Chromium places it at 0. The audio starts at 0, so the start needs a
  gap-jump seek, and ~1 open in 20–50 never gets `seeked` (re-seeking, nudging, pause/play don't
  help), errors, or blocks the page's main thread. It happens whenever the jump is made: before
  the metadata, after it with the audio held back, or with both buffered. A new MediaSource on the
  same element nearly always starts. So:
  - The other pipelines append only their init segments (also when a chunk is nothing else,
    `initSegmentBytes`) until the video's first media is in and the jump is issued (`startGate`,
    ≤ 5 s). The jump waits for `loadedmetadata`: a `currentTime` write before it is a seek inside
    WebKit's own load, and WebKit's `buffered` then ignores a SourceBuffer without media.
    `jumpGap` never runs before the metadata or while the gate is closed (it would seek without
    `initialSeek`, and `onSeeking` would restart every pipeline).
  - A seek still pending after every SourceBuffer holds its target (`START_STUCK_SEEK_MS` 1.5 s
    for the start's jump, else `STUCK_SEEK_MS` 4 s) makes the controller open the file again at
    that time in a new MsePlayer (`onStuckSeek` → `reopenFile`), up to `MAX_REOPENS` (3) in a
    row, then `playback-failed` (Retry). A reopened player that completes a seek or plays on ends
    the row (`nextReopen`, `watchdog.ts`).
  - Removing the shift instead (re-append the video earlier) makes the video end before the audio,
    and GStreamer then fails a seek to `duration` ("No valid frames decoded before end of
    stream"); `endSnap` would have to cover that.
  - Stress check: `STRESS_OPENS=120 pnpm exec playwright test --project=webkit start-stress`
    (prints the log of every open that needed a reopen; `STRESS_FIXTURE`, `STRESS_WINDOWED=asc`).
    vbr.ts with 4 s ahead and the 64 KiB read cache hits this in ~1 open in 4 (main too), so
    `piece-window.spec.ts` plays it on WebKit without that cache.
  - Its web process can also hang for good (main thread asleep on a lock, ADR 0003 "Web process
    hangs"): no script answers, so nothing recovers. `onLivePage` (`e2e/support/live-page.ts`;
    `seek-downloaded`, `piece-window`'s far seeks) re-runs a test's steps once on a new page when
    the page stopped answering. A poll that "stays" at a seek target is often this: check the trace.
- **A decode error reopens the file** (ADR 0003 "Decode errors"): WebKit's GStreamer backend makes
  one packet `avdec_h264` rejects fatal ("Failed to send data for decoding", seen after quick seek
  streaks). `MsePlayer` `onDecodeError` → `reopenFile` at the playhead, counted by
  `nextDecodeReopen` (≤ `MAX_REOPENS`; a fail again within `DECODE_SPOT_S` of the reopen is the
  same spot). The element closes the MediaSource before its `error` event, so pipelines throw on
  removed SourceBuffers first: `fail()` takes the decode path while `video.error` is DECODE (waits
  ≤ 1 s for it on a closed MediaSource). `e2e/seek-quick.spec.ts`: quick streaks, and recovery from
  an error raised on the element, with and without the MediaSource closed first.
- **Back from the background (ADR 0003 "Background").** On `visibilitychange` to visible and a
  persisted `pageshow`, the controller's `afterBackground` asks `MsePlayer.afterBackground()`: a
  player whose MediaSource closed, `src` changed, element errored or failure was reported is reopened
  at `player.position()` (`reopenFile`, playing if it was when hidden). Failures while hidden wait for
  the return (`failWhileAway`); one within `BACK_GRACE_MS` of it reopens once. Long away (60 s) with
  no peer: the torrent loads again on the file. Media evicted at the playhead that the pipeline went
  past (`bufferLost`, e.g. a `ManagedMediaSource` emptying a hidden page's buffer) restarts there
  (`recoverHole`, on `waiting` and on the return). e2e: `e2e/background.spec.ts` (fakes
  `document.visibilityState`).
- **Frozen picture (ADR 0003).** `renderWatch` (watchdog.ts): the playhead moving `FROZEN_AFTER_S`
  (2 s) while playing, visible and with video at the playhead, with no new frame
  (`totalVideoFrames` + `requestVideoFrameCallback` count; not a long still frame, `heldFrame`) → a seek in place, then on the next freeze `onFrozen` → reopen at the playhead
  (`nextReopen`; only a reopened player that showed frames ends the row), then `playback-failed`.
  e2e: `localStorage['webtor:freeze-frames'] = n` stops the frame counts until `n` freezes were reported.
- **Seek guard (ADR 0003 "Seek guard").** `MsePlayer` keeps where the playhead should be (`aim`,
  `nextTarget` in seek-guard.ts: each `currentTime` write's target, moved on by `timeupdate`). Once the
  element had a real position, a read near 0 against a target ≥ 1 s marks it lost until the next write
  (WebKit replays from 0 by itself after a restart at the end; `recoverHole` never restarts in the last
  `END_SLACK_S`): `currentTime` then reads the target, and the player reopens there. Recoveries,
  decode-error reopens, `position()` and every position save use the target, so nothing lands on 0
  unless asked; `fail()` saves it (Retry resumes there). The controller's tick runs `player.guard()`
  (page visible): MediaSource closed under the element, position lost for 2 s, or waiting on media
  every SourceBuffer holds (`holdsAt`) for 5 s → `onStuck` → `reopenFile` at the target, counted by
  `nextReopen`. So does a pipeline's `InvalidStateError` ≤ 5 s after a seek reopened the ended stream
  (`endReopenFailed`: WebKit dropped its end there; the element's 0 right after a reopen is no signal,
  it is transient in `seek-tail`). A stuck seek also counts a target past the last media of finished pipelines
  (`appendedToEnd`), and a new player starts ≥ 1 s before the end (`startPoint`): WebKit never completes
  a fresh MediaSource's seek to `duration`. A reopen keeps `seekWhileReopening` on the element until the
  new player handles seeks (`startMoved`), so the time shown never drops to the emptied element's 0 and
  seeks then aren't lost. `sourceopen` is bounded (`SOURCE_OPEN_MS`). Diagnostics: `events` =
  `playerLog` (event-log.ts, last 50; e2e reads `window.__webtorEvents()`); log new watchdogs and
  recoveries there. e2e: `e2e/seek-stress.spec.ts` (`SEEK_STRESS=n` repeats the core streak, printing
  `RECOVERED` for runs that reopened; the core also runs relay-backed on `relayStack().resumeMagnet`).
- **A seek during a restart always restarts** (`restarting`, `onSeeking`): until the running restart
  cleared the buffers, `sb.buffered` still shows the media it is about to remove, and a seek "into
  it" was left with nothing (a −5 s right after a +10 s stalled for good).
- **Audio switch keeps the old track buffered** (ADR 0003): never `remove()` audio ahead of the
  playhead to make room for a new track. The new pipeline's first fragment can take seconds
  (transcoder start), and an empty buffer stalls the element. Let the new appends overwrite it.
  Back-pressure then follows `Pipeline.writtenTo`, not `sb.buffered`. The e2e asserts no
  _underrun_ (`waiting` with < 0.5 s buffered). A busy machine can fire a `waiting` with seconds
  buffered, which says nothing about the player.
- **Relay diagnostics (ADR 0006).** The relay dialog has "Copy diagnostics" while a relay is set
  (`DiagnosticsCopy`, `diagnostics-copy.svelte.ts`; pure parts in `diagnostics.ts`): the controller's
  `diagnostics()` (phase, file, piece window, watchdog, last warnings with URLs cut to origins, video
  element, browser features) plus the relay's `GET /v1/diagnostics?ih=` (api 4). A 404 there with
  `/v1/info` api < 4 = too old (app side only, said in the note). `redactRelay` removes the relay URL,
  token and host from the whole text. Hooks: `relay-diagnostics` (`data-state`
  `idle|collecting|copied|failed`), `relay-diagnostics-note` (`data-relay` `ok|too-old|failed|none`),
  `relay-diagnostics-text` (only after a refused copy). e2e: `e2e/relay-diagnostics.spec.ts`.
- **Relay (opt-in, ADR 0006).** The setting is `localStorage['webtor:relay-url']` (normalised base);
  `#relay=<url>` (the relay's printed Open link) saves it and is stripped with `replaceState`. With a
  relay set, the controller fetches `metainfo` from the relay, then `client.add(bytes, {announce,
urlList: [webseed]})`; `/stats` is polled every 2 s and merged into the peer count; from api 3 its
  rates show in the stats panel (`relay-rates` with `relay-download`, `relay-upload`,
  `relay-served`). Relay torrents get `maxWebConns` `RELAY_WEB_CONNS` (16, ADR 0006 "Throughput").
  No relay set = the original path, untouched. Never log or show the relay URL: the token is a password.
- Relay e2e: `relayStack()` (e2e/support/fixtures.ts) returns magnets that only a TCP seeder on
  loopback has (no `xs=`/`ws=`): `magnet` (sample.mkv), `aviMagnet` (avi-xvid-ac3.avi),
  `multiFileMagnet` (the `multi-file/` directory), `resumeMagnet` (the `resume/` directory), plus
  `relayUrl` (a webtor-relay that reaches it) and `noTranscodeRelayUrl` (same, `-no-transcode`)
  (`e2e/support/relay-stack.mjs`, builds both Go commands). The relays find ffmpeg through
  `WEBTOR_RELAY_FFMPEG` or `PATH`; without it the conversion spec skips. Relay test hooks:
  `relay-button` (aria-label "Connect a relay" / "Relay: on", `data-active`), `relay-dialog`, `relay-url`, `relay-test` (`data-state`), `relay-peers`,
  `relay-transcode` (`data-available`).
- **Relay stalled notices** (`stalledNotice`, watchdog.ts, ADR 0006): with a relay that reports rates,
  the `stalled` notice becomes the stuck side: `relay-swarm-stalled` (its peers send nothing; detail =
  peer count), `relay-not-serving` (it downloads, the browser gets nothing) or `relay-swarm-slow` (data
  flows, no piece completes in 30 s); detail = its download rate, in `controller.stalledDetail`.
  Each rate is at least its running total's average over the last 30 s (`bytesReadData`,
  `bytesServed`; `nextRelaySamples`): a slow swarm's web-seed response comes in bursts, and one
  poll's `servedRate` reads 0 between them.
  After `RELAY_STATS_MAX_MISSES` (2) unanswered `/stats` polls in a row its last stats are dropped
  as stale and the notice is `relay-not-answering` (`relayFlowOf`).
- **Relay video conversion (ADR 0007 §2).** An AVI whose video codec is null (DivX/Xvid) plays
  only with a relay whose `/v1/info` has `transcode.available`: `MsePlayer`'s video pipeline then
  streams the relay's `transcode` fMP4 into the video SourceBuffer (`remote-video.ts`), and audio
  and subtitles stay local. A seek aborts the fetch and requests `?start=t` (element time,
  `timestampOffset` from `appendOffset`, no keyframe lookup). An opened .torrent is POSTed to the
  relay's `metainfo` first. A transcode 404 "torrent not added" (relay restart, idle drop) registers
  the torrent again (magnet GET / .torrent POST) and retries once. `relay-transcode-slow` counts its
  5 s warm-up from the relay's answer, not the request (headers wait for ffmpeg's first bytes).
- **VPN dialog (ADR 0013).** Hooks: `vpn-button` (header, only with a relay set), `vpn-dialog`, `vpn-token`,
  `vpn-problem`, `vpn-device` (×5, `data-state` `connected|seen|never`, `aria-pressed`), `vpn-state`,
  `vpn-download`, `vpn-qr`, `vpn-qr-image`, `vpn-forget`. A wrong token is a 404 without CORS, so
  `vpnProblem` asks `/v1/info` (`vpn`, api 5) to name the cause. The e2e relay stack's first relay has the
  VPN on (`VPN_TOKEN`), the `-no-transcode` one off. Never store or log a config: it holds a private key.
- Web seeds need CORS that allows the `Range` and `Cache-Control` request headers (WebTorrent sends
  both).
