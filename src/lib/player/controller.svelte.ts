/**
 * Drives one playback: torrent → file pick → MsePlayer, plus the status the UI shows
 * (phase, stats, notices, fatal error). One instance per page; `load()` replaces what is playing,
 * `selectFile()` swaps the file within the same torrent (a fresh MsePlayer, same torrent).
 */
import type { Torrent } from 'webtorrent/dist/webtorrent.min.js';
import { closableSource, torrentByteSource, type ClosableSource } from '../torrent/byte-source';
import {
  addRelayTorrent,
  addTorrent,
  addTorrentFile,
  destroyTorrent,
  evictPieces,
  storedBytes,
  verifiedBytes,
} from '../torrent/client';
import { windowBudget } from '../torrent/piece-window';
import { cancelUnwantedRequests } from '../torrent/request-cancel';
import {
  listSubtitleFiles,
  listVideoFiles,
  pickVideoFile,
  type VideoFileListEntry,
} from '../torrent/files';
import {
  mergeRelayStats,
  relayEndpoints,
  relayErrorDetail,
  relayTorrentRef,
  type RelayStats,
} from '../torrent/relay';
import {
  fetchRelayInfo,
  fetchRelayMetainfo,
  fetchRelayStats,
  fetchRelayTranscode,
  RelayRequestError,
} from '../torrent/relay-client';
import { relaySettings } from '../torrent/relay-settings.svelte';
import { SubtitleManager } from '../subtitles/manager.svelte';
import {
  EmbeddedSubtitleScan,
  assHeaderOf,
  embeddedKey,
  embeddedTrackInfo,
  readEmbeddedHeader,
  readFontAttachments,
} from '../subtitles/mkv/embedded';
import { isTorrentId } from '../torrent/trackers';
import { boundedMagnet } from '../history/history';
import { saveTorrentFile } from '../history/torrent-files';
import { rememberAudioLanguage } from './audio-preference';
import { browserFeatures, originsOnly, pushWarning } from './diagnostics';
import { playerLog, secs } from './event-log';
import { PlaybackQuality, watchLongTasks, type QualitySummary } from './playback-quality';
import { PlaybackError, type PlaybackErrorCode } from './errors';
import { HDR_DISPLAY_QUERY, toneMapped, type HdrFormat } from './hdr';
import { MsePlayer, mediaSourceClass, type BufferInfo } from './mse-player';
import type { RemoteVideo } from './remote-video';
import { downloadedTimes } from './byte-time';
import {
  downloadedBytes,
  reopenAt,
  sameRanges,
  seekWhileReopening,
  type FractionRanges,
} from './seek';
import type { AudioTrackInfo, ByteSource, TorrentStats } from './types';
import {
  RELAY_STATS_MAX_MISSES,
  STALLED_NOTICES,
  nextDecodeReopen,
  nextReopen,
  nextStarvedFor,
  nextRelaySamples,
  relayFlowOf,
  stalledNotice,
  watchdogNotice,
  type RelaySample,
} from './watchdog';
import {
  audioRef,
  matchAudioTrack,
  readUpload,
  readWatch,
  resumePoint,
  subtitleRef,
  watchKey,
  writeUpload,
  writeWatch,
  type WatchSource,
} from './watch-state';

/**
 * - `connecting`: looking for peers / metadata (with a relay: waiting for the relay's metainfo)
 * - `metadata`: torrent info known, reading the video file's header
 * - `buffering`: the player waits for data
 * - `playing` / `paused`
 * - `error`: fatal, `error` says why
 */
export type Phase =
  'idle' | 'connecting' | 'metadata' | 'buffering' | 'playing' | 'paused' | 'error';

const TICK_MS = 1000;
/** What the piece store may hold (ADR 0012); `deviceMemory` exists in Chromium only. */
const WINDOW_BYTES = windowBudget(
  (globalThis.navigator as (Navigator & { deviceMemory?: number }) | undefined)?.deviceMemory,
);

declare global {
  /** e2e: bytes the piece store held at the last tick (ADR 0012). */
  var __webtorStoredBytes: number | undefined;
  /** e2e: the playing file's kept bytes `[start, end)` at the last tick; null = everything. */
  var __webtorKeepRange: { start: number; end: number } | null | undefined;
  /** e2e: the held byte ranges of the playing file the seek bar's layer was drawn from. */
  var __webtorHeldBytes: readonly { start: number; end: number }[] | undefined;
  /** e2e: the playing file's stutter counters (playback-quality.ts). */
  var __webtorPlaybackQuality: (() => QualitySummary) | undefined;
}
const RELAY_STATS_MS = 2000;
const NO_STATS: TorrentStats = { numPeers: 0, downloadSpeed: 0, uploadSpeed: 0, progress: 0 };
const HAVE_FUTURE_DATA = 3;
const HAVE_METADATA = 1;
/** The playback position is saved this often while playing (and on pause, seek, page hide). */
const SAVE_POSITION_MS = 5000;
/** The "Resumed at" toast goes once the playhead is this far from where it resumed. */
const RESUME_TOAST_S = 15;
/**
 * A player failure this soon after the page came back from the background opens the file again
 * (once) instead of failing: the browser may tear the media down as it resumes the page.
 */
const BACK_GRACE_MS = 5000;
/** Hidden this long with no peer left: the torrent is loaded again on its return (`afterBackground`). */
const LONG_AWAY_MS = 60_000;
/** Notices about the torrent, not the file: they survive a file switch. */
const TORRENT_NOTICES: readonly PlaybackErrorCode[] = ['no-webrtc', 'no-peers', ...STALLED_NOTICES];
/** Opened .torrent files that got the relay's web seed (ADR 0007 §2). */
const withRelayWebseed = new WeakSet<Torrent>();

/** A reopen in progress (`reopenFile`): where it starts, moved by seeks until the player has them. */
interface Reopen {
  at: number | null;
  play: boolean;
  count: number;
  release(): void;
}

/** A magnet link or info hash, or the bytes of a .torrent file the user opened. */
export type TorrentInput = string | Uint8Array;

/** Cheap sanity check before WebTorrent parses it: a .torrent is a bencoded dictionary. */
const looksLikeTorrentFile = (bytes: Uint8Array) =>
  bytes.length > 0 && bytes.length <= 16 * 1024 * 1024 && bytes[0] === 0x64; /* 'd' */

export class PlayerController {
  #phase = $state<Phase>('idle');
  get phase(): Phase {
    return this.#phase;
  }
  set phase(next: Phase) {
    if (next !== this.#phase) playerLog.add('phase', next);
    this.#phase = next;
  }
  stats = $state<TorrentStats>({ numPeers: 0, downloadSpeed: 0, uploadSpeed: 0, progress: 0 });
  /** Non-fatal conditions (`no-peers`, `stalled`, `no-playable-audio`, …). */
  notices = $state<PlaybackErrorCode[]>([]);
  /** The number in a relay stalled notice's message (`stalledNotice`). */
  stalledDetail = $state<string | undefined>(undefined);
  error = $state<PlaybackError | null>(null);
  fileName = $state<string | null>(null);
  audioTracks = $state<readonly AudioTrackInfo[]>([]);
  /** Selected audio track (`AudioTrackInfo.id`); `null` when the video plays muted. */
  audioTrackId = $state<number | null>(null);
  /** Codec the audio SourceBuffer gets (`aac`, `opus`, …): differs from the track's when transcoded. */
  audioCodec = $state<string | null>(null);
  /** Subtitle selector state; sources are reset with every `load()`. */
  readonly subtitles = new SubtitleManager();
  /** This playback goes through the user's relay (docs/decisions/0006). */
  viaRelay = $state(false);
  /** Video files of the torrent (playable and greyed-out unsupported ones), once its info is known. */
  files = $state<readonly VideoFileListEntry[]>([]);
  /** Index into the torrent's files of the file being played (`#file=`). */
  fileIndex = $state<number | null>(null);
  /** Magnet for the URL hash: the input, or for an opened .torrent file its magnet once known. */
  magnet = $state<string | null>(null);
  /** Lower-case info hash of the loaded torrent, once known (the history's "Now playing"). */
  infoHash = $state<string | null>(null);
  /** Downloaded parts of the playing file (fractions of its duration) for the seek bar; 1 s tick. */
  downloaded = $state<FractionRanges>([]);
  /** Buffer window and quota hits of the playing file (stats panel); 1 s tick, null without a file. */
  buffer = $state<BufferInfo | null>(null);
  /** Element time this file resumed at (watch state), for the "Resumed at" toast; null = none. */
  resumedAt = $state<number | null>(null);
  /** HDR format of the playing video (stats panel chip, ADR 0010); null = SDR or no file. */
  hdr = $state<HdrFormat | null>(null);

  /** Bumped by every load, file switch, stop and failure: async work of an older one bails out. */
  private run = 0;
  private input: TorrentInput | null = null;
  private torrent: Torrent | null = null;
  private player: MsePlayer | null = null;
  /** The open file's byte source: closed with the file, so its pending reads let go. */
  private source: ClosableSource | null = null;
  private embedded: EmbeddedSubtitleScan | null = null;
  private video: HTMLVideoElement | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private videoEvents: AbortController | null = null;
  private startedAt = 0;
  private starvedFor = 0;
  /** Stutter counters of the file playing (playback-quality.ts), for "Copy diagnostics". */
  private quality = new PlaybackQuality();
  /** It played since the last open or seek: a `waiting` now is a stall, not a load. */
  private playedSinceSeek = false;
  private lastDownloaded = 0;
  private relayAbort: AbortController | null = null;
  private relayTimer: ReturnType<typeof setInterval> | undefined;
  private relayStats: RelayStats | null = null;
  private relayMisses = 0;
  private relaySamples: RelaySample[] = [];
  /** The torrent's last warnings and errors (bounded), for "Copy diagnostics". */
  private warnings: string[] = [];
  /** Watch-state key (watch-state.ts) of the file playing; null when none. */
  private watch: string | null = null;
  /**
   * Watch-state key the user removed from the history while it was open (`forget`): a reopen of
   * the same file (`reopenFile`) doesn't write it again. Cleared by `load`/`selectFile`.
   */
  private forgotten: string | null = null;
  private positionSavedAt = 0;
  /** The page went hidden while a file was open: when, and whether it was playing. */
  private away: { since: number; play: boolean } | null = null;
  /** The page came back (`afterBackground`): when, and whether to play (`failWhileAway`). */
  private back: { at: number; play: boolean } | null = null;
  /** The history `source` last written for the file playing (JSON), so it is written once. */
  private sourceSaved: string | null = null;

  constructor() {
    // The user's subtitle choices are remembered per video (the defaults it applies are not).
    this.subtitles.listener = {
      choice: (track, upload) => {
        playerLog.add('subtitles', track ? track.key : 'off');
        if (!this.watch) return;
        writeWatch(this.watch, { subtitle: track ? subtitleRef(track) : null });
        if (upload) writeUpload(this.watch, upload);
      },
      delay: (delay) => {
        if (this.watch) writeWatch(this.watch, { delay });
      },
    };
  }

  /**
   * Starts playing `input` (magnet, info hash or .torrent bytes) in `video`, replacing the current
   * playback. `fileIndex` (from `#file=`) picks the file when it is playable; else the largest video.
   */
  load(input: TorrentInput, video: HTMLVideoElement, fileIndex: number | null = null) {
    return this.start(input, video, fileIndex, []);
  }

  /**
   * Plays another file of the torrent: the current MsePlayer (MediaSource, SourceBuffers,
   * conversions) and subtitle sources are torn down and a fresh one opens on the same torrent.
   * After a fatal error the torrent is gone, so it is loaded again on that file.
   */
  async selectFile(index: number): Promise<void> {
    const entry = this.files.find((f) => f.index === index);
    const video = this.video;
    if (!entry || entry.kind !== 'playable' || !video || this.input === null) return;
    const torrent = this.torrent;
    if (!torrent || this.phase === 'error') {
      return this.start(this.input, video, index, this.files);
    }
    if (index === this.fileIndex) return;
    const run = ++this.run;
    this.closeFile();
    setTimeout(() => cancelUnwantedRequests(torrent), 0);
    this.forgotten = null;
    this.phase = 'metadata';
    this.starvedFor = 0;
    this.lastDownloaded = verifiedBytes(torrent);
    await this.openFile(run, torrent, index);
  }

  private async start(
    input: TorrentInput,
    video: HTMLVideoElement,
    fileIndex: number | null,
    files: readonly VideoFileListEntry[],
  ): Promise<void> {
    // Synchronously, before any await: the old playback is gone and this one owns `run`, so a load
    // superseded while it waits bails out, and the page never shows the idle (landing) view between
    // two torrents. The old torrent's destroy goes on; adding the new one waits for it (bounded).
    void this.teardown();
    const run = ++this.run;
    const stale = () => run !== this.run;
    playerLog.reset();
    playerLog.add('load', typeof input === 'string' ? 'magnet' : 'torrent-file');
    this.forgotten = null;
    this.input = input;
    this.video = video;
    this.subtitles.attach(video);
    this.phase = 'connecting';
    this.error = null;
    this.notices = [];
    this.fileName = null;
    this.files = files;
    this.fileIndex = files.length ? fileIndex : null;
    this.magnet = typeof input === 'string' ? input.trim() : null;
    this.infoHash = null;
    this.resetFileState();
    this.stats = NO_STATS;
    // An opened .torrent already has the info dict, so it goes straight to WebTorrent.
    const relayBase = typeof input === 'string' ? relaySettings.base : null;
    this.viaRelay = relayBase !== null;
    this.relayStats = null;
    this.relayMisses = 0;
    this.relaySamples = [];

    const valid = typeof input === 'string' ? isTorrentId(input) : looksLikeTorrentFile(input);
    if (!valid) return this.fail(new PlaybackError('invalid-input'));
    if (!mediaSourceClass()) return this.fail(new PlaybackError('no-mse'));
    // Web seeds and xs= still work without WebRTC, so this is a notice, not a failure.
    if (typeof RTCPeerConnection === 'undefined') this.notices = ['no-webrtc'];

    let torrent: Torrent;
    try {
      let added: Torrent | null;
      if (typeof input !== 'string') added = await addTorrentFile(input, stale);
      else if (relayBase) added = await this.addViaRelay(run, input, relayBase);
      else added = await addTorrent(input, stale);
      if (!added) return;
      torrent = added;
    } catch (err) {
      if (run === this.run) {
        this.fail(
          err instanceof PlaybackError ? err : new PlaybackError('torrent-failed', String(err)),
        );
      }
      return;
    }
    if (run !== this.run) return void destroyTorrent(torrent);
    this.torrent = torrent;
    this.startedAt = performance.now();
    this.starvedFor = 0;
    this.lastDownloaded = verifiedBytes(torrent);
    this.warnings = [];
    this.quality.reset();
    torrent.on('verified', (i) => {
      if (torrent === this.torrent) this.quality.verifiedPiece(i, torrent.pieceLength);
    });
    const warn = (err: unknown) => {
      if (torrent === this.torrent) {
        pushWarning(this.warnings, performance.now() - this.startedAt, err);
      }
    };
    torrent.on('error', (err) => {
      warn(err);
      if (torrent !== this.torrent) return;
      // WebTorrent's word for a .torrent file it cannot parse.
      const unreadable = typeof input !== 'string' && /invalid torrent/i.test(String(err));
      this.fail(new PlaybackError(unreadable ? 'invalid-input' : 'torrent-failed', String(err)));
    });
    torrent.on('warning', (err) => {
      warn(err);
      console.warn('torrent:', err);
    });
    torrent.on('metadata', () => {
      if (torrent === this.torrent && this.phase === 'connecting') this.phase = 'metadata';
    });
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), TICK_MS);

    if (!torrent.ready) {
      await new Promise<void>((resolve) => torrent.once('ready', () => resolve()));
      if (run !== this.run) return;
    }
    this.phase = 'metadata';
    this.files = listVideoFiles(torrent.files);
    this.infoHash = torrent.infoHash.toLowerCase();
    if (typeof input !== 'string') {
      this.magnet = torrent.magnetURI;
      // The history reopens it from these bytes (its magnet can't get the metadata without peers).
      void saveTorrentFile(torrent.infoHash, input);
    }

    const pick = pickVideoFile(torrent.files, fileIndex);
    if (!pick.ok) return this.fail(new PlaybackError(pick.code));
    await this.openFile(run, torrent, pick.file.index);
  }

  /** Opens file `index` of `torrent` in a new MsePlayer, with its sidecar subtitles. */
  private async openFile(
    run: number,
    torrent: Torrent,
    index: number,
    reopen?: Reopen,
  ): Promise<void> {
    const video = this.video!;
    const file = torrent.files[index]!;
    this.fileIndex = index;
    this.fileName = file.name;
    if (!reopen) this.quality.reset();
    this.playedSinceSeek = false;
    // What the user picked for this video last time, and where they were (watch-state.ts).
    const watch = watchKey(torrent.infoHash, file.path);
    // Removed from the history during this open: a reopen (stuck seek) keeps it forgotten.
    this.watch = watch === this.forgotten ? null : watch;
    const stored = readWatch(watch);
    this.subtitles.restore(stored?.subtitle, stored?.delay);
    if (stored?.subtitle?.kind === 'upload') {
      const upload = readUpload(watch);
      if (upload) this.subtitles.restoreUpload(upload.name, upload.text);
    }
    this.subtitles.addSidecars(listSubtitleFiles(torrent.files, file.name), async (entry) => {
      const sidecar = torrent.files[entry.index];
      if (!sidecar) throw new Error(`no file ${entry.index}`);
      return new Uint8Array(await sidecar.arrayBuffer());
    });

    const source = closableSource(torrentByteSource(file));
    this.source = source;
    // A reopened player that completed a seek or played on ends the row of reopens (`nextReopen`).
    let recovered = false;
    let player: MsePlayer;
    try {
      player = await MsePlayer.open(video, source, {
        windowBytes: WINDOW_BYTES,
        onError: (err) => {
          if (run !== this.run) return;
          playerLog.add('player-error', `${err.code} ${err.detail ?? ''}`);
          if (!this.failWhileAway(err)) this.fail(err);
        },
        isStale: () => run !== this.run,
        remoteVideo: relaySettings.base
          ? () => this.relayVideo(relaySettings.base!, torrent, index)
          : undefined,
        onNotice: (code) => {
          if (run === this.run && !this.notices.includes(code)) {
            this.notices = [...this.notices, code];
          }
        },
        restoreAudio: (tracks) => matchAudioTrack(tracks, stored?.audio),
        startAt: (duration) => (reopen ? reopen.at : resumePoint(stored?.position, duration)),
        // The reopen's target stays on the element until the new player handles seeks itself.
        startMoved: () => {
          if (!reopen) return undefined;
          reopen.release();
          return reopen.at;
        },
        onLostEnd: (t, play) => {
          if (run === this.run) void this.reopenFile('lost-end', t, 0, play);
        },
        onDecodeError: (t) => {
          if (run !== this.run) return;
          const count = nextDecodeReopen(reopen?.count ?? 0, recovered, reopen?.at ?? 0, t);
          if (count !== null) void this.reopenFile('decode-error', t, count);
          else this.fail(new PlaybackError('playback-failed', video.error?.message || undefined));
        },
        onStuck: (t, play, trigger) => {
          if (run !== this.run) return;
          // Hidden: the return opens it again (`afterBackground`: the player is no longer alive).
          if (document.visibilityState === 'hidden') {
            this.away ??= { since: performance.now(), play };
            return;
          }
          const count = nextReopen(reopen?.count ?? 0, recovered);
          if (count !== null) void this.reopenFile(trigger, t, count, play);
          else
            this.fail(
              new PlaybackError('playback-failed', `the player kept stopping (${trigger})`),
              t,
            );
        },
        onFrozen: (t, rendered) => {
          if (run !== this.run) return;
          const count = nextReopen(reopen?.count ?? 0, recovered && rendered);
          if (count !== null) void this.reopenFile('frozen', t, count);
          else
            this.fail(
              new PlaybackError('playback-failed', `the picture froze at ${t.toFixed(1)} s`),
              t,
            );
        },
        onStuckSeek: (t) => {
          if (run !== this.run) return;
          const count = nextReopen(reopen?.count ?? 0, recovered);
          if (count !== null) void this.reopenFile('stuck-seek', t, count);
          else
            this.fail(
              new PlaybackError(
                'playback-failed',
                `the browser never finished a seek to ${t.toFixed(1)} s`,
              ),
              t,
            );
        },
      });
    } catch (err) {
      if (run === this.run) {
        this.fail(err instanceof PlaybackError ? err : new PlaybackError('playback-failed'));
      } else {
        source.close();
      }
      return;
    }
    if (run !== this.run) {
      source.close();
      return player.destroy();
    }
    this.player = player;
    this.notices = [...this.notices, ...player.notices];
    this.audioTracks = player.audioTracks;
    this.audioTrackId = player.audioTrackId;
    this.audioCodec = player.audioCodec;
    this.resumedAt = reopen ? null : player.resumedAt;
    this.phase = 'buffering';
    this.watchVideo(video);
    this.hdr = player.hdr;
    this.watchDisplay();
    if (reopen) this.watchRecovery(video, () => (recovered = true));
    void this.listEmbeddedSubtitles(run, source, player, video);
    if (reopen && !reopen.play) return this.updatePhase();
    video.play().catch((err: unknown) => {
      // Autoplay blocked (no user gesture, e.g. #magnet= on page load): wait for the play button.
      if (run === this.run && (err as Error)?.name === 'NotAllowedError') this.updatePhase();
    });
  }

  /**
   * Matroska/WebM: lists the embedded subtitle tracks (the header is already downloaded by now) and
   * sets up their cluster scan, which runs while one of them is selected. Never fatal.
   */
  private async listEmbeddedSubtitles(
    run: number,
    file: ByteSource,
    player: MsePlayer,
    video: HTMLVideoElement,
  ) {
    const once = player.windowed(file, 'once');
    let header;
    try {
      header = await readEmbeddedHeader(once);
    } catch (err) {
      console.warn('subtitles: no embedded tracks:', err);
      if (run === this.run) this.subtitles.listingDone();
      return;
    }
    if (run !== this.run) return;
    if (!header || header.subtitleTracks.length === 0) return this.subtitles.listingDone();
    const scan = new EmbeddedSubtitleScan(
      player.windowed(file, 'scan'),
      header,
      video,
      player.startTime,
      {
        onCues: (key, cues) => this.subtitles.appendCues(key, cues),
        onError: (err) => {
          console.warn('subtitles: embedded scan failed:', err);
          playerLog.add('subtitle-scan-error', String(err));
          this.subtitles.embeddedFailed();
        },
      },
      once,
    );
    this.embedded = scan;
    const headers = new Map<string, string>();
    for (const track of header.subtitleTracks) {
      const ass = assHeaderOf(track);
      if (ass !== null) headers.set(embeddedKey(track.number), ass);
    }
    let fonts: Promise<Uint8Array[]> | null = null;
    this.subtitles.addEmbedded(
      header.subtitleTracks.map(embeddedTrackInfo),
      (key) => scan.setActive(key !== null),
      { headers, fonts: () => (fonts ??= readFontAttachments(once, header)) },
    );
    this.subtitles.listingDone();
  }

  /**
   * A seek got stuck in the browser (`onStuckSeek`, WebKit): the same file again in a new
   * MsePlayer, at `t`, playing if it was. `count` reopens in a row: after `MAX_REOPENS` a stuck
   * seek fails the open (an error with Retry, never an endless spinner). Also after the element
   * lost its end (`onLostEnd`), at the seek's target, playing if `play`, and after a decode error
   * (`onDecodeError`), counted like a stuck seek (`nextDecodeReopen`).
   */
  private async reopenFile(reason: string, t: number, count: number, play?: boolean) {
    const torrent = this.torrent;
    const index = this.fileIndex;
    const video = this.video;
    if (!torrent || index === null || !video) return;
    play ??= !video.paused;
    playerLog.add('reopen', `${reason} →${secs(t)} #${count}${play ? ' play' : ''}`);
    const run = ++this.run;
    this.closeFile(t);
    this.phase = 'buffering';
    const reopen: Reopen = { at: reopenAt(t), play, count, release: () => {} };
    reopen.release = seekWhileReopening(video, reopen);
    try {
      await this.openFile(run, torrent, index, reopen);
    } finally {
      reopen.release();
    }
  }

  /**
   * Tears down the playing file (MsePlayer and its SourceBuffers, subtitle sources), keeps the
   * torrent. `at`: the position to remember (a reopen's target), else the player's.
   */
  private closeFile(at?: number) {
    this.savePosition(at);
    this.videoEvents?.abort();
    this.videoEvents = null;
    this.player?.destroy();
    this.player = null;
    this.embedded?.destroy();
    this.embedded = null;
    this.closeSource();
    this.subtitles.reset();
    this.fileName = null;
    this.resetFileState();
    this.notices = this.notices.filter((n) => TORRENT_NOTICES.includes(n));
  }

  /** Takes back every read of the open file still waiting for pieces. */
  private closeSource() {
    this.source?.close();
    this.source = null;
  }

  private resetFileState() {
    this.watch = null;
    this.away = null;
    this.back = null;
    this.sourceSaved = null;
    this.resumedAt = null;
    this.hdr = null;
    this.downloaded = [];
    this.buffer = null;
    this.audioTracks = [];
    this.audioTrackId = null;
    this.audioCodec = null;
  }

  /** Switches the audio track (video keeps playing) and remembers its language for next time. */
  async selectAudioTrack(id: number): Promise<void> {
    const player = this.player;
    const track = this.audioTracks.find((t) => t.id === id);
    if (!player || !track || id === this.audioTrackId) return;
    this.audioTrackId = id;
    const others = () => this.notices.filter((n) => n !== 'audio-convert-failed');
    try {
      await player.selectAudioTrack(id);
      if (player !== this.player) return;
      rememberAudioLanguage(track.language);
      if (this.watch) writeWatch(this.watch, { audio: audioRef(track) });
      this.notices = others();
    } catch (err) {
      if (player !== this.player) return;
      console.warn(err);
      this.notices = [...others(), 'audio-convert-failed'];
    }
    // A newer switch may have superseded this one; show what the player actually plays.
    this.audioTrackId = player.audioTrackId;
    this.audioCodec = player.audioCodec;
  }

  /**
   * The relay joins the swarm (TCP/uTP/DHT/trackers) and hands over the info dict; WebTorrent then
   * gets the data through the relay's web seed, plus any WebRTC peers. The relay's swarm stats are
   * polled for the UI from the start, so "finding peers" shows how many it found.
   */
  private async addViaRelay(run: number, input: string, base: string): Promise<Torrent | null> {
    const ref = relayTorrentRef(input);
    if (!ref) throw new PlaybackError('invalid-input');
    const urls = relayEndpoints(base, ref.infoHash, ref.magnetQuery);
    const abort = new AbortController();
    this.relayAbort = abort;
    let polling = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      const stats = await fetchRelayStats(urls.stats, abort.signal);
      polling = false;
      if (abort.signal.aborted || run !== this.run) return;
      this.relayMisses = stats ? 0 : this.relayMisses + 1;
      if (!stats) {
        if (this.relayMisses >= RELAY_STATS_MAX_MISSES) {
          this.relayStats = null;
          this.relaySamples = [];
        }
        return;
      }
      this.relayStats = stats;
      if (stats.totals) {
        this.relaySamples = nextRelaySamples(this.relaySamples, {
          at: performance.now(),
          ...stats.totals,
        });
      }
      if (!this.torrent) this.stats = mergeRelayStats(NO_STATS, 0, stats);
    };
    this.relayTimer = setInterval(() => void poll(), RELAY_STATS_MS);
    const torrentFile = await fetchRelayMetainfo(urls.metainfo, abort.signal);
    if (run !== this.run) return null;
    void poll();
    return addRelayTorrent(torrentFile, input, [urls.webseed, ...ref.ws], () => run !== this.run);
  }

  /**
   * The relay's H.264 conversion of file `index` (ADR 0007 §2), for video the browser can't decode.
   * Rejects with `relay-transcode-unavailable` when the relay has no ffmpeg (or predates api 2).
   */
  private async relayVideo(base: string, torrent: Torrent, index: number): Promise<RemoteVideo> {
    let available: boolean;
    try {
      available = (await fetchRelayInfo(relayEndpoints(base, '').info)).transcode.available;
    } catch (err) {
      if (!(err instanceof RelayRequestError)) throw err;
      const f = err.failure;
      const unreachable = f.kind === 'network' || f.kind === 'timeout';
      throw new PlaybackError(
        unreachable ? 'relay-unreachable' : 'relay-error',
        relayErrorDetail(f),
      );
    }
    if (!available) throw new PlaybackError('relay-transcode-unavailable');
    const urls = relayEndpoints(base, torrent.infoHash);
    const input = this.input;
    // How the relay gets the torrent: the magnet (it joins the swarm) or the opened .torrent.
    let register: (signal?: AbortSignal) => Promise<unknown>;
    if (this.viaRelay) {
      const ref = typeof input === 'string' ? relayTorrentRef(input) : null;
      if (!ref) throw new PlaybackError('relay-error', 'no magnet for this torrent');
      const metainfo = relayEndpoints(base, ref.infoHash, ref.magnetQuery).metainfo;
      register = (signal) => fetchRelayMetainfo(metainfo, signal);
    } else {
      // An opened .torrent skipped the relay (ADR 0006): hand it the file first (again after a file
      // switch: the relay may have dropped it), and let WebTorrent read through its web seed.
      if (!(input instanceof Uint8Array)) {
        throw new PlaybackError('relay-error', 'no .torrent for this torrent');
      }
      register = (signal) => fetchRelayMetainfo(urls.metainfo, signal, new Uint8Array(input));
      await register();
      if (torrent === this.torrent && !withRelayWebseed.has(torrent)) {
        withRelayWebseed.add(torrent);
        torrent.addWebSeed(urls.webseed);
      }
    }
    return {
      // A relay restart or a long pause drops the torrent there: register it again, then retry.
      open: (start, signal) =>
        fetchRelayTranscode(
          urls.transcode(index, start),
          signal,
          async (s) => void (await register(s)),
        ),
    };
  }

  private stopRelay() {
    clearInterval(this.relayTimer);
    this.relayTimer = undefined;
    this.relayAbort?.abort();
    this.relayAbort = null;
  }

  /**
   * Ends what plays, synchronously: saves its position, invalidates its async work (`run`), and
   * releases its player (MediaSource, conversions), subtitle sources, timers, relay polling and
   * listeners. Starts destroying its torrent and returns that destroy (bounded: `destroyTorrent`).
   */
  private teardown(): Promise<void> {
    this.savePosition();
    this.run++;
    clearInterval(this.timer);
    this.timer = undefined;
    this.stopRelay();
    this.relayStats = null;
    this.relayMisses = 0;
    this.relaySamples = [];
    this.videoEvents?.abort();
    this.videoEvents = null;
    this.player?.destroy();
    this.player = null;
    this.embedded?.destroy();
    this.embedded = null;
    this.closeSource();
    this.subtitles.reset();
    this.watch = null;
    const torrent = this.torrent;
    this.torrent = null;
    return torrent ? destroyTorrent(torrent) : Promise.resolve();
  }

  /** Stops playback and drops the torrent and its stored pieces. */
  async stop(): Promise<void> {
    const destroyed = this.teardown();
    this.phase = 'idle';
    this.files = [];
    this.fileIndex = null;
    this.infoHash = null;
    this.sourceSaved = null;
    this.resumedAt = null;
    this.hdr = null;
    await destroyed;
  }

  /** Ends the playback with `err`; Retry resumes at `at` (or where the player was). */
  private fail(err: PlaybackError, at?: number) {
    if (this.phase === 'error') return;
    this.savePosition(at);
    playerLog.add('fail', `${err.code} ${err.detail ?? ''}`);
    // Invalidate this run, so pending awaits in `load()` (e.g. `MsePlayer.open`) bail out.
    this.run++;
    console.warn(err);
    this.error = err;
    this.phase = 'error';
    this.player?.destroy();
    this.player = null;
    this.embedded?.destroy();
    this.embedded = null;
    this.closeSource();
    this.subtitles.reset();
    clearInterval(this.timer);
    this.stopRelay();
    // A fatal error ends this playback: stop downloading.
    const torrent = this.torrent;
    this.torrent = null;
    if (torrent) void destroyTorrent(torrent);
  }

  /**
   * The user removed the file playing from the history (or cleared it): nothing about it is
   * written for the rest of this open, so the next position save doesn't bring it back.
   */
  forget() {
    // Also between the files of a reopen, where `watch` is null for a moment.
    const key = this.watch ?? this.openKey();
    if (key) this.forgotten = key;
    this.watch = null;
    this.sourceSaved = null;
  }

  /**
   * Undo of a removal (`forget`): when `key` is the file still open, its watch state is written
   * again from now on (position, tracks), starting with the current position.
   */
  remember(key: string) {
    if (this.forgotten !== key || this.watch !== null || this.openKey() !== key) return;
    this.forgotten = null;
    this.watch = key;
    this.sourceSaved = null;
    this.savePosition();
  }

  /** Watch-state key of the file open (or being reopened); null when none. */
  private openKey(): string | null {
    const torrent = this.torrent;
    const file = this.fileIndex === null ? undefined : torrent?.files?.[this.fileIndex];
    return torrent && file ? watchKey(torrent.infoHash, file.path) : null;
  }

  /** "Start over" on the resume toast. */
  startOver() {
    this.resumedAt = null;
    if (this.video && this.player) this.video.currentTime = 0;
  }

  dismissResume() {
    this.resumedAt = null;
  }

  /**
   * An HDR video on a display that shows only SDR plays tone-mapped: the `hdr-sdr-display` toast,
   * re-checked whenever the display changes (HDR turned on or off, window moved to another screen).
   */
  private watchDisplay() {
    if (!this.hdr || typeof matchMedia !== 'function' || !this.videoEvents) return;
    const query = matchMedia(HDR_DISPLAY_QUERY);
    const update = () => {
      const want = toneMapped(this.hdr, query.matches);
      if (want === this.notices.includes('hdr-sdr-display')) return;
      const others = this.notices.filter((n) => n !== 'hdr-sdr-display');
      this.notices = want ? [...others, 'hdr-sdr-display'] : others;
    };
    update();
    query.addEventListener('change', update, { signal: this.videoEvents.signal });
  }

  private watchVideo(video: HTMLVideoElement) {
    this.videoEvents = new AbortController();
    const { signal } = this.videoEvents;
    for (const type of ['playing', 'waiting', 'pause', 'play', 'seeking', 'seeked', 'canplay']) {
      video.addEventListener(type, () => this.updatePhase(), { signal });
    }
    this.watchQuality(video, signal);
    // Resume (watch-state.ts): the position is saved every few seconds and whenever it matters.
    this.positionSavedAt = performance.now();
    video.addEventListener(
      'timeupdate',
      () => {
        const at = this.resumedAt;
        if (at !== null && Math.abs(video.currentTime - at) > RESUME_TOAST_S) this.resumedAt = null;
        if (performance.now() - this.positionSavedAt >= SAVE_POSITION_MS) this.savePosition();
      },
      { signal },
    );
    for (const type of ['pause', 'seeked', 'ended']) {
      video.addEventListener(type, () => this.savePosition(), { signal });
    }
    // Listed in the watch history as soon as it plays (docs/decisions/0011).
    video.addEventListener('playing', () => this.savePosition(), { signal, once: true });
    window.addEventListener('pagehide', () => this.savePosition(), { signal });
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.visibilityState === 'visible') return this.afterBackground();
        this.savePosition();
        this.away ??= { since: performance.now(), play: !video.paused };
      },
      { signal },
    );
    window.addEventListener('pageshow', (e) => e.persisted && this.afterBackground(), { signal });
  }

  /**
   * Feeds `quality`: stalls after playback started (a `waiting` with what was buffered ahead then),
   * and main-thread long tasks (`longtask` where the browser has it, else late timers).
   */
  private watchQuality(video: HTMLVideoElement, signal: AbortSignal) {
    video.addEventListener('seeking', () => (this.playedSinceSeek = false), { signal });
    video.addEventListener('playing', () => (this.playedSinceSeek = true), { signal });
    video.addEventListener(
      'waiting',
      () => {
        if (!this.playedSinceSeek || video.seeking || video.paused) return;
        const ahead = this.player?.bufferInfo().ahead ?? 0;
        this.quality.waiting(video.currentTime, ahead);
        playerLog.add('stall', `t=${secs(video.currentTime)} ahead=${secs(ahead)}`);
      },
      { signal },
    );
    const stop = watchLongTasks((ms) => this.quality.longTask(ms));
    this.quality.observingLongTasks();
    signal.addEventListener('abort', stop);
    globalThis.__webtorPlaybackQuality = () => this.playbackQuality();
  }

  /** Stutter counters of the file playing (also for the e2e playback-quality check). */
  playbackQuality(): QualitySummary {
    const q = this.video?.getVideoPlaybackQuality?.();
    const frames = q ? { dropped: q.droppedVideoFrames, total: q.totalVideoFrames } : null;
    return this.quality.summary(frames, this.buffer?.target ?? null);
  }

  /**
   * The page is back from the background (or the back/forward cache; ADR 0003 "Background"). iPadOS
   * suspends a hidden tab: its MediaSource can be closed, the element failed, the buffer evicted
   * (`ManagedMediaSource`), the peers gone. A player that can't go on opens the file again where it
   * was, playing if it was (a blocked autoplay leaves the play button); a long absence with no
   * peer left loads the torrent again on the file (resumed from its saved position).
   */
  private afterBackground() {
    const away = this.away;
    this.away = null;
    const player = this.player;
    const video = this.video;
    const torrent = this.torrent;
    if (!player || !video || !torrent || this.phase === 'error' || this.input === null) return;
    const play = away?.play ?? !video.paused;
    this.back = { at: performance.now(), play };
    const long = away !== null && performance.now() - away.since >= LONG_AWAY_MS;
    if (long && torrent.numPeers === 0 && torrent.progress < 1) {
      console.warn('back from the background without peers: loading the torrent again');
      void this.start(this.input, video, this.fileIndex, this.files);
      return;
    }
    if (player.afterBackground()) return;
    console.warn('back from the background: the player stopped, opening the file again');
    void this.reopenFile('background', player.position(), 0, play);
  }

  /**
   * A player failure while the page is hidden, or soon after it came back: true when it is taken
   * care of. Hidden, it waits for the return (`afterBackground` reopens the failed player); just
   * back, it opens the file again at once (once per return).
   */
  private failWhileAway(err: PlaybackError): boolean {
    if (document.visibilityState === 'hidden') {
      console.warn('player failed in the background:', err);
      this.away ??= { since: performance.now(), play: false };
      return true;
    }
    const back = this.back;
    if (!back || performance.now() - back.at > BACK_GRACE_MS || !this.player) return false;
    this.back = null;
    console.warn('player failed after the page came back, opening the file again:', err);
    void this.reopenFile('back-failed', this.player.position(), 0, back.play);
    return true;
  }

  /**
   * A reopened player (`reopenFile`) has recovered once the element completes a seek or the
   * playhead moves on (more than 1 s while not seeking; a stuck seek keeps `seeking` set).
   */
  private watchRecovery(video: HTMLVideoElement, recovered: () => void) {
    const signal = this.videoEvents!.signal;
    const from = video.currentTime;
    video.addEventListener('seeked', recovered, { signal, once: true });
    video.addEventListener(
      'timeupdate',
      () => {
        if (!video.seeking && video.currentTime > from + 1) recovered();
      },
      { signal },
    );
  }

  /**
   * Remembers where the playing file is (once the element knows; never while it fails): `at`, or
   * the player's target (`MsePlayer.position`: also right when the element lost its position).
   */
  private savePosition(at?: number) {
    const v = this.video;
    const player = this.player;
    if (!v || !player || !this.watch || this.phase === 'error') return;
    if (at === undefined && v.readyState < HAVE_METADATA) return;
    const duration = Number.isFinite(player.duration) ? player.duration : undefined;
    const position = at ?? (v.ended && duration !== undefined ? duration : player.position());
    if (!Number.isFinite(position)) return;
    this.positionSavedAt = performance.now();
    const source = this.historySource();
    const json = source ? JSON.stringify(source) : null;
    if (source && json !== this.sourceSaved) {
      writeWatch(this.watch, { position, duration, source });
      this.sourceSaved = json;
    } else {
      writeWatch(this.watch, { position, duration });
    }
  }

  /** How the watch history names and reopens the file playing (docs/decisions/0011). */
  private historySource(): WatchSource | null {
    const torrent = this.torrent;
    const index = this.fileIndex;
    const file = index === null ? undefined : torrent?.files?.[index];
    if (!torrent || index === null || !file || !this.magnet) return null;
    return {
      name: torrent.name || file.name,
      file: file.name,
      multi: file.path.includes('/'),
      index,
      magnet: boundedMagnet(this.magnet),
      ...(typeof this.input === 'string' ? {} : { fromFile: true }),
    };
  }

  /**
   * The app's side of "Copy diagnostics" (diagnostics.ts): playback state, the torrent's swarm and
   * piece window, the watchdog, the last warnings (URLs cut to their origin) and browser features.
   */
  diagnostics(): Record<string, unknown> {
    const t = this.torrent && !this.torrent.destroyed ? this.torrent : null;
    const file = t && this.fileIndex !== null ? t.files?.[this.fileIndex] : undefined;
    const wires: Record<string, number> = {};
    for (const w of t?.wires ?? [])
      wires[w.type ?? 'unknown'] = (wires[w.type ?? 'unknown'] ?? 0) + 1;
    const v = this.video;
    const buffered = v
      ? Array.from({ length: v.buffered.length }, (_, i) => [
          v.buffered.start(i),
          v.buffered.end(i),
        ])
      : [];
    return {
      phase: this.phase,
      error: this.error && {
        code: this.error.code,
        detail: this.error.detail && originsOnly(this.error.detail),
      },
      notices: this.notices,
      viaRelay: this.viaRelay,
      input:
        this.input === null ? null : typeof this.input === 'string' ? 'magnet' : 'torrent-file',
      infoHash: this.infoHash,
      torrent: t && {
        ready: t.ready,
        hasMetadata: Boolean(t.files?.length),
        files: t.files?.length ?? 0,
        length: t.length,
        pieceLength: t.pieceLength,
        numPeers: t.numPeers,
        wires,
        downloadSpeed: t.downloadSpeed,
        uploadSpeed: t.uploadSpeed,
        progress: t.progress,
        heldBytes: t.downloaded,
        verifiedBytes: verifiedBytes(t),
        openForS: Math.round((performance.now() - this.startedAt) / 100) / 10,
      },
      file: file && {
        index: this.fileIndex,
        name: file.name,
        type: /\.([^./]+)$/.exec(file.name)?.[1]?.toLowerCase() ?? '',
        length: file.length,
      },
      audio: {
        trackId: this.audioTrackId,
        codec: this.audioCodec,
        tracks: this.audioTracks.map(({ id, codec, channels, playback, outputCodec }) => ({
          id,
          codec,
          channels,
          playback,
          outputCodec,
        })),
      },
      hdr: this.hdr,
      pieceWindow: { budgetBytes: WINDOW_BYTES, storedBytes: t ? storedBytes(t) : 0 },
      buffer: this.buffer,
      playbackQuality: this.playbackQuality(),
      watchdog: { starvedForMs: this.starvedFor, lastVerifiedBytes: this.lastDownloaded },
      relayStats: this.relayStats,
      warnings: this.warnings.map(originsOnly),
      video: v && {
        readyState: v.readyState,
        networkState: v.networkState,
        paused: v.paused,
        ended: v.ended,
        seeking: v.seeking,
        currentTime: v.currentTime,
        duration: v.duration,
        buffered,
        error: v.error && { code: v.error.code, message: v.error.message },
      },
      browser: browserFeatures(),
      events: playerLog.list(),
    };
  }

  private updatePhase() {
    const v = this.video;
    if (!v || !this.player || this.phase === 'error' || this.phase === 'idle') return;
    const ready = v.readyState >= HAVE_FUTURE_DATA && !v.seeking;
    if (v.paused) this.phase = ready || v.ended ? 'paused' : 'buffering';
    else this.phase = ready ? 'playing' : 'buffering';
  }

  /** The held pieces of the playing file at the times they hold (ADR 0012 "Seek bar"). */
  private updateDownloaded(t: Torrent) {
    const file = this.fileIndex === null ? undefined : t.files?.[this.fileIndex];
    const player = this.player;
    const held =
      file && t.bitfield && player
        ? downloadedBytes(t.bitfield, t.pieceLength, file.offset, file.length)
        : [];
    const next =
      file && player
        ? downloadedTimes(held, player.byteTimeIndex(), file.length, player.duration)
        : [];
    globalThis.__webtorHeldBytes = held;
    if (!sameRanges(next, this.downloaded)) this.downloaded = next;
  }

  /** Drops the pieces playback no longer needs (ADR 0012). */
  private evictOutsideWindow(t: Torrent) {
    const file = this.fileIndex === null ? undefined : t.files?.[this.fileIndex];
    const keep = file && this.player?.keepRange();
    if (file && keep) {
      evictPieces(t, { start: file.offset + keep.start, end: file.offset + keep.end }, (i, bytes) =>
        this.quality.evictedPiece(i, bytes),
      );
    }
    globalThis.__webtorStoredBytes = storedBytes(t);
    globalThis.__webtorKeepRange = keep || null;
  }

  private tick() {
    const t = this.torrent;
    // A destroyed torrent has no files and no peers: never judge the playback by it (no-peers).
    if (!t || t.destroyed) return;
    const stats = {
      numPeers: t.numPeers,
      downloadSpeed: t.downloadSpeed,
      uploadSpeed: t.uploadSpeed,
      progress: t.progress,
      downloaded: t.downloaded,
      length: t.files?.length ? t.length : undefined,
    };
    const webSeeds = t.wires.filter((w) => w.type === 'webSeed').length;
    this.stats = mergeRelayStats(stats, webSeeds, this.relayStats);
    this.evictOutsideWindow(t);
    cancelUnwantedRequests(t);
    this.updateDownloaded(t);
    this.buffer = this.player?.bufferInfo() ?? null;
    if (this.buffer && this.phase === 'playing') this.quality.sampleAhead(this.buffer.ahead);
    this.player?.guard();
    const waitingForData = this.phase === 'metadata' || this.phase === 'buffering';
    this.starvedFor = nextStarvedFor(this.starvedFor, {
      waiting: waitingForData,
      downloaded: verifiedBytes(t),
      lastDownloaded: this.lastDownloaded,
      dt: TICK_MS,
    });
    this.lastDownloaded = verifiedBytes(t);
    const notice = watchdogNotice({
      elapsed: performance.now() - this.startedAt,
      hasMetadata: Boolean(t.files?.length),
      numPeers: t.numPeers,
      starvedFor: this.starvedFor,
    });
    const relay = this.viaRelay
      ? relayFlowOf(this.relayStats, this.relayMisses, this.relaySamples)
      : null;
    const stalled = notice === 'stalled' ? stalledNotice(relay) : null;
    const code = stalled?.code ?? notice;
    const others = this.notices.filter(
      (n) => n !== 'no-peers' && !(STALLED_NOTICES as readonly string[]).includes(n),
    );
    const next = code ? [code, ...others] : others;
    if (next.join() !== this.notices.join()) this.notices = next;
    if (stalled?.detail !== this.stalledDetail) this.stalledDetail = stalled?.detail;
  }
}
