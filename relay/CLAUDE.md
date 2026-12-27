# relay/ — webtor-relay (Go)

Go module `github.com/alexeychikk/webtor/relay`; Go version comes from the root `mise.toml`. API
contract and rationale: `docs/decisions/0006-regular-peers-relay.md`. The TS side of the URL
contract is `src/lib/torrent/relay.ts`: change both together. Flags and behaviour: `README.md`
(keep its flag table in sync with `cmd/webtor-relay/main.go`).

- Checks: `gofmt -l .` (must print nothing), `go vet ./...`, `go test ./...`. Builds must stay
  `CGO_ENABLED=0` (static binaries for every OS).
- `internal/relay`: HTTP handlers over one `*torrent.Client`. The handler checks the first path
  segment against the token (constant time) and strips it, so API routes are `/v1/...` and request
  logging never sees the token. Everything else goes to `Options.App` (`internal/webapp`).
  CORS is `*` on the API only, because the token is the access control. Keep handlers thin and
  put decisions (path mapping, ranges, links) in pure functions with table tests.
- Every request takes a torrent with `acquire`/`existing` (counts it as active) and gives it back
  with `release`. Torrents with an active request are never dropped; the janitor drops idle ones.
- Storage: `relay.NewStorage` (per-infohash dir, hashed file names, in-memory piece completion), so
  deleting `TorrentDir` after a drop is always safe.
- Don't `slog.SetDefault` to a debug logger: anacrolix storage logs to the default logger, and its
  debug output (lines per piece read/write) slows streaming down several times.
- `watchStall` (per web seed request) re-requests pieces through `nudge` when neither the request
  nor the torrent got data for `stallCheck` (3 s). It toggles download off and on, the only public
  call that cancels the stuck requests (toggling upload or closing connections doesn't help);
  `progressReader` retries the "downloading disabled" read error that this causes meanwhile.
- The web seed path follows WebTorrent's `lib/webconn.js`: the bare URL for single-file torrents,
  `URL + "<name>/<path>"` (not percent-encoded) for multi-file ones. See `ResolveWebseedPath`.
- Tests that need a swarm use `internal/seedtest` (TCP-only loopback seeder, file or directory)
  with the magnet's `x.pe=`. Never depend on the public internet in tests; the platform sandbox only
  allows outbound TCP 80/443 (`scripts/measure.sh` is for real networks).
- Video conversion (`transcode.go`, ADR 0007 §2–3): one ffmpeg per job, reading the torrent file
  from a per-job loopback listener (`127.0.0.1:0`, random path), so the token never reaches argv.
  The job's lifetime is its request's: `CommandContext` on the request context (process group on
  Unix, `proc_unix.go`), the handler holds `existing`/`release`, `Server.jobs` keys jobs by
  torrent + file (same key replaces, others over `MaxJobs` get 429). A job ended by anything but a
  clean ffmpeg exit aborts the response (`http.ErrAbortHandler`), so the app never mistakes it for
  the end of the video. `watchJobIdle` kills a job without output for `IdleTimeout` and unblocks a
  Write stuck on a client that stopped reading. ffmpeg tests need `WEBTOR_RELAY_FFMPEG` or ffmpeg on
  `PATH` (skipped otherwise); a static build (e.g. johnvansickle.com) works in the sandbox.
  `testExtraInputArgs` (`-readrate 1`) keeps a 12 s fixture's job alive through a test.
- Tracker URLs (magnet `tr=`, a .torrent's announce list, the default list) pass `usableTrackers`
  (`trackers.go`) before anacrolix sees them: v1.61 panics, printing the URL, on userinfo (removed:
  it can't send it), an unknown scheme or a URL that changes through `url.Parse` + `String`
  (dropped). `addSpec` recovers a library panic during the add (500, value never logged, half-added
  torrent dropped). The library's log lines go through `ScrubURLs` (URLs → scheme + host).
- The library's logger goes through `QuietReadErrors`: it drops the Error-level read failures that
  normal streaming causes (cancelled web seed reads, the nudge). Extend it rather than raising the
  level when the library gets noisier.
- Release: `scripts/release-relay.sh` (root `CLAUDE.md`). Container defaults come from `-ldflags`
  (`main.defaultListen`, `main.defaultDataDir`) in both `.ko.yaml` and `Dockerfile`. The images'
  ffmpeg is pinned in `scripts/relay-ffmpeg.sh` (both use it); its version is the base image tag in
  `.ko.yaml` (the release script checks they match).
- Readahead (`prefetchFrom`, ADR 0006 "Throughput") is a window of pieces raised with
  `DownloadPieces` and trimmed with `CancelPieces` (`nextWindow`), not a parked `Reader`: anacrolix
  wants nothing for a reader that only seeked (`piecesUncached` zeroes its readahead). Its size is
  `AdaptiveReadahead` (30 s of the served rate, between `-readahead` and `-max-readahead`).
  anacrolix never takes back a request it sent, whatever the priorities later say, so the window
  must never get ahead of a read (ADR 0006 "A slow swarm starved the browser's reads"): it moves
  only after the read (`defer prefetchFrom`, not after a read the page aborted: a file switch or
  seek away); a read outside it drops it and re-requests
  (`leaveWindow`); a read starved behind it drops it for `windowHold` (`unstarve`, from
  `watchStall`). Tests of a slow swarm: `seedtest.StartWith(path, Options{UploadRate: …})`, or
  `tcp-seeder -upload-rate <bytes/s>` for the browser.
- Diagnostics (`diagnostics.go`, `eventlog.go`, `logthrottle.go`; ADR 0006): `Diagnostics` keeps
  bounded `eventLog` rings (count + bytes) per torrent (`register`/`unregister` with the entry) and
  globally; add events with `s.diag.event(ih, kind, k, v…)`, never per piece or per request (web
  seed reads go to counters; a read gets an event only when slow, incomplete or the first). Peer
  addresses only through `MaskAddr`, trackers through `TrackerHost`/`scrubURLs`. `Instrument(cfg)`
  before `torrent.NewClient` and `InstrumentClient(cl)` after (counting dialers); the test harness
  does both. Stdout lines that can repeat go through `s.throttle`/`ThrottleLog` (one per key a minute).
- Rates in `/stats` come from `rateMeter`s (5 s window) sampled on each `/stats` call: from swarm
  (`BytesReadUsefulData`), to peers (`BytesWrittenData`), served (`entry.served`, counted by
  `progressReader` and the transcode writer). Bump `APIVersion` and `src/lib/torrent/relay.ts`
  together when the JSON changes.
- `scripts/bench-webtorrent.mjs` measures loopback throughput through WebTorrent in Chromium (see
  the root Playwright setup). Knobs: `BENCH_RTT_MS` (page↔relay delay proxy), `BENCH_SWARM_RTT_MS`
  (relay↔seeder), `BENCH_PIECE`, `BENCH_WEB_CONNS` (`maxWebConns`), `BENCH_URLS`, `BENCH_RELAY_ARGS`.
- VPN (`internal/vpn`, ADR 0013): WireGuard in userspace (wireguard-go on gVisor's stack), off without
  `-vpn-token`. `Options.VPN` is mounted under `/{VPNToken}/`, apart from the relay token's API. Keys,
  the UAPI config and device configs are secrets: never in an error or a log line. Devices reach
  public addresses only (`allowed`); keep new address ranges in `blocked`. `forward.go`'s UDP handler
  runs on the stack's receive path and must not block. Tests run a real WireGuard client over loopback
  (`Options.route` maps a documentation address to 127.0.0.1). gVisor's version is the one
  wireguard-go's `tun/netstack` asks for: upgrade the two together.
- On Windows many `internal/relay` tests fail for lack of file semantics (locked `.torrent.bolt.db`, `?`
  in names), not the code; run them on Linux: `docker run --rm -v <repo>/relay:/src -w /src golang:1.27 go test ./...`.
- No GitHub Actions (root `CLAUDE.md`).
