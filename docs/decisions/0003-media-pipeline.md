# 0003 — Media pipeline: Mediabunny remux to fragmented MP4 → MSE, audio-only transcode

Date: 2026-10-18 · Status: accepted

## Decision

Every container goes through one path, with no special case for "natively playable" files:

```
TorrentFile ──ByteSource──▶ Mediabunny Input (CustomSource, ALL_FORMATS)
   ├─ Conversion #1: selected video track, copied   ─▶ fMP4 ─▶ StreamTarget ─▶ video SourceBuffer
   └─ Conversion #2: selected audio track, copy|transcode ─▶ fMP4 ─▶ StreamTarget ─▶ audio SourceBuffer
                                                                  (one MediaSource on <video>)
```

- **Library: `mediabunny@^1.61`**: pure TypeScript, demuxes MKV/WebM/MP4/MOV/MPEG-TS and muxes
  fragmented MP4 (`new Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 1 })`).
  `CustomSource({ getSize, read, prefetchProfile: 'network' })` reads from the torrent file.
  `ByteSource.read` uses an exclusive end; WebTorrent's `file.stream({start, end})` uses an inclusive
  end and treats `end: 0` as "to EOF", so never pass 0.
- **Two SourceBuffers** (video, audio), each fed by its own `Conversion`, so an audio switch never
  touches video. `MediaSource`, or `ManagedMediaSource` where only that exists (iOS 17.1+;
  set `video.disableRemotePlayback = true`). Neither present → `no-mse` error.
- **Back-pressure:** the `WritableStream` behind `StreamTarget` awaits `appendBuffer` and then waits
  while buffered-ahead > 60 s. Mediabunny propagates this to reads, so the download follows the
  playhead (the relay's stream likewise: `pumpRemote` stops reading). Evict more than 30 s behind
  the playhead. With `ManagedMediaSource`, `endstreaming` holds appends (and so the download) until
  `startstreaming`, except below 3 s ahead (`MIN_AHEAD_S`), so a missed event never stalls playback.
- **`QuotaExceededError` is back-pressure, never fatal** (`src/lib/player/append.ts`, 2026-10-19).
  Safari/iPadOS give a SourceBuffer far fewer bytes than 60 s of a high-bitrate file, and nothing
  behind the playhead may be left to evict: failing after a few retries killed playback on iPad. On a
  quota hit the pipeline (1) evicts all but 1 s behind the playhead, ending on a keyframe it appended
  (MSE removes up to the next random-access point, which must not be past the playhead; relay video
  has one every 2 s), and any range that starts past the media at the playhead (left by a seek or a
  UA eviction: the pipeline appends it again anyway); (2) caps its own ahead target at 80 % of what
  was buffered ahead when it hit (never below 3 s; not at the first hit, which came with up to 30 s
  still held behind) and from then on evicts tightly before every append; each piece that fits with
  the buffer at that cap raises it by half the seconds it added (`grownCap`, 2026-12-11); (3) waits for playback (`timeupdate`, `seeking`, `startstreaming`, `bufferedchange`, or
  1 s) and retries, holding the chunk. Paused, it simply holds. "Ahead" counts media that starts in a
  small hole after the playhead (`aheadOf`: first frame at 0.6 s, audio after video). Audio switch:
  the old track ahead of the new pipeline is dropped first (it gets overwritten anyway). A pipeline
  starved by the quota (< 3 s ahead) asks the other SourceBuffer for room: evict behind, else halve
  its media ahead (restart it there, cap it) so audio and video never starve each other under a
  shared quota. A hole at the playhead between buffered ranges (UA eviction ahead, `bufferedchange`)
  restarts the pipelines there on `waiting`. The stats panel (`stats-buffer`) and the video's
  `data-quota-hits` show the window and the hits.
- **Why iPad still failed after that (root cause, 2026-10-19).** WebKit (`SourceBuffer.cpp`)
  refuses an append when the bytes held plus the append's reach its limit (iOS: ~105 MB per
  SourceBuffer), and until a SourceBuffer has parsed an init segment that limit is only the audio
  share, 5 % (~5.5 MB). Mediabunny's first write after every (re)start is `moov` + the whole first
  fragment, a GOP: a high-bitrate file with long GOPs passes 5.5 MB, so that one append was refused
  every time. It could not get smaller, nothing was buffered to evict, so the "starved 5 times"
  rule failed it. The other suspects, checked: an append larger than the whole quota (possible with
  a long GOP; now split as below); a playhead in a small gap read as "nothing ahead" (fixed by
  `aheadOf`); stale media far ahead never evicted (now evicted); Safari freeing memory late after
  `remove()` (WebKit lowers its count at `remove`, but the retries are now time-based anyway);
  ManagedMediaSource signals (`endstreaming`/`startstreaming` were respected; `bufferedchange` now
  wakes waiting appends). So `appendChunk` appends the init segment on its own, then the rest in
  pieces of at most 1 MiB (MSE takes any byte split of the stream). With < 3 s ahead and nothing to
  free, the piece size halves (down to 16 KiB) and doubles back once 3 s are buffered. Starved
  (the playhead stands still with < 0.5 s ahead, or < 3 s while playing: decoders hold a few frames
  back), it also drops what was just played up to the playhead, so a quota of about one GOP still
  plays. Less than one GOP can't: MSE removes whole GOPs and the playhead needs the next frames of
  the one being played. It fails (`playback-failed`) only after 5 hits and 20 s without room, with
  the numbers in the message (SourceBuffer, refused bytes, buffered ranges, playhead, hits). e2e forces a quota with `localStorage['webtor:sb-quota-bytes']`, with WebKit's
  5 % before the init segment; real Safari/iPad behaviour is checked by hand.
- **Playback quality (2026-12-11): the cap grows back; stutter is counted.** "Constant
  stuttering" on an iPad (gigabit, 300 seeds via the relay). Measured first (`e2e/perf.spec.ts`,
  `scripts/make-perf-fixture.sh`: 30 s 1080p ~20 Mbit/s H.264 + AC-3 5.1 + ASS, buffer target cut
  to 8 s for steady-state refills, the relay behind an 80 ms proxy): Chromium and WebKit kept the
  target with 0 underruns, ≤ 2.5 % dropped frames, no reopens and a main thread ~94 % idle after
  the start-up burst (long tasks up to ~0.4 s there only); evictions re-downloaded ≤ 2 MiB. The
  styled ASS overlay (JASSUB, fading cues every 2 s) costs ~1 dropped frame a second on Chromium
  with the sandbox's software GL (~5.5 % in all), and no stalls. So the
  download, relay and CPU keep up. The cause was the quota cap: it only ever went down, and every
  hit in a high-bitrate scene lowered it, so a long VBR movie under Safari's ~105 MB per
  SourceBuffer ended up ~3 s ahead (`MIN_AHEAD_S`), where any network or relay hiccup stalls
  (unit model: 4 s ahead in a calm scene, now ~14 s; `vbr.mp4` under a 400 KB quota: 2.9 s, now
  over 8 s). The cap now grows back (above). For reports from real devices, `PlaybackQuality`
  (`playback-quality.ts`) counts per file: dropped/total frames, `waiting` after playback started
  with the seconds buffered ahead then (under 0.5 s = an underrun, starvation; more = decode/CPU),
  seconds ahead (now, lowest, mean) against the target, long tasks (`longtask`, else a 100 ms
  timer's lateness: Safari) and evicted/re-downloaded bytes. "Copy diagnostics" carries it as
  `app.playbackQuality`, next to `buffer` (target after the cap, quota hits); stalls go to the
  event log (`stall t= ahead=`).
- **Timestamps:** `Conversion` with `trim.start = K` rebases output to 0, so set
  `sourceBuffer.timestampOffset = K` before the first append (verified in a spike).
- **Seeking:** if the target is buffered in both SourceBuffers, do nothing. Otherwise debounce (150 ms),
  `cancel()` both conversions, `abort()` + clear each SourceBuffer, and find
  `K = (await new EncodedPacketSink(videoTrack).getKeyPacket(t, { verifyKeyPackets: true })).timestamp`.
  Then restart both conversions at `trim.start = K`. Reads issued by the new conversion re-prioritise
  pieces. WebTorrent reads selected ranges first. MKV Cues and MP4 `moov`-at-end sit at the file tail:
  the first read fetches those few pieces.
- **Decode errors (2026-11-07): open the file again, never fatal at once.** WebKit's GStreamer
  backend (Linux; Playwright WebKit) sets `max-errors` to 0 on its decoders
  (`MediaPlayerPrivateGStreamer::configureVideoDecoder`), so one packet gst-libav's `avdec_h264`
  can't send to FFmpeg (`avcodec_send_packet` < 0, "Failed to send data for decoding") is a
  pipeline error and a MediaError `MEDIA_ERR_DECODE`; GStreamer's own default (-1) only warns.
  It was seen in a few runs of quick →/← streaks (`e2e/seek-downloaded.spec.ts`, PR #53) and never
  again in ~40 WebKit runs of the same streaks since (`e2e/seek-quick.spec.ts` included; with and
  without CPU load, on builds with and without #53's seek-during-restart fix). Nothing in our
  appends was found to cause it: every `remove`/`abort`/`timestampOffset` runs idle (`whenIdle`),
  and a restart aborts the parser before the next init segment. Safari plays through AVFoundation,
  not this GStreamer path. So `MsePlayer`
  hands a decode error to the controller (`onDecodeError`), which opens the file again at the
  playhead or seek target in a new MsePlayer, like a stuck seek (`reopenFile`): at most
  `MAX_REOPENS` in a row, and a reopened player that fails again within `DECODE_SPOT_S` (5 s) of
  where it was reopened did not recover (`nextDecodeReopen`), so media that can't be decoded ends
  in the error card instead of reopening forever. The element sets `error`, then closes the
  MediaSource (its SourceBuffers are removed) and only then queues its `error` event, so a pipeline
  reading `sb.buffered` or appending there throws `InvalidStateError` first: every failure
  (`MsePlayer.fail`) takes the decode path while `video.error` is `MEDIA_ERR_DECODE`, and one on a
  closed MediaSource without an element error waits up to 1 s for it. QA's sandbox WebKit raised the
  error in ~4 opens of 5 (some with no seek at all), and before this every one ended in
  "Playback failed (InvalidStateError…)". The failed element's `currentTime` is not where it was:
  during a seek it reads the last played time (a → streak to 20.5 s reopened at ~16 s), and an
  element reopened at a resume point reads 0 (it started over). The reopen goes to the target of a
  seek still pending (`seeking` without `seeked`), as written (`seekTarget`: read back from a failed
  element it is 0, which reopened a → streak at the start), else the first of the element's time,
  the last `seeking`/`timeupdate` time before the error and the resume point that is past 0
  (`MsePlayer.playhead`). Seeks made while the file opens again
  (the rest of a key streak) move that target instead of being lost: until the new player reads
  where to start, the element's `currentTime` reads and writes it (`seekWhileReopening`).
- **Seeks at the end (2026-11-07).** WebKit's GStreamer backend failed a seek queued while the
  MediaSource got `endOfStream()` ("Failed to push buffer", a MediaError and the error card): a seek
  into the last frame of an ended video reopened the MediaSource (`reopen`), `endSnap` then moved it
  back from its `seeking`, and the reopen's `updateend` ended the stream under that queued seek.
  Without the `endOfStream()`, that pair of seeks still never completed. So the snap applies as the
  seek is written, `endOfStream()` waits for a written seek's `seeking` (`seekQueued`), and while
  seeking it ends the stream only within `EOS_AHEAD_S` of the end. `e2e/seek-end.spec.ts` "duration −
  0.05 s" failed 10 runs in 20 with two workers before, 20/20 after (WebKit 2370).
- **Web process hangs (2026-11-07): engine-only, not recoverable in the page.** In ~1 run in 20–40
  of `e2e/seek-downloaded.spec.ts` "VBR MP4 read in pieces" on Playwright WebKit (2370, WPE,
  GStreamer; two workers), the page stops answering: `page.evaluate` never returns, at the start
  (playhead on the gap-jump target) or after a seek (`seeking` stays true, then nothing answers).
  `/proc` then shows the WPEWebProcess main thread asleep in `futex_do_wait` with no CPU time for
  seconds: a lock in the engine, not a script loop (a loop would spin), so no player code runs to
  recover. The test re-runs its steps once on a page of a new context when the page stopped
  answering (`onLivePage`); any other failure still fails it. Not seen on Chromium; Safari plays
  through AVFoundation, not this path. Same hang (2026-12-12) in `e2e/piece-window.spec.ts`
  "vbr.mp4: far seeks complete" (~1 run in 20 with the CPU busy): the poll's last answer read the
  seek target (13 s), then no `evaluate` returned and the screencast stopped ~1 s after the seek.
  Those tests run through `onLivePage` too (`e2e/support/live-page.ts`).
- **Background (2026-12-06): check the player when the page comes back.** iPadOS suspends a hidden
  tab; the owner came back to a player that neither played nor said why. Nothing was logged, so
  the cases are reasoned from WebKit: the MediaSource closed or detached, the element failed, or a
  `ManagedMediaSource` evicted the buffer (it may evict any range, all of it for a hidden page). The
  last one was a dead end in our code: the hole recovery only restarted on a hole _between_ ranges,
  so with nothing left before the playhead the pipelines (back-pressure satisfied by the media they
  appended ahead, or done) never appended the playhead's media again and the element waited
  forever. Now `bufferLost` (buffer.ts) counts any unbuffered playhead (past a small gap) that the
  pipeline's run started at or before and went past (media after it, or appended through the end
  beyond it), checked on `waiting` and on the return (`recoverHole`, once per position until the
  next return). On `visibilitychange` to visible and on a `pageshow` from the back/forward cache
  the controller asks `MsePlayer.afterBackground()`: a player whose MediaSource closed, whose `src`
  is no longer its own, whose element has an `error`, or that reported a failure, is opened again
  at its playhead (`reopenFile`), playing if it was when the page was hidden (a refused autoplay
  leaves the play button). A player failure while hidden waits for that return instead of the error
  card, and one within `BACK_GRACE_MS` (5 s) of the return reopens once. Back after
  `LONG_AWAY_MS` (60 s) with no peer left and the torrent not complete, the torrent is loaded again
  on the same file (resumed from the saved position): WebRTC peers and web seed connections may
  not survive a suspension. Not verified on an iPad: e2e fakes the visibility and plays each case
  (`e2e/background.spec.ts`, Chromium and WebKit).
- **Frozen picture (2026-12-06): seek in place, then reopen, when the frames stop.** After a reload the owner's resumed
  start played with a still picture and no sound while the time ran on; a few seeks back fixed it.
  That fits AVFoundation's render synchronizer running its clock with empty renderers: a flush
  (the resume's seek, which the element runs inside its own load at `loadedmetadata`) whose
  re-enqueue never came, and a later seek flushes and re-enqueues. Not reproducible off an iPad
  (Playwright WebKit plays through GStreamer, and its resumed starts play), so the start sequence
  is unchanged and a watchdog covers it: `renderWatch` (watchdog.ts) sees the playhead move
  `FROZEN_AFTER_S` (2 s) while playing, visible, not seeking and with video media at the
  playhead, with the frame count unchanged (`getVideoPlaybackQuality().totalVideoFrames` plus
  `requestVideoFrameCallback` calls), unless the frame at the playhead began before the count
  stopped (`heldFrame`: a variable-frame-rate still held for seconds; one packet lookup). `MsePlayer`
  first seeks in place (what got the owner's iPad going: a seek flushes and refills the
  renderers), and if the picture freezes again asks `onFrozen` once; the controller reopens at
  the playhead, counted like a stuck seek (`nextReopen`, `MAX_REOPENS`), where only a reopened
  player that showed frames ends the row (its time runs on while frozen), then `playback-failed`
  with Retry. A count that never moved is trusted only where `requestVideoFrameCallback` exists or
  a player of the page counted a frame, so a browser that counts nothing never reopens. e2e:
  `localStorage['webtor:freeze-frames'] = n` stops the counts until `n` freezes were reported (`onFrozen`).
- **Seek guard (2026-12-11): every recovery lands on the target, and nothing waits unwatched.**
  The owner, on an iPad and through a relay, fast-forwarded 4–5 times; then the time read 0 and
  the spinner never ended, with no error card. The seek stress spec (`e2e/seek-stress.spec.ts`)
  reproduced it on WebKit: a forward streak that reaches the end leaves the playhead at `duration`
  with a `waiting`; `recoverHole` took that for evicted media and restarted there, re-appending the
  last GOP into the ended stream, and WebKit then sought to 0 by itself (no `currentTime` write)
  and replayed from there. The player followed the element's time, so nothing knew 0 was wrong.
  On AVFoundation the same restart can leave the element at 0 with `play()` pending (the "lost
  end" below, mid-stream). Fixed and guarded:
  - No hole restart in the last `END_SLACK_S` (`atMediaEnd`): the stream ends there (`maybeEndOfStream`).
  - `MsePlayer` keeps a target (`Target`, `nextTarget`, seek-guard.ts): each `currentTime` write's
    target, moved on by `timeupdate`. Once the element had a real position (≥ 1 s), a read near 0
    against a target ≥ 1 s (`positionLost`) marks it lost until the next write: the playhead going
    on from 0 is no target, `currentTime` reads the target, and a seek nobody wrote to near 0 asks
    `onStuck` at once (`onSeeking`).
  - A reopen (`reopenFile`) let go of the element's `currentTime` (`seekWhileReopening`) as soon as
    the new player knew where to start, before its keyframe lookup and its MediaSource. The old
    player had emptied the element, so for that time (seconds on a slow swarm or relay, where the
    header and the target's pieces are fetched again) it read 0 under the spinner, and a seek made
    then was lost. The hold now stays until the new player handles seeks itself (its first position
    is written with the prototype's setter); where the user seeked meanwhile (`startMoved`) it
    seeks there at once.
  - A new MediaSource that never fires `sourceopen` (10 s while the page shows) fails the open
    instead of leaving the spinner (`SOURCE_OPEN_MS`).
  - The controller's tick runs `MsePlayer.guard()` while the page shows: a MediaSource closed under
    the element (`sourceclose`, another `src`; also a pipeline failure on its removed SourceBuffers
    without an element error), a position lost for 2 s (`LOST_AFTER_MS`, also read without an
    event) and an element waiting (`readyState` < 3, not seeking, not ended) on media every
    SourceBuffer holds (`holdsAt`) for 5 s (`HELD_STUCK_MS`) ask `onStuck` once; the controller
    reopens at the target, counted like a stuck seek (`nextReopen`), then `playback-failed` with
    Retry. Decode-error reopens and `position()` use the target too.
  - A seek to exactly `duration` on a MediaSource whose pipelines appended through the end (a
    fast-forward streak clamps there) never completed on WebKit, and the stuck-seek watchdog only
    counted a target held inside a range: a spinner for good. It now also counts `appendedToEnd`,
    and a new player never starts in the last second (`startPoint`, `START_BEFORE_END_S`): its own
    first seek to `duration` hangs the same way.
  - Quick streaks lost steps: WebKit reads the running seek's target while a newer write waits,
    and a seek held until `ended` (`holdSeek`) left `currentTime` reading the end, so the next key
    computed from a stale time. `currentTime` now reads the held seek, else the written seek until
    it is done (`pendingSeek`, cleared by a `seeked` with no newer seek running, or a `timeupdate`
    while not seeking).
  - Reopening an ended stream for a seek (`reopen`) can make WebKit drop its cached end (the
    element reads 0), and that seek's restart then failed the player with `InvalidStateError`
    (~1 in 25 loop runs at first, rarer since): the error card, though Retry resumed at the
    target. The 0 is no signal: GStreamer reads 0 for a moment after most reopens and the seek still
    works (`e2e/seek-tail.spec.ts`), so handing such seeks to `onLostEnd` added reopens there. The
    failure is: an `InvalidStateError` from a pipeline within `END_REOPEN_FAIL_MS` (5 s) of that
    reopen, with no element error (`endReopenFailed`), asks `onStuck` (`end-reopen-failed`); the
    controller reopens at the target, counted like a stuck seek (`nextReopen`). A closed MediaSource
    keeps its own path (`media-closed`). e2e: the seek stress spec refuses the restart's `abort()`.
  - `fail()` saves the target first (`savePosition(at)`), so Retry resumes there, not at the last
    periodic save. Saves read `MsePlayer.position()`, never an element that lost its position.
  - The controller's `diagnostics()` carries `events`: the last 50 player events (`playerLog`,
    event-log.ts: seeks with from→to and the control, restarts, reopens with reason, target and
    count, guard and watchdog triggers, MediaSource/`ManagedMediaSource` events, element `emptied`,
    `waiting`, `stalled`, `seeked`, `ended`, `error`, phase and subtitle changes), URLs cut to
    origins. e2e: `e2e/seek-stress.spec.ts` (Chromium and WebKit; the core streak on the web seed
    and through the relay; `SEEK_STRESS=n` repeats it).
- **Video is never transcoded.** Copy when
  `MediaSource.isTypeSupported('video/mp4; codecs="' + await track.getCodecParameterString() + '"')`.
  Otherwise show `unsupported-video-codec`. Real-time software video encoding in a tab is not viable.
  This mostly hits HEVC: it plays on Safari and on Chrome/Edge with a hardware HEVC decoder
  (Windows/macOS/Android), and fails elsewhere (most Firefox, Linux). It also hits 10-bit H.264
  ("Hi10P", common in anime).
- **Audio** is copied when MSE accepts it in MP4 (AAC, MP3, Opus, FLAC; AC-3/E-AC-3 only on Safari
  and some Edge). Otherwise it is transcoded inside the same `Conversion`
  (`{ codec, sampleRate: 48000, bitrate: 128_000 }`, stereo through our own downmix, below). Decoders: WebCodecs, plus
  lazily imported `@mediabunny/ac3` (AC-3/E-AC-3) and `@mediabunny/dts` (DTS), registered on first
  need. Target codec: the first of Opus, AAC that `canEncodeAudio()` reports and MSE accepts in MP4.
  If neither, load `@mediabunny/aac-encoder` (wasm). Tracks with no decoder (e.g. TrueHD, or
  `codec === null`) are listed as unsupported. If no audio track is playable, play the video muted
  with a notice.
- **Downmix (2026-10-24): our own, not Mediabunny's.** A transcode keeps the decoded layout through
  Mediabunny's resampler (48 kHz only) and mixes it to stereo in the conversion's `process` step
  (`processedNumberOfChannels: 2`; `src/lib/player/downmix.ts`). Mediabunny's remix knows only 1, 2,
  4 and 6 channels; any other count keeps channels 0 and 1. So DTS 5.0, DTS-ES 6.1 and DTS-HD MA /
  E-AC-3 7.1 lost the centre: no dialogue (reported on a DTS track; DTS/AC-3/E-AC-3 5.1 were already
  right). Its 5.1 mix is not limited either. Ours is ITU-R BS.775: L' = L + 0.707·C + 0.707·(Ls +
  Lb) plus 0.5·Cs, R' likewise, LFE dropped, then a peak limiter at 0 dBFS (instant attack, 0.2 s
  release), which leaves anything under full scale untouched (stereo passes through as decoded).
  Decoded samples carry no channel layout: every decoder we use outputs FFmpeg's native (WAV/SMPTE)
  order (`@mediabunny/ac3` and `@mediabunny/dts` are FFmpeg, and WebCodecs uses the same order), so
  the layout comes from the channel count: 3 = 3.0, 4 = 4.0 (3/1: L R C Cs), 5 = 5.0, 6 = 5.1, 7 =
  6.1 (back centre), 8 = 7.1 (back pair, then sides). Ambiguous counts (2.1 or 3.0; 3.1, quad or
  3/1; 4.1 or 5.0) take the reading with a centre, so dialogue is never dropped or pushed to one
  side; a 3.1's LFE or a quad's right surround then reaches both outputs at −6 dB (a quad's left
  surround, read as C, at −3 dB). Reading the layout from the bitstream headers (AC-3
  `acmod`/`lfeon`, DTS `AMODE`) would settle those rare cases, at the cost of a packet read before
  every start. Checked by `e2e/surround.spec.ts`: a tone per channel in `surround.mkv`, measured per
  output with Web Audio.
- **Audio track switching** (`HTMLMediaElement.audioTracks` is not used anywhere):
  1. Cancel the audio conversion and `abort()` the audio SourceBuffer, keeping everything it has
     buffered. The old track plays on until the new one replaces it. Cutting it (all of it, or
     everything past `t + 1 s`) stalled playback whenever the new pipeline's first fragment took
     longer: an AC-3 → Opus start (decoder worker + wasm, encoder, a 1 s fragment) takes 0.5 s
     idle and 2–4 s on a busy machine.
  2. Call `changeType(mime)` if the new output codec differs (e.g. AAC copy → Opus transcode).
  3. Set `timestampOffset = t` and restart with `trim.start = t`, where `t = currentTime`. MSE
     drops the old frames each new fragment overlaps, so the buffer stays contiguous: new track up
     to where the pipeline is, old track after it. While the old media lies ahead, `sb.buffered`
     can't show how far the new pipeline got, so back-pressure follows the start of its latest
     fragment (`Mp4OutputFormat.onMoof`) until it passes the old buffered end. Video keeps playing
     without an audio gap.
     If the new track fails to start, the player goes back to the previous one.
     The default track is the user's last chosen language (`localStorage['webtor:audio-lang']`),
     else the `default`-flagged track, else the first one; unsupported tracks are skipped.
     The decision table is `decideAudio` / `pickTranscodeTarget` in `src/lib/player/codecs.ts`.
- **Loading:** `mediabunny` is imported dynamically when the first torrent is added; codec extensions
  load only when a track needs them (each is ~1–2 MB of wasm).

## Evidence (spike, headless Chromium 1248 arm64, 2026-10-18)

The 12 s fixture `e2e/fixtures/sample.mkv` (H.264, AAC + AC-3, SRT + ASS) came from a web seed and
went through MSE with the H.264 video copied and AC-3 transcoded to Opus. The 12 s of AC-3 took
466 ms (~25× realtime). A seek restarted at keyframe K=6 with `timestampOffset` and played
(readyState 4). Chromium there reported: `ac-3` in MSE no, Opus in MP4 yes, Opus encode yes,
AAC encode no.

## Rejected

- **Service worker + `file.streamURL`/`streamTo`:** it only plays what `<video>` plays natively
  (MP4/WebM with supported codecs). It has no MKV, no audio choice and no transcode, and adds a
  service worker scope to manage on Pages.
- **ffmpeg.wasm / libav.js:** 25–30 MB cores, slower, and threads need COOP/COEP (see 0001).
  Mediabunny does demux + mux in TS and loads codec wasm only when needed.
- **Canvas/WebCodecs/WebAudio rendering (e.g. MediaFox):** loses native `<video>` (hardware
  playback, PiP, AirPlay, iOS fullscreen) and forces us to own A/V sync.
- **mp4box.js / ebml-based custom remuxers:** this is exactly what Mediabunny already does,
  maintained and typed.
