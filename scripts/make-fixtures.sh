#!/usr/bin/env bash
# Regenerates e2e/fixtures/sample.mkv: 12 s 640x360 H.264, two audio tracks (eng AAC 440 Hz,
# rus AC-3 880 Hz — the second one forces the in-browser transcode path), embedded SRT (eng) and
# ASS (rus) subtitles. Plus a sidecar SRT, and offset.ts: 10 s H.264 + AAC MPEG-TS whose first
# timestamp is ~1.4 s (the muxer default), for the non-zero start time path. And three AVI files
# (docs/decisions/0007): avi-h264-mp3.avi (H.264 High with B-frames + VBR MP3, plays in the browser),
# avi-xvid-mp3.avi and avi-xvid-ac3.avi (MPEG-4 Part 2 "Xvid": needs the relay to convert the video),
# and avi-h264-noidx.avi: avi-h264-mp3.avi without its index (idx1 cut, AVIF_HASINDEX cleared);
# avi-h264-noidx-long.avi: the same layout, 40 s 320x180.
# Needs an ffmpeg with libx264 + libxvid + libmp3lame + ac3 + libaom on PATH (scripts/relay-ffmpeg.sh
# lays out one that has them all), or:
#   FFMPEG=$(node -e "console.log(require('ffmpeg-static'))") after `npm i --no-save ffmpeg-static`
set -euo pipefail
FFMPEG=${FFMPEG:-ffmpeg}
cd "$(dirname "$0")/../e2e/fixtures"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

cat > sidecar.en.srt <<'SRT'
1
00:00:01,000 --> 00:00:03,000
Hello from English SRT

2
00:00:05,000 --> 00:00:08,000
Second english cue
SRT

cat > "$tmp/ru.ass" <<'ASS'
[Script Info]
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,28,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,20,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:02.00,0:00:04.00,Default,,0,0,0,,{\i1}Привет из ASS{\i0}
Dialogue: 0,0:00:06.00,0:00:09.00,Default,,0,0,0,,Второй субтитр
ASS

"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=640x360:rate=24:duration=12 \
  -f lavfi -i sine=frequency=440:duration=12 \
  -f lavfi -i sine=frequency=880:duration=12 \
  -i sidecar.en.srt -i "$tmp/ru.ass" \
  -map 0:v -map 1:a -map 2:a -map 3 -map 4 \
  -c:v libx264 -preset veryfast -g 48 -pix_fmt yuv420p -b:v 300k \
  -c:a:0 aac -b:a:0 64k -c:a:1 ac3 -b:a:1 96k -ac:a:1 2 \
  -c:s:0 srt -c:s:1 ass \
  -metadata:s:a:0 language=eng -metadata:s:a:0 title="English AAC" \
  -metadata:s:a:1 language=rus -metadata:s:a:1 title="Russian AC3" \
  -metadata:s:s:0 language=eng -metadata:s:s:1 language=rus \
  -disposition:a:0 default \
  sample.mkv

"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=24:duration=10 \
  -f lavfi -i sine=frequency=440:duration=10 \
  -c:v libx264 -preset veryfast -g 24 -pix_fmt yuv420p -b:v 150k \
  -c:a aac -b:a 48k \
  offset.ts
# AVI: 12 s, 24 fps, closed 2 s GOPs. ffmpeg writes idx1 (and OpenDML indx/ix## only past 1 GB).
"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=640x360:rate=24:duration=12 \
  -f lavfi -i sine=frequency=440:duration=12 \
  -c:v libx264 -preset veryfast -bf 2 -g 48 -pix_fmt yuv420p -b:v 300k \
  -c:a libmp3lame -q:a 5 \
  avi-h264-mp3.avi
# No index: the player scans movi while playing and shows the avi-no-index notice.
strip_idx1() { # $1 → $2 without idx1, AVIF_HASINDEX cleared
  node - "$1" "$2" <<'JS'
const fs = require('node:fs');
const [src, dst] = process.argv.slice(2);
const b = fs.readFileSync(src);
let o = 12;
let out = b;
while (o + 8 <= b.length) {
  const size = b.readUInt32LE(o + 4);
  if (b.toString('latin1', o, o + 4) === 'idx1') {
    out = Buffer.concat([b.subarray(0, o), b.subarray(o + 8 + size + (size & 1))]);
    break;
  }
  o += 8 + size + (size & 1);
}
out.writeUInt32LE(out.length - 8, 4); // RIFF size
// avih data starts at 32 (RIFF, AVI, LIST hdrl, avih header); dwFlags is its 4th field.
out.writeUInt32LE(out.readUInt32LE(32 + 12) & ~0x10, 32 + 12);
fs.writeFileSync(dst, out);
JS
}
strip_idx1 avi-h264-mp3.avi avi-h264-noidx.avi
# 40 s without an index: long enough that seeks right after the start pass the movi scan
# (e2e/seek-stress.spec.ts: the player clamps them to what it has scanned).
"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=24:duration=40 \
  -f lavfi -i sine=frequency=440:duration=40 \
  -c:v libx264 -preset veryfast -bf 2 -g 48 -pix_fmt yuv420p -b:v 160k \
  -c:a libmp3lame -q:a 5 \
  "$tmp/long.avi"
strip_idx1 "$tmp/long.avi" avi-h264-noidx-long.avi

for audio in mp3 ac3; do
  case $audio in
    mp3) acodec=(-c:a libmp3lame -b:a 96k) ;;
    ac3) acodec=(-c:a ac3 -b:a 96k -ac 2) ;;
  esac
  "$FFMPEG" -hide_banner -loglevel error -y \
    -f lavfi -i testsrc2=size=320x180:rate=24:duration=12 \
    -f lavfi -i sine=frequency=880:duration=12 \
    -c:v libxvid -vtag XVID -bf 2 -g 48 -q:v 12 \
    "${acodec[@]}" \
    "avi-xvid-$audio.avi"
done
# resume/: a two-video torrent for the per-video watch state (resume, remembered tracks).
# movie.mkv: 40 s 320x180 H.264 · audio eng AAC (default) + rus AC-3 · two English SRT tracks
# ("English", "English SDH") and one Russian; trailer.mkv is sample.mkv (symlink).
mkdir -p resume
srt() { # $1 = text prefix: one 1 s cue every 2 s
  for i in $(seq 0 19); do
    printf '%d\n00:00:%02d,000 --> 00:00:%02d,000\n%s %d\n\n' $((i + 1)) $((i * 2)) $((i * 2 + 1)) "$1" "$i"
  done
}
srt 'English' > "$tmp/en.srt"
srt 'English SDH' > "$tmp/sdh.srt"
srt 'Русский' > "$tmp/ru.srt"
"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=24:duration=40 \
  -f lavfi -i sine=frequency=440:duration=40 \
  -f lavfi -i sine=frequency=660:duration=40 \
  -i "$tmp/en.srt" -i "$tmp/sdh.srt" -i "$tmp/ru.srt" \
  -map 0:v -map 1:a -map 2:a -map 3 -map 4 -map 5 \
  -c:v libx264 -preset veryfast -g 48 -pix_fmt yuv420p -b:v 120k \
  -c:a:0 aac -b:a:0 48k -c:a:1 ac3 -b:a:1 96k -ac:a:1 2 \
  -c:s srt \
  -metadata:s:a:0 language=eng -metadata:s:a:0 title="English AAC" \
  -metadata:s:a:1 language=rus -metadata:s:a:1 title="Russian AC3" \
  -metadata:s:s:0 language=eng -metadata:s:s:0 title="English" \
  -metadata:s:s:1 language=eng -metadata:s:s:1 title="English SDH" \
  -metadata:s:s:2 language=rus -metadata:s:s:2 title="Russian" \
  -disposition:a:0 default \
  resume/movie.mkv
ln -sfn ../sample.mkv resume/trailer.mkv
# short-audio.mkv: 12 s 320x180 H.264 whose two audio tracks ("English AAC", copied; "Russian AC3",
# transcoded) end at 6 s, for seeks into the audio-less tail (e2e/seek-tail.spec.ts).
"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=24:duration=12 \
  -f lavfi -i sine=frequency=440:duration=6 \
  -f lavfi -i sine=frequency=660:duration=6 \
  -map 0:v -map 1:a -map 2:a \
  -c:v libx264 -preset veryfast -g 24 -pix_fmt yuv420p -b:v 100k \
  -c:a:0 aac -b:a:0 48k -c:a:1 ac3 -b:a:1 96k -ac:a:1 2 \
  -metadata:s:a:0 language=eng -metadata:s:a:0 title="English AAC" \
  -metadata:s:a:1 language=rus -metadata:s:a:1 title="Russian AC3" \
  -disposition:a:0 default \
  short-audio.mkv
# surround.mkv: 8 s 320x180 H.264 with one 5.1(side) tone per channel (L 400, R 600, C 1000,
# LFE 60, Ls 1400, Rs 1800 Hz) in four transcoded tracks: "DTS 5.1" (default), "AC-3 5.1",
# "E-AC-3 5.1" and "DTS 5.0" (the same without LFE). e2e/surround.spec.ts checks the stereo
# downmix per output channel (ADR 0003 "Downmix").
tones=()
for f in 400 600 1000 60 1400 1800; do tones+=(-f lavfi -i "sine=frequency=$f:duration=8"); done
"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=24:duration=8 "${tones[@]}" \
  -filter_complex "[1:a][2:a][3:a][4:a][5:a][6:a]join=inputs=6:channel_layout=5.1(side):map=0.0-FL|1.0-FR|2.0-FC|3.0-LFE|4.0-SL|5.0-SR,asplit=4[a1][a2][a3][a4]" \
  -map 0:v -map '[a1]' -map '[a2]' -map '[a3]' -map '[a4]' \
  -c:v libx264 -preset veryfast -g 24 -pix_fmt yuv420p -b:v 100k \
  -c:a:0 dca -strict -2 -b:a:0 768k -c:a:1 ac3 -b:a:1 384k -c:a:2 eac3 -b:a:2 384k \
  -c:a:3 dca -strict -2 -b:a:3 768k -channel_layout:a:3 '5.0(side)' \
  -metadata:s:a:0 language=eng -metadata:s:a:0 title="DTS 5.1" \
  -metadata:s:a:1 language=eng -metadata:s:a:1 title="AC-3 5.1" \
  -metadata:s:a:2 language=eng -metadata:s:a:2 title="E-AC-3 5.1" \
  -metadata:s:a:3 language=eng -metadata:s:a:3 title="DTS 5.0" \
  -disposition:a:0 default \
  surround.mkv
# dolby-vision-p5.mkv / -p8.mkv: short-audio.mkv / sample.mkv with a DV configuration record.
node ../../scripts/make-dv-fixtures.mjs
# hdr10-av1.mkv: 6 s 320x180 AV1 10-bit tagged BT.2020/PQ (HDR10 without HEVC, so Chromium plays
# it) + AAC, for the HDR chip and the tone-mapped toast (e2e/hdr.spec.ts, ADR 0010).
"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=24:duration=6 \
  -f lavfi -i sine=frequency=440:duration=6 \
  -map 0:v -map 1:a \
  -c:v libaom-av1 -cpu-used 8 -row-mt 1 -g 48 -b:v 150k -pix_fmt yuv420p10le \
  -color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc -color_range tv \
  -c:a aac -b:a 48k -metadata:s:a:0 language=eng -metadata:s:a:0 title="English AAC" \
  hdr10-av1.mkv
# vbr.mp4: 30 s 320x180 H.264 + AAC, faststart: 0–15 s noise (~93 % of the bytes), 15–30 s a
# near-static picture, for the seek bar's downloaded layer without a Matroska index
# (e2e/seek-downloaded.spec.ts, ADR 0012 "Seek bar").
"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i "testsrc2=size=320x180:rate=24:duration=15,noise=alls=30:allf=t" \
  -f lavfi -i "testsrc2=size=320x180:rate=24:duration=15,hue=s=0,boxblur=8" \
  -f lavfi -i sine=frequency=440:duration=30 \
  -filter_complex "[0:v][1:v]concat=n=2:v=1:a=0[v]" -map "[v]" -map 2:a \
  -c:v libx264 -preset veryfast -g 48 -pix_fmt yuv420p -crf 32 -maxrate 600k -bufsize 1200k \
  -c:a aac -b:a 32k -movflags +faststart vbr.mp4
# vbr.ts: vbr.mp4 in MPEG-TS (first frame at ~1.46 s), for seeks without an index under the piece
# window (e2e/piece-window.spec.ts).
"$FFMPEG" -hide_banner -loglevel error -y -i vbr.mp4 -map 0 -c copy -f mpegts vbr.ts
ls -l sample.mkv sidecar.en.srt offset.ts vbr.mp4 vbr.ts avi-*.avi resume/*.mkv short-audio.mkv surround.mkv dolby-vision-*.mkv hdr10-av1.mkv
