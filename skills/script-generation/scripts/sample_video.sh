#!/bin/bash
# Cutline 用: 動画を一定間隔で 1 コマずつ抜く（-ss 個別シークは速い。fps/tile の一括デコードは /mnt で詰まるので使わない）
# usage: sample_video.sh <video> <outdir> [step_seconds]
set -eu
V="$1"; O="$2"; STEP="${3:-30}"; mkdir -p "$O"
dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$V" 2>/dev/null || echo 0)
echo "duration=${dur}s step=${STEP}s"
t=0
while awk -v t="$t" -v d="$dur" 'BEGIN{exit !(t+0 < d+0)}'; do
  out="$O/f_${t}.jpg"
  if [ ! -f "$out" ]; then
    ffmpeg -v error -ss "$t" -i "$V" -frames:v 1 -vf "scale=320:-1" -q:v 4 -y "$out" || true
  fi
  t=$((t + STEP))
done
ls "$O" | wc -l
