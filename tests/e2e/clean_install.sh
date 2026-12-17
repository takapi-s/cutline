#!/usr/bin/env bash
# Cutline クリーンインストール E2E:
#   - HOME / CUTLINE_DATA_DIR / TMPDIR を一時ディレクトリへ隔離（環境変数は env -i でクリア）
#   - public プラグインを一時 profile（$HOME/.hermes/plugins/cutline）へ配置
#   - dashboard/plugin_api.py の ensure_editor() を最小 env で呼び、空きポートで editor を自動起動
#   - ローカルモック TTS + ffmpeg ダミー動画で new_script → add_lines → save(auto synth) → render
#   - /api/health・/api/project・/api/line_audio が 200 系（403 なし）、render.mp4 に映像＋音声を ffprobe 確認
#   - 終了時に editor プロセスを停止し、一時ディレクトリを削除（trap）
#
# 使い方:
#   bash tests/e2e/clean_install.sh [public リポジトリ or プラグインパッケージのパス]
#   引数なし: public リポジトリ内なら自身のリポジトリ、private なら隣接 ../cutline を優先し、
#             無ければ private の hermes-plugin/cutline を使う。
#   デバッグ: CUTLINE_E2E_KEEP=1 で一時ディレクトリを残す。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
HELPER="$SCRIPT_DIR/../helpers/clean_install_probe.py"

resolve_plugin() {
  local cand="${1:-}"
  if [ -n "$cand" ]; then
    if [ -f "$cand/plugin.yaml" ] && [ -d "$cand/dashboard" ] && [ -d "$cand/server" ]; then
      (cd "$cand" && pwd)
      return 0
    fi
    if [ -f "$cand/hermes-plugin/cutline/plugin.yaml" ]; then
      (cd "$cand/hermes-plugin/cutline" && pwd)
      return 0
    fi
    echo "[e2e] ERROR: not a Cutline plugin/public repository: $cand" >&2
    return 1
  fi
  # public リポジトリ（リポジトリルートがプラグインパッケージ）なら自身
  if [ -f "$REPO_ROOT/plugin.yaml" ] && [ -d "$REPO_ROOT/dashboard" ] && [ -d "$REPO_ROOT/server" ]; then
    printf '%s\n' "$REPO_ROOT"
    return 0
  fi
  # private リポジトリ: 隣接する public (../cutline) を既定として優先
  local sibling
  sibling="$(cd "$REPO_ROOT/.." && pwd)/cutline"
  if [ -f "$sibling/plugin.yaml" ] && [ -d "$sibling/dashboard" ] && [ -d "$sibling/server" ]; then
    printf '%s\n' "$sibling"
    return 0
  fi
  # 単独の private チェックアウトでは同梱プラグインパッケージをテスト
  if [ -f "$REPO_ROOT/hermes-plugin/cutline/plugin.yaml" ]; then
    printf '%s\n' "$REPO_ROOT/hermes-plugin/cutline"
    return 0
  fi
  echo "[e2e] ERROR: public Cutline repository not found (pass the public repo path as \$1)" >&2
  return 1
}

PLUGIN_DIR="$(resolve_plugin "${1:-}")"
[ -f "$HELPER" ] || { echo "[e2e] ERROR: helper not found: $HELPER" >&2; exit 1; }

resolve_python() {
  local cand
  for cand in \
    "$PLUGIN_DIR/.venv/bin/python" \
    "$REPO_ROOT/.venv/bin/python" \
    "$PLUGIN_DIR/../.venv/bin/python"; do
    if [ -x "$cand" ] && "$cand" -c 'import fastapi, uvicorn, httpx' >/dev/null 2>&1; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

PYTHON_BIN="$(resolve_python || true)"
if [ -z "${PYTHON_BIN:-}" ] && command -v uv >/dev/null 2>&1 && [ -f "$PLUGIN_DIR/pyproject.toml" ]; then
  echo "[e2e] Python environment not ready; running uv sync --dev in $PLUGIN_DIR" >&2
  (cd "$PLUGIN_DIR" && uv sync --dev)
  PYTHON_BIN="$(resolve_python || true)"
fi
if [ -z "${PYTHON_BIN:-}" ]; then
  echo "[e2e] ERROR: Python with fastapi/uvicorn/httpx not found. Run: cd \"$PLUGIN_DIR\" && uv sync --dev" >&2
  exit 1
fi

FFMPEG_BIN="$(command -v ffmpeg || true)"
FFPROBE_BIN="$(command -v ffprobe || true)"
if [ -z "$FFMPEG_BIN" ] || [ -z "$FFPROBE_BIN" ]; then
  echo "[e2e] ERROR: ffmpeg and ffprobe are required on PATH" >&2
  exit 1
fi

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/cutline-e2e.XXXXXX")"
TMP_ROOT="$(cd "$TMP_ROOT" && pwd)"
HOME_DIR="$TMP_ROOT/home"
DATA_DIR="$TMP_ROOT/data"
TMP_SUB="$TMP_ROOT/tmp"
PLUGIN_INSTALL="$HOME_DIR/.hermes/plugins/cutline"
HELPER_LOG="$TMP_ROOT/helper.log"
HELPER_PID=""

cleanup() {
  local rc=$?
  trap - EXIT INT TERM HUP
  if [ -n "${HELPER_PID:-}" ] && kill -0 "$HELPER_PID" 2>/dev/null; then
    kill -TERM "$HELPER_PID" 2>/dev/null || true
    for _ in $(seq 1 40); do
      kill -0 "$HELPER_PID" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL "$HELPER_PID" 2>/dev/null || true
  fi
  # 必ず一時 editor を停止（helper が異常終了した場合の保険）
  local pf="$DATA_DIR/editor.pid" pid=""
  if [ -f "$pf" ]; then
    pid="$(cat "$pf" 2>/dev/null || true)"
  fi
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM -- "$pid" 2>/dev/null || true
    for _ in $(seq 1 50); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL -- "-$pid" 2>/dev/null || kill -KILL -- "$pid" 2>/dev/null || true
    fi
  fi
  if [ "$rc" -ne 0 ]; then
    echo "[e2e] FAILED (rc=$rc)" >&2
    if [ -f "$HELPER_LOG" ]; then
      echo "[e2e] --- helper.log tail ---" >&2
      tail -80 "$HELPER_LOG" >&2 || true
    fi
    if [ -f "$DATA_DIR/logs/editor.log" ]; then
      echo "[e2e] --- editor.log tail ---" >&2
      tail -60 "$DATA_DIR/logs/editor.log" >&2 || true
    fi
    local rlog
    for rlog in "$DATA_DIR"/projects/*/render-*.log; do
      if [ -f "$rlog" ]; then
        echo "[e2e] --- $(basename "$rlog") tail ---" >&2
        tail -40 "$rlog" >&2 || true
      fi
    done
  fi
  if [ "${CUTLINE_E2E_KEEP:-0}" = "1" ]; then
    echo "[e2e] kept temp directory: $TMP_ROOT" >&2
  else
    rm -rf -- "$TMP_ROOT"
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM HUP

mkdir -p "$HOME_DIR" "$DATA_DIR" "$TMP_SUB" "$(dirname "$PLUGIN_INSTALL")" "$PLUGIN_INSTALL"

# public プラグインを一時 profile へ配置（node_modules / venv / __pycache__ は持ち込まない）
(
  cd "$PLUGIN_DIR"
  tar \
    --exclude='__pycache__' --exclude='*.pyc' --exclude='*.pyo' \
    --exclude='node_modules' --exclude='.venv' --exclude='editor-venv' --exclude='.git' \
    -cf - plugin.yaml __init__.py schemas.py tools.py dashboard server desktop skills
) | tar -C "$PLUGIN_INSTALL" -xf -

echo "[e2e] plugin source: $PLUGIN_DIR"
echo "[e2e] temp root: $TMP_ROOT"
echo "[e2e] installing plugin copy in temporary profile: $PLUGIN_INSTALL"

# 個人環境変数を渡さない隔離環境（PATH は ffmpeg/ffprobe と標準パスのみ）
ENV_PATH="$(dirname "$FFMPEG_BIN"):$(dirname "$FFPROBE_BIN"):/usr/local/bin:/usr/bin:/bin"

env -i \
  PATH="$ENV_PATH" \
  HOME="$HOME_DIR" \
  TMPDIR="$TMP_SUB" \
  LANG=C.UTF-8 \
  LC_ALL=C.UTF-8 \
  PYTHONNOUSERSITE=1 \
  PYTHONDONTWRITEBYTECODE=1 \
  CUTLINE_DATA_DIR="$DATA_DIR" \
  E2E_TMP_ROOT="$TMP_ROOT" \
  E2E_PLUGIN_DIR="$PLUGIN_INSTALL" \
  "$PYTHON_BIN" "$HELPER" >"$HELPER_LOG" 2>&1 &
HELPER_PID=$!

set +e
wait "$HELPER_PID"
rc=$?
set -e
HELPER_PID=""

cat "$HELPER_LOG"
exit "$rc"
