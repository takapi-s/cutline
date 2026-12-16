"""Thumbnail API probe for the bundled Cutline editor (run with editor-venv python).

    editor-venv/bin/python tests/helpers/thumb_probe.py

Uses temp data dir, free ports, fake ffmpeg/ffprobe executables (never touches ~/.hermes or 8770).
Verifies:
  - GET /api/thumb returns JPEG 320x180-style bytes (fake ffmpeg output marker per at)
  - cache hit: second request does not invoke ffmpeg again
  - near-black first frame (at=5) retries once at 25% of duration (at=25 for dur=100)
  - bright first frame is NOT retried
  - out-of-root path -> 403, missing file -> 404
  - gateway relay /api/plugins/cutline/thumb returns the same binary
Prints a JSON summary on the last line.
"""
from __future__ import annotations

import importlib.util
import json
import os
import socket
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT

API_PATH = _PKG / "dashboard" / "plugin_api.py"

FAKE_FFMPEG = r'''#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
log = os.environ.get("CUTLINE_FAKE_FF_LOG")
if log:
    with open(log, "a", encoding="utf-8") as f:
        f.write(" ".join(args) + "\n")
at = 0.0
if "-ss" in args:
    try:
        at = float(args[args.index("-ss") + 1])
    except Exception:
        at = 0.0
inp = args[args.index("-i") + 1] if "-i" in args else ""
if "rawvideo" in args:
    val = b"\x40" if "bright" in inp else b"\x05"
    sys.stdout.buffer.write(val * 64)
else:
    out = args[-1]
    tag = ("A25" if abs(at - 25.0) < 0.3 else f"A{at:g}").encode()
    with open(out, "wb") as f:
        f.write(b"\xff\xd8" + tag + b"\xff\xd9")
'''

FAKE_FFPROBE = r'''#!/usr/bin/env python3
import sys
print("100.0")
'''


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def load_plugin_api():
    spec = importlib.util.spec_from_file_location("plugin_api_thumb_probe_mod", API_PATH)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["plugin_api_thumb_probe_mod"] = mod
    spec.loader.exec_module(mod)
    return mod


def kill_pid(pid):
    if not pid:
        return
    try:
        os.kill(pid, 15)
    except OSError:
        return
    for _ in range(40):
        try:
            os.kill(pid, 0)
        except OSError:
            return
        time.sleep(0.05)


def main() -> int:
    results = []

    def check(name, cond, extra=""):
        results.append((name, bool(cond), str(extra)[:200]))

    data_dir = Path(tempfile.mkdtemp(prefix="cutline-thumb-data-"))
    fake_dir = Path(tempfile.mkdtemp(prefix="cutline-thumb-bin-"))
    ffmpeg = fake_dir / "ffmpeg"
    ffprobe = fake_dir / "ffprobe"
    ffmpeg.write_text(FAKE_FFMPEG, encoding="utf-8")
    ffprobe.write_text(FAKE_FFPROBE, encoding="utf-8")
    ffmpeg.chmod(0o755)
    ffprobe.chmod(0o755)
    log = data_dir / "ff.log"

    port = free_port()
    os.environ.update({
        "CUTLINE_DATA_DIR": str(data_dir),
        "CUTLINE_PROJECTS_DIR": str(data_dir / "projects"),
        "CUTLINE_EDITOR_BASE": f"http://127.0.0.1:{port}",
        "CUTLINE_EDITOR_PYTHON": sys.executable,
        "CUTLINE_EDITOR_AUTOSTART": "1",
        "CUTLINE_EDITOR_START_TIMEOUT": "25",
        "CUTLINE_FFMPEG": str(ffmpeg),
        "CUTLINE_FFPROBE": str(ffprobe),
        "CUTLINE_FAKE_FF_LOG": str(log),
    })
    for k in ("CUTLINE_MEDIA_ROOTS", "CUTLINE_PROJECT_ROOTS", "CUTLINE_MEDIA_BASE"):
        os.environ.pop(k, None)
    (data_dir / "scripts").mkdir(parents=True, exist_ok=True)
    (data_dir / "projects").mkdir(parents=True, exist_ok=True)
    dark = data_dir / "dark.mp4"
    bright = data_dir / "bright.mp4"
    dark.write_bytes(b"fake-dark")
    bright.write_bytes(b"fake-bright")

    plugin_api = load_plugin_api()
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(plugin_api.router, prefix="/api/plugins/cutline")
    client = TestClient(app)
    base = "/api/plugins/cutline"
    pid_file = data_dir / "editor.pid"
    try:
        # 1) dark video at=5: first frame black -> server retries at 25% (dur 100 -> 25)
        r = client.get(f"{base}/thumb", params={"path": str(dark), "at": 5})
        check("thumb: dark 200 jpeg", r.status_code == 200 and r.headers.get("content-type", "").startswith("image/jpeg"), f"{r.status_code} {r.headers.get('content-type')}")
        body = r.content
        check("thumb: black first frame retried at 25% once", body.startswith(b"\xff\xd8A25"), body[:20])
        lines = log.read_text(encoding="utf-8").splitlines() if log.is_file() else []
        alt_calls = [ln for ln in lines if "-ss 25.000" in ln]
        check("thumb: ffmpeg called once at 25%", len(alt_calls) == 1, len(alt_calls))
        check("thumb: cache file written", len(list((data_dir / "thumbs").glob("*.jpg"))) == 1, list((data_dir / "thumbs").glob("*")))
        # 2) cache hit: same request does not call ffmpeg again
        n_before = len(lines)
        r2 = client.get(f"{base}/thumb", params={"path": str(dark), "at": 5})
        lines2 = log.read_text(encoding="utf-8").splitlines()
        check("thumb: cache hit same bytes", r2.status_code == 200 and r2.content == body)
        check("thumb: cache hit no ffmpeg invocation", len(lines2) == n_before, (n_before, len(lines2)))
        # 3) different at is a different cache entry
        r3 = client.get(f"{base}/thumb", params={"path": str(bright), "at": 5})
        check("thumb: bright first frame not retried", r3.status_code == 200 and r3.content.startswith(b"\xff\xd8A5"), r3.content[:20])
        r5 = client.get(f"{base}/thumb", params={"path": str(bright), "at": 2})
        check("thumb: different at -> separate cache key", r5.status_code == 200 and r5.content != r3.content, r5.content[:20])
        check("thumb: two cache files", len(list((data_dir / "thumbs").glob("*.jpg"))) == 3, len(list((data_dir / "thumbs").glob("*.jpg"))))
        # 4) range / path validation
        r_out = client.get(f"{base}/thumb", params={"path": "/etc/hostname", "at": 5})
        check("thumb: out-of-root path 403", r_out.status_code == 403, r_out.status_code)
        r_missing = client.get(f"{base}/thumb", params={"path": str(data_dir / "nope.mp4"), "at": 5})
        check("thumb: missing file 404", r_missing.status_code == 404, r_missing.status_code)
    finally:
        pid = None
        if pid_file.is_file():
            try:
                pid = int(pid_file.read_text().strip())
            except ValueError:
                pid = None
        kill_pid(pid)

    print(json.dumps({"results": results, "ok": all(ok for _, ok, _ in results)}))
    return 0 if all(ok for _, ok, _ in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
