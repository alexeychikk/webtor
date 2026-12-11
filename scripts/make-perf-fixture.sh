#!/usr/bin/env bash
# Generates e2e/fixtures/perf-1080p.mkv (not committed, ~90 MB): 30 s 1920x1080 30 fps H.264 at
# ~20 Mbit/s (moving noise over testsrc2, so x264 spends the whole rate; GOP 2 s, B-frames), audio
# "AC-3 5.1" (default: the in-browser transcode + downmix path) and "English AAC", and an ASS
# track with a cue every 2 s. The playback-quality check (e2e/perf.spec.ts) plays it over the
# fixture server and the relay stack; it skips while the file is missing.
# Needs an ffmpeg with libx264 + ac3 (see scripts/make-fixtures.sh).
set -euo pipefail
FFMPEG=${FFMPEG:-ffmpeg}
DURATION=${PERF_DURATION:-30}
cd "$(dirname "$0")/../e2e/fixtures"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

{
  cat <<'ASS'
[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,64,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,3,1,2,40,40,60,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
ASS
  for ((s = 0; s < DURATION; s += 2)); do
    printf 'Dialogue: 0,0:00:%02d.00,0:00:%02d.80,Default,,0,0,0,,{\\fad(200,200)}Cue at %d seconds\n' \
      "$s" "$((s + 1))" "$s"
  done
} > "$tmp/en.ass"

"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i "testsrc2=size=1920x1080:rate=30:duration=$DURATION,noise=alls=40:allf=t+u" \
  -f lavfi -i "sine=frequency=440:duration=$DURATION" \
  -i "$tmp/en.ass" \
  -filter_complex "[1:a]asplit=2[s1][s2];[s1]pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0[a51]" \
  -map 0:v -map "[a51]" -map "[s2]" -map 2 \
  -c:v libx264 -preset veryfast -g 60 -bf 2 -pix_fmt yuv420p \
  -b:v 20M -maxrate 24M -bufsize 20M -x264-params nal-hrd=vbr \
  -c:a:0 ac3 -b:a:0 448k -c:a:1 aac -b:a:1 128k \
  -c:s ass \
  -metadata:s:a:0 language=eng -metadata:s:a:0 title="AC-3 5.1" \
  -metadata:s:a:1 language=eng -metadata:s:a:1 title="English AAC" \
  -metadata:s:s:0 language=eng \
  -disposition:a:0 default -disposition:a:1 0 \
  perf-1080p.mkv
ls -l perf-1080p.mkv
