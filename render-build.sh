#!/bin/bash
# Render のビルド時に yt-dlp のバイナリを落としてくる。
# Render の環境には yt-dlp が最初から入っていないため。
# buildCommand: npm install && bash render-build.sh
set -e
mkdir -p bin
if [ -x bin/yt-dlp ]; then
  echo "yt-dlp already present: $(./bin/yt-dlp --version)"
  exit 0
fi
echo "Downloading yt-dlp..."
curl -L --retry 3 -o bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp
chmod +x bin/yt-dlp
echo "yt-dlp version: $(./bin/yt-dlp --version)"
