#!/usr/bin/env bash
# Generates the e2e media fixtures (not committed). Idempotent: skips files that exist.
set -euo pipefail
mkdir -p "$(dirname "$0")/../e2e/fixtures"
cd "$(dirname "$0")/../e2e/fixtures"
FF="ffmpeg -hide_banner -loglevel error -y"

# gaps.mp4: 10 s, 1280x720 test pattern, 440 Hz tone silent at 2.0-3.0 and 6.0-7.5 s.
if [ ! -f gaps.mp4 ]; then
  $FF -f lavfi -i "testsrc2=size=1280x720:rate=30:duration=10" \
      -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=10" \
      -af "volume=0.5,volume=enable='between(t,2,3)+between(t,6,7.5)':volume=0" \
      -c:v libx264 -pix_fmt yuv420p -preset veryfast -c:a aac -b:a 128k -shortest gaps.mp4
fi

# background.mp4: 12 s, 440 Hz tone: main talker (loud) at 0-2 and 6-8 s, the same tone 15 dB quieter
# (a background voice) at 2-6 s, silence at 8-12 s.
if [ ! -f background.mp4 ]; then
  $FF -f lavfi -i "testsrc2=size=320x240:rate=30:duration=12" \
      -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=12" \
      -af "volume=0.5,volume=enable='between(t,2,6)':volume=-15dB,volume=enable='between(t,8,12)':volume=0" \
      -c:v libx264 -pix_fmt yuv420p -preset veryfast -c:a aac -b:a 128k -shortest background.mp4
fi

# noaudio.mp4: 3 s video, no audio track.
if [ ! -f noaudio.mp4 ]; then
  $FF -f lavfi -i "testsrc2=size=320x240:rate=30:duration=3" \
      -c:v libx264 -pix_fmt yuv420p -preset veryfast -an noaudio.mp4
fi

# long40.mp4: 40 min, 160x90 at 1 fps, quiet tone; tiny bitrate.
if [ ! -f long40.mp4 ]; then
  $FF -f lavfi -i "testsrc2=size=160x90:rate=1:duration=2400" \
      -f lavfi -i "sine=frequency=220:sample_rate=16000:duration=2400" \
      -af "volume=0.05" -ac 1 \
      -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 40 -g 60 \
      -c:a aac -b:a 16k -shortest long40.mp4
fi

want() { for a in "${EXTRAS[@]}"; do [ "$a" = "$1" ] && return 0; done; return 1; }
EXTRAS=("$@")

# long60.mp4: 60 min, same recipe. Only generated on request (`make-fixtures.sh long60`; the @slow e2e does so).
if want long60 && [ ! -f long60.mp4 ]; then
  $FF -f lavfi -i "testsrc2=size=160x90:rate=1:duration=3600" \
      -f lavfi -i "sine=frequency=220:sample_rate=16000:duration=3600" \
      -af "volume=0.05" -ac 1 \
      -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 40 -g 60 \
      -c:a aac -b:a 16k -shortest long60.mp4
fi

# speech.mp4: a short spoken English clip (espeak-ng) with a small video track, for the real-model
# test. Only generated on request (`make-fixtures.sh speech`; the @realmodel e2e does so). Needs espeak-ng.
if want speech && [ ! -f speech.mp4 ]; then
  command -v espeak-ng >/dev/null || { echo "speech.mp4 needs espeak-ng (apt-get install espeak-ng)" >&2; exit 1; }
  espeak-ng -s 140 -w speech.wav "hello world, this is a caption test"
  $FF -f lavfi -i "testsrc2=size=320x240:rate=30:duration=5" -i speech.wav \
      -af "adelay=500:all=1,apad=whole_dur=5" -ar 48000 \
      -c:v libx264 -pix_fmt yuv420p -preset veryfast -c:a aac -b:a 96k -t 5 speech.mp4
  rm -f speech.wav
fi
