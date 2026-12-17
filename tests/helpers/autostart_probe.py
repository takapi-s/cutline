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
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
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


class _DelayedHealthServer:
    """テスト用の簡易 HTTP サーバー。最初は /api/health に 503 を返し delay 後に 200 にする。"""

    def __init__(self, delay: float = 0.0, always_unhealthy: bool = False):
        self.delay = delay
        self.always_unhealthy = always_unhealthy
        self.started = time.monotonic()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):  # noqa: D401
                pass

            def do_GET(self):  # noqa: N802
                if self.path.startswith("/api/health"):
                    healthy = (not outer.always_unhealthy) and (time.monotonic() - outer.started >= outer.delay)
                    code = 200 if healthy else 503
                    body = b'{"ok":true}' if healthy else b'{"ok":false,"starting":true}'
                    ctype = "application/json"
                else:
                    code, body, ctype = 200, b'{"ok":true}', "application/json"
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.srv.daemon_threads = True
        self.port = int(self.srv.server_address[1])
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        try:
            self.srv.shutdown()
            self.srv.server_close()
        except Exception:  # noqa: BLE001
            pass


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
    # 最小 env: DATA_DIR と editor 接続だけ指定し、PROJECTS_DIR/ROOTS/MEDIA_BASE は導出に任せる
    os.environ["CUTLINE_DATA_DIR"] = str(data_dir)
    os.environ["CUTLINE_EDITOR_BASE"] = f"http://127.0.0.1:{port}"
    os.environ["CUTLINE_EDITOR_PYTHON"] = sys.executable
    os.environ["CUTLINE_EDITOR_AUTOSTART"] = "1"
    os.environ["CUTLINE_EDITOR_START_TIMEOUT"] = "25"
    for k in (
        "CUTLINE_PROJECTS_DIR", "CUTLINE_MEDIA_ROOTS", "CUTLINE_PROJECT_ROOTS",
        "CUTLINE_AUDIO_ROOTS", "CUTLINE_MEDIA_BASE",
    ):
        os.environ.pop(k, None)

    # temp data: one script and one video in DATA_DIR (default media root)
    (data_dir / "scripts").mkdir(parents=True, exist_ok=True)
    (data_dir / "projects").mkdir(parents=True, exist_ok=True)
    (data_dir / "scripts" / "demo-script.json").write_text(json.dumps({"meta": {}, "lines": []}), encoding="utf-8")
    (data_dir / "demo.mp4").write_bytes(b"fake-video")

    plugin_api = load_plugin_api()
    check("minimal env: PROJECTS_DIR derived under DATA_DIR", plugin_api.PROJECTS_DIR == data_dir / "projects", str(plugin_api.PROJECTS_DIR))

    # 導出 env の検証（実プロセス起動はこの env を使う）
    derived = plugin_api._editor_env()
    droots = [p for p in derived.get("CUTLINE_PROJECT_ROOTS", "").split(os.pathsep) if p]
    daudio = [p for p in derived.get("CUTLINE_AUDIO_ROOTS", "").split(os.pathsep) if p]
    check("env: all derived CUTLINE_* keys are populated from DATA_DIR",
          derived.get("CUTLINE_DATA_DIR") == str(data_dir)
          and derived.get("CUTLINE_PROJECTS_DIR") == str(data_dir / "projects")
          and derived.get("CUTLINE_MEDIA_ROOTS") == str(data_dir)
          and all(str(x) in droots for x in (data_dir, data_dir / "scripts", data_dir / "projects"))
          and all(str(x) in daudio for x in (data_dir / "bgm", data_dir / "music"))
          and derived.get("CUTLINE_MEDIA_BASE") == f"http://127.0.0.1:{port}"
          and derived.get("EDITOR_HOST") == "127.0.0.1"
          and derived.get("EDITOR_PORT") == str(port),
          {k: derived.get(k) for k in ("CUTLINE_DATA_DIR", "CUTLINE_PROJECTS_DIR", "CUTLINE_PROJECT_ROOTS", "CUTLINE_MEDIA_ROOTS", "CUTLINE_AUDIO_ROOTS", "CUTLINE_MEDIA_BASE", "EDITOR_HOST", "EDITOR_PORT")})
    # 明示 env は上書きしない
    explicit = {
        "CUTLINE_PROJECT_ROOTS": "/custom/project-root",
        "CUTLINE_MEDIA_ROOTS": "/custom/media-root",
        "CUTLINE_AUDIO_ROOTS": "/custom/audio-root",
        "CUTLINE_MEDIA_BASE": "http://127.0.0.1:19999",
    }
    old_explicit = {k: os.environ.get(k) for k in explicit}
    try:
        os.environ.update(explicit)
        explicit_env = plugin_api._editor_env()
        check("env: explicit CUTLINE_* env values are respected (not overridden)",
              all(explicit_env.get(k) == v for k, v in explicit.items()),
              {k: explicit_env.get(k) for k in explicit})
    finally:
        for k, v in old_explicit.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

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
        # 起動した editor の実 env（health の allowlist）と、最小 env 自動起動での 200 応答
        import httpx
        health = httpx.get(f"http://127.0.0.1:{port}/api/health", timeout=5).json()
        h_proj = [p for p in health.get("project_roots", [])]
        h_media = [p for p in health.get("media_roots", [])]
        check("spawned editor health: DATA_DIR/scripts/projects are allowed roots",
              health.get("data_dir") == str(data_dir)
              and health.get("projects_dir") == str(data_dir / "projects")
              and health.get("scripts_dir") == str(data_dir / "scripts")
              and str(data_dir) in h_media
              and str(data_dir / "scripts") in h_proj and str(data_dir / "projects") in h_proj,
              {"health": health})
        proj_dir = data_dir / "projects" / "demo-render"
        proj_dir.mkdir(parents=True, exist_ok=True)
        r = client.get(f"{base}/project", params={
            "script_path": str(data_dir / "scripts" / "demo-script.json"),
            "project_dir": str(proj_dir),
            "source_video": str(data_dir / "demo.mp4"),
        })
        check("minimal env autostart: GET /api/project is 200 (no 403)", r.status_code == 200, f"{r.status_code} {r.text[:300]}")
        r = client.get(f"{base}/synth_status", params={"project_dir": str(proj_dir)})
        check("minimal env autostart: GET /api/synth_status is 200 (no 403)", r.status_code == 200, f"{r.status_code} {r.text[:300]}")
        r = client.get(f"{base}/revision", params={"script_path": str(data_dir / "scripts" / "demo-script.json")})
        check("minimal env autostart: GET /api/revision is 200 (no 403)", r.status_code == 200, f"{r.status_code} {r.text[:300]}")

        # 既に healthy な editor が居る場合は _spawn_editor を呼ばない
        orig_spawn = plugin_api._spawn_editor
        spawn_calls: list[dict] = []
        plugin_api._spawn_editor = lambda env: (spawn_calls.append(env), orig_spawn(env))[1]  # type: ignore[assignment]
        try:
            r = client.get(f"{base}/info")
            check("healthy editor: ensure_editor reuses it without calling _spawn_editor",
                  r.status_code == 200 and r.json().get("reachable") is True and len(spawn_calls) == 0,
                  f"spawn_calls={len(spawn_calls)}")
        finally:
            plugin_api._spawn_editor = orig_spawn  # type: ignore[assignment]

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

        # bind 競合: 別プロセスがポートを掴んでいる（health はまだ 503 → 後で 200）間は spawn せず healthy を待つ
        delayed = _DelayedHealthServer(delay=0.45)
        old_env_patch = plugin_api._spawn_editor
        conflict_calls: list[dict] = []
        try:
            plugin_api.EDITOR_BASE = f"http://127.0.0.1:{delayed.port}"
            plugin_api.AUTOSTART = True
            plugin_api.START_TIMEOUT = 5.0
            plugin_api._reset_start_state()
            plugin_api._spawn_editor = lambda env: (conflict_calls.append(env), (_ for _ in ()).throw(AssertionError("must not spawn"))) [1]  # type: ignore[assignment]
            t0 = time.time()
            r = client.get(f"{base}/info")
            elapsed = time.time() - t0
            j = r.json()
            check("bind conflict: occupied port is not spawned; waits until healthy editor responds",
                  r.status_code == 200 and j.get("reachable") is True and len(conflict_calls) == 0 and elapsed >= 0.25,
                  {"spawn_calls": len(conflict_calls), "elapsed": round(elapsed, 2), "reachable": j.get("reachable"), "detail": j.get("detail")})
        finally:
            plugin_api._spawn_editor = old_env_patch  # type: ignore[assignment]
            delayed.close()

        # 起動しない healthy でない bind 済みポート: 何度 ensure しても spawn せず、有界に失敗する（失敗ループしない）
        unhealthy = _DelayedHealthServer(always_unhealthy=True)
        conflict_calls2: list[dict] = []
        try:
            plugin_api.EDITOR_BASE = f"http://127.0.0.1:{unhealthy.port}"
            plugin_api.AUTOSTART = True
            plugin_api.START_TIMEOUT = 0.6
            plugin_api._reset_start_state()
            plugin_api._spawn_editor = lambda env: (conflict_calls2.append(env), (_ for _ in ()).throw(AssertionError("must not spawn"))) [1]  # type: ignore[assignment]
            t0 = time.time()
            r1 = client.get(f"{base}/projects")
            e1 = time.time() - t0
            r2 = client.get(f"{base}/projects")
            e2 = time.time() - t0
            check("bind conflict: non-healthy occupied port never spawns (repeated ensure stays bounded)",
                  r1.status_code == 503 and r2.status_code == 503 and len(conflict_calls2) == 0
                  and e1 < 5.0 and e2 < 5.0,
                  {"codes": [r1.status_code, r2.status_code], "spawn_calls": len(conflict_calls2), "elapsed": [round(e1, 2), round(e2, 2)]})
        finally:
            plugin_api._spawn_editor = old_env_patch  # type: ignore[assignment]
            unhealthy.close()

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
