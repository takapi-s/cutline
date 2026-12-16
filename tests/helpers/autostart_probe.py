"""Auto-start probe for hermes-plugin/cutline/dashboard/plugin_api.py.

Runs under an interpreter with fastapi + httpx + uvicorn (editor-venv python):
    editor-venv/bin/python tests/helpers/autostart_probe.py

What it verifies (uses temp data dirs and free ports only — never touches ~/.hermes or 8770):
  1. A request to /projects with no editor running spawns the bundled server/app.py
     (CUTLINE_EDITOR_PYTHON) and waits for /api/health -> 200 with data from the temp data dir.
  2. A second request does not spawn another editor (pid file stays the same, single process).
  3. Autostart disabled (CUTLINE_EDITOR_AUTOSTART=0) -> 503 JSON immediately.
  4. Spawn failure / timeout -> 503 JSON with an autostart diagnostic detail.
  5. Non-loopback EDITOR_BASE is never auto-started -> 503 JSON.
The spawned editor is always terminated in a finally block. Prints a JSON summary on the last line.
"""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT  # public 構成（リポジトリルート = プラグインパッケージ）

API_PATH = _PKG / "dashboard" / "plugin_api.py"


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def load_plugin_api():
    spec = importlib.util.spec_from_file_location("plugin_api_probe_mod", API_PATH)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["plugin_api_probe_mod"] = mod
    spec.loader.exec_module(mod)
    return mod


def kill_pid(pid: int | None) -> None:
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
        time.sleep(0.1)
    try:
        os.kill(pid, 9)
    except OSError:
        pass


def main() -> int:
    results: list[tuple[str, bool, str]] = []

    def check(name: str, cond: bool, extra: str = "") -> None:
        results.append((name, bool(cond), extra))

    data_dir = Path(tempfile.mkdtemp(prefix="cutline-autostart-data-"))
    port = free_port()
    os.environ["CUTLINE_DATA_DIR"] = str(data_dir)
    os.environ["CUTLINE_PROJECTS_DIR"] = str(data_dir / "projects")
    os.environ["CUTLINE_EDITOR_BASE"] = f"http://127.0.0.1:{port}"
    os.environ["CUTLINE_EDITOR_PYTHON"] = sys.executable
    os.environ["CUTLINE_EDITOR_AUTOSTART"] = "1"
    os.environ["CUTLINE_EDITOR_START_TIMEOUT"] = "25"
    for k in ("CUTLINE_MEDIA_ROOTS", "CUTLINE_PROJECT_ROOTS", "CUTLINE_AUDIO_ROOTS", "CUTLINE_MEDIA_BASE"):
        os.environ.pop(k, None)

    # temp data: one script and one video in DATA_DIR (default media root)
    (data_dir / "scripts").mkdir(parents=True, exist_ok=True)
    (data_dir / "projects").mkdir(parents=True, exist_ok=True)
    (data_dir / "scripts" / "demo-script.json").write_text(json.dumps({"meta": {}, "lines": []}), encoding="utf-8")
    (data_dir / "demo.mp4").write_bytes(b"fake-video")

    plugin_api = load_plugin_api()
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(plugin_api.router, prefix="/api/plugins/cutline")
    client = TestClient(app)
    base = "/api/plugins/cutline"

    spawned_pid: int | None = None
    try:
        t0 = time.time()
        r = client.get(f"{base}/projects")
        elapsed = time.time() - t0
        j = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
        check("autostart: first request 200", r.status_code == 200, f"{r.status_code} {r.text[:300]}")
        script_names = [s.get("name") for s in (j.get("scripts") or [])]
        check("autostart: projects served from temp data dir", "demo-script.json" in script_names, str(j)[:300])
        media_names = [m.get("name") for m in (j.get("media") or [])]
        check("autostart: media listed from data dir", "demo.mp4" in media_names, str(j)[:300])
        check("autostart: projects_dir reported", j.get("projects_dir") == str(data_dir / "projects"), str(j.get("projects_dir")))
        pid_file = data_dir / "editor.pid"
        spawned_pid = int(pid_file.read_text().strip()) if pid_file.is_file() else None
        check("autostart: pid file written", bool(spawned_pid), str(pid_file))
        check("autostart: spawned process alive", bool(spawned_pid) and plugin_api._pid_alive(spawned_pid), str(spawned_pid))
        check("autostart: log file written", (data_dir / "logs" / "editor.log").is_file(), "editor.log")
        check("autostart: startup wait is bounded", elapsed < 25.0, f"{elapsed:.2f}s")

        # health / info from the spawned editor
        r = client.get(f"{base}/info")
        info = r.json()
        check("info reachable after autostart", r.status_code == 200 and info.get("reachable") is True, str(info)[:300])
        check("info data_dir = temp", info.get("data_dir") == str(data_dir), str(info.get("data_dir")))
        check("info media_base defaults to gateway plugins API base",
              info.get("media_base") == "http://testserver/api/plugins/cutline", str(info.get("media_base")))
        plugin_api.MEDIA_BASE = f"http://127.0.0.1:{port}"
        ov = client.get(f"{base}/info").json()
        check("info media_base honors CUTLINE_MEDIA_BASE override", ov.get("media_base") == f"http://127.0.0.1:{port}", str(ov.get("media_base")))
        plugin_api.MEDIA_BASE = ""

        # second call: no second spawn
        r = client.get(f"{base}/projects")
        pid_after = int(pid_file.read_text().strip()) if pid_file.is_file() else None
        check("autostart: second request reuses the editor", r.status_code == 200 and pid_after == spawned_pid, f"{spawned_pid} -> {pid_after}")

        # concurrent requests should not double spawn either
        import concurrent.futures

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            rs = list(pool.map(lambda _: client.get(f"{base}/projects").status_code, range(2)))
        pid_after2 = int(pid_file.read_text().strip()) if pid_file.is_file() else None
        check("autostart: concurrent requests single editor", rs == [200, 200] and pid_after2 == spawned_pid, f"{rs} {pid_after2}")

        # spawn failure -> 503 with diagnostic (use /bin/false as the editor python)
        dead_port = free_port()
        plugin_api.EDITOR_BASE = f"http://127.0.0.1:{dead_port}"
        plugin_api.EDITOR_PYTHON = shutil.which("false") or "/bin/false"
        plugin_api.START_TIMEOUT = 1.2
        plugin_api._reset_start_state()
        t0 = time.time()
        r = client.get(f"{base}/projects")
        j = r.json()
        elapsed = time.time() - t0
        check("spawn failure -> 503 editor_unreachable", r.status_code == 503 and j.get("error") == "editor_unreachable", r.text[:300])
        check("spawn failure detail mentions autostart", "autostart" in str(j.get("detail", "")), str(j.get("detail")))
        check("spawn failure respects start timeout", elapsed < 8.0, f"{elapsed:.2f}s")

        # non-loopback base never auto-starts
        plugin_api.EDITOR_BASE = "http://192.0.2.10:8770"
        plugin_api.AUTOSTART = True
        plugin_api.START_TIMEOUT = 2.0
        plugin_api._reset_start_state()
        r = client.get(f"{base}/info")
        j = r.json()
        check("non-loopback base not auto-started", j.get("reachable") is False and "loopback" in str(j.get("detail", "")), str(j)[:300])

        # autostart disabled -> immediate 503
        plugin_api.EDITOR_BASE = f"http://127.0.0.1:{free_port()}"
        plugin_api.AUTOSTART = False
        r = client.get(f"{base}/projects")
        j = r.json()
        check("autostart disabled -> 503", r.status_code == 503 and "autostart disabled" in str(j.get("detail", "")), r.text[:300])
    finally:
        kill_pid(spawned_pid)
        # also clean up any process the probe itself may have spawned later
        try:
            shutil.rmtree(data_dir, ignore_errors=True)
        except Exception:  # noqa: BLE001
            pass

    failed = [n for n, ok, _ in results if not ok]
    print(json.dumps({
        "ok": not failed,
        "passed": len(results) - len(failed),
        "total": len(results),
        "failed": failed,
        "detail": [{"name": n, "extra": e} for n, ok, e in results if not ok],
    }, ensure_ascii=False))
    return 0 if not failed else 1


if __name__ == "__main__":
    rc = main()
    # 子プロセスが残っていてもテストプロセスは終了させる
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    finally:
        os._exit(rc)
