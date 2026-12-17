"""クリーンインストール E2E の実体（一時 HOME / DATA_DIR / public プラグインコピーで実行）。

`tests/e2e/clean_install.sh` から隔離環境（env -i, 一時 HOME, 一時 CUTLINE_DATA_DIR,
動的 loopback ポート）で呼ばれる。個人の ~/.hermes/cutline・systemd・8770 には触れない。

流れ:
  ffmpeg testsrc+sine で 2 秒 16:9 のダミー動画を一時 DATA_DIR 内に生成
  → 一時 profile に配置したプラグインの dashboard/plugin_api.py をロード
  → 最小 env で ensure_editor()（server/app.py を動的ポートで自動起動）
  → GET /api/health
  → ローカルモック TTS サーバーを起動し POST /api/tts/providers で登録
  → POST /api/new_script → POST /api/add_lines → POST /api/save（自動 synth）
  → GET /api/synth_status で完了待ち
  → GET /api/project / GET /api/line_audio（200 系・403 なし）
  → POST /api/render（length 1.0 秒）→ GET /api/job/{id} 完了待ち
  → ffprobe で render.mp4 の映像＋音声ストリームを確認
  → 起動した editor を確実に停止し、JSON サマリを最終行に出力
"""
from __future__ import annotations

import asyncio
import importlib.util
import io
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import traceback
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = int(s.getsockname()[1])
    s.close()
    return port


def port_open(port: int, timeout: float = 0.25) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


def make_wav(seconds: float = 0.30, rate: int = 24000, value: int = 1800) -> bytes:
    n = max(1, int(rate * seconds))
    bio = io.BytesIO()
    with wave.open(bio, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(int(value).to_bytes(2, "little", signed=True) * n)
    return bio.getvalue()


class MockTTS:
    """ローカルの OpenAI/Irodori 互換モック（/v1/audio/speech で短い WAV を返す）。"""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.lock = threading.Lock()
        self.wav = make_wav()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: Any) -> None:  # noqa: D401
                pass

            def _send(self, code: int, body: bytes, ctype: str) -> None:
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def _route(self, method: str) -> None:
                u = urlparse(self.path)
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n) if n else b""
                body: Any = None
                if raw:
                    try:
                        body = json.loads(raw.decode("utf-8"))
                    except Exception:  # noqa: BLE001
                        body = raw.decode("utf-8", "replace")
                with outer.lock:
                    outer.requests.append({"method": method, "path": u.path, "body": body})
                if method == "GET":
                    if u.path.endswith("/v1/audio/voices"):
                        return self._send(200, json.dumps({"object": "list", "data": [{"id": "none"}]}).encode(), "application/json")
                    if u.path.endswith("/v1/models"):
                        return self._send(200, json.dumps({"object": "list", "data": [{"id": "irodori-tts"}]}).encode(), "application/json")
                    return self._send(200, json.dumps({"ok": True}).encode(), "application/json")
                if method == "POST" and u.path.endswith("/v1/audio/speech"):
                    return self._send(200, outer.wav, "audio/wav")
                return self._send(404, json.dumps({"error": "not found", "path": u.path}).encode(), "application/json")

            def do_GET(self) -> None:  # noqa: N802
                self._route("GET")

            def do_POST(self) -> None:  # noqa: N802
                self._route("POST")

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.srv.daemon_threads = True
        self.port = int(self.srv.server_address[1])
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def speech_requests(self) -> list[dict[str, Any]]:
        with self.lock:
            return [r for r in self.requests if r["path"].endswith("/v1/audio/speech")]

    def close(self) -> None:
        try:
            self.srv.shutdown()
            self.srv.server_close()
        except Exception:  # noqa: BLE001
            pass


def tail(path: Path, max_chars: int = 2500) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")[-max_chars:]
    except OSError:
        return ""


def pid_alive(pid: int) -> bool:
    try:
        # 終了済みだが未回収のゾンビは「生きていない」とみなす
        stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
        rest = stat.rsplit(")", 1)[1].strip().split()
        if rest and rest[0] in ("Z", "X"):
            return False
    except (OSError, IndexError):
        pass
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def stop_editor(pid: int | None, port: int) -> tuple[bool, bool]:
    """editor プロセスグループを停止し、(停止確認, ポート閉鎖確認) を返す。"""
    if pid and pid_alive(pid):
        try:
            os.killpg(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError, OSError):
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass
        deadline = time.time() + 5.0
        while time.time() < deadline and pid_alive(pid):
            time.sleep(0.05)
        if pid_alive(pid):
            try:
                os.killpg(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
            time.sleep(0.2)
        # 自分が親なら終了済みの子プロセスを回収する
        try:
            os.waitpid(pid, os.WNOHANG)
        except (ChildProcessError, OSError):
            pass
    stopped = not (pid and pid_alive(pid))
    deadline = time.time() + 3.0
    while time.time() < deadline and port_open(port, timeout=0.1):
        time.sleep(0.05)
    closed = not port_open(port, timeout=0.1)
    return stopped, closed


def main() -> int:
    started = time.time()
    checks: list[tuple[str, bool, str]] = []
    statuses: list[tuple[str, str, int]] = []
    summary: dict[str, Any] = {"ok": False, "port": None, "editor_pid": None}
    editor_pid: int | None = None
    editor_port = 0
    mock: MockTTS | None = None
    client: httpx.Client | None = None
    log_path: Path | None = None

    def check(name: str, cond: bool, extra: Any = "") -> None:
        ok = bool(cond)
        checks.append((name, ok, str(extra)[:500]))
        print(f"[e2e] {'PASS' if ok else 'FAIL'} {name}" + (f" — {extra}" if extra and not ok else ""), flush=True)
        if not ok:
            summary["failed_check"] = name
            summary["failed_detail"] = str(extra)[:1200]
            raise AssertionError(f"{name}: {extra}")

    try:
        tmp_root = Path(os.environ.get("E2E_TMP_ROOT") or "").resolve()
        data_dir = Path(os.environ.get("CUTLINE_DATA_DIR") or "").resolve()
        plugin_install = Path(os.environ.get("E2E_PLUGIN_DIR") or "").resolve()
        check("temp root and DATA_DIR are isolated temp directories",
              str(tmp_root) != "/" and tmp_root.is_dir()
              and data_dir.is_dir() and str(data_dir).startswith(str(tmp_root) + os.sep)
              and str(Path.home().resolve()).startswith(str(tmp_root) + os.sep),
              f"tmp_root={tmp_root} data_dir={data_dir} home={Path.home()}")
        check("plugin is installed in a temporary profile directory",
              plugin_install.is_dir() and str(plugin_install).startswith(str(tmp_root) + os.sep)
              and (plugin_install / "plugin.yaml").is_file()
              and (plugin_install / "dashboard" / "plugin_api.py").is_file()
              and (plugin_install / "server" / "app.py").is_file(),
              str(plugin_install))
        leftover = [
            k for k in os.environ
            if k.startswith(("CE_", "EDITOR_"))
            or (k.startswith("CUTLINE_") and k != "CUTLINE_DATA_DIR")
        ]
        check("inherited personal/project environment variables are cleared", leftover == [], leftover)

        ffmpeg = shutil.which("ffmpeg")
        ffprobe = shutil.which("ffprobe")
        check("ffmpeg and ffprobe are available on PATH", bool(ffmpeg and ffprobe), f"ffmpeg={ffmpeg} ffprobe={ffprobe}")

        # 動的 loopback ポートを選び、EDITOR_BASE だけを追加（他は最小 env のまま）
        editor_port = free_port()
        check("dynamic editor port is not the live 8770", editor_port != 8770, editor_port)
        editor_base = f"http://127.0.0.1:{editor_port}"
        os.environ["CUTLINE_EDITOR_BASE"] = editor_base
        summary["port"] = editor_port
        summary["editor_base"] = editor_base

        # 1) ダミー動画（testsrc 2秒 16:9 + sine 音声）を一時 DATA_DIR 内に生成
        source_dir = data_dir / "source"
        source_dir.mkdir(parents=True, exist_ok=True)
        video = source_dir / "e2e-demo.mp4"
        vcmd = [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=2",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "96k", "-shortest", str(video),
        ]
        p = subprocess.run(vcmd, capture_output=True, text=True, timeout=60)
        check("dummy 2s 16:9 video with audio generated by ffmpeg",
              p.returncode == 0 and video.is_file() and video.stat().st_size > 1000,
              (p.stderr or p.stdout)[-500:])
        vprobe = subprocess.run(
            [ffprobe, "-v", "error", "-show_entries", "stream=codec_type,width,height",
             "-of", "json", str(video)],
            capture_output=True, text=True, timeout=30, check=True,
        )
        vstreams = json.loads(vprobe.stdout).get("streams") or []
        vtypes = {s.get("codec_type") for s in vstreams}
        check("dummy video has video + audio streams", {"video", "audio"} <= vtypes, vtypes)

        # 2) 一時 profile の plugin_api.py をロードし、最小 env で ensure_editor()
        api_path = plugin_install / "dashboard" / "plugin_api.py"
        spec = importlib.util.spec_from_file_location("cutline_clean_install_plugin_api", api_path)
        assert spec is not None and spec.loader is not None
        plugin_api = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = plugin_api
        spec.loader.exec_module(plugin_api)
        check("plugin_api loaded from temporary profile",
              plugin_api.DATA_DIR.resolve() == data_dir
              and str(plugin_api.PLUGIN_ROOT.resolve()).startswith(str(tmp_root) + os.sep)
              and str(plugin_api.APP_PY.resolve()).startswith(str(tmp_root) + os.sep)
              and plugin_api.EDITOR_BASE == editor_base,
              f"DATA_DIR={plugin_api.DATA_DIR} PLUGIN_ROOT={plugin_api.PLUGIN_ROOT} APP={plugin_api.APP_PY}")

        t0 = time.time()
        ok, detail = asyncio.run(plugin_api.ensure_editor())
        elapsed = time.time() - t0
        log_path = data_dir / "logs" / "editor.log"
        check("autostart ensure_editor() reached editor health", ok, f"{detail} log={tail(log_path)}")
        pid_file = data_dir / "editor.pid"
        if pid_file.is_file():
            try:
                editor_pid = int(pid_file.read_text(encoding="utf-8").strip())
            except ValueError:
                editor_pid = None
        summary["editor_pid"] = editor_pid
        check("editor spawned on the dynamic port (single temp process)",
              bool(editor_pid) and pid_alive(editor_pid) and port_open(editor_port)
              and elapsed < 20.0,
              f"pid={editor_pid} port={editor_port} elapsed={elapsed:.2f}s")

        client = httpx.Client(base_url=editor_base, timeout=60.0)

        def request(method: str, path: str, *, params: dict[str, Any] | None = None,
                    json_body: Any = None, expect: int = 200, timeout: float = 60.0,
                    quiet: bool = False) -> httpx.Response:
            r = client.request(method, path, params=params, json=json_body, timeout=timeout)
            statuses.append((method, path, r.status_code))
            if not quiet:
                print(f"[e2e] {method} {path} -> {r.status_code}", flush=True)
            if r.status_code == 403:
                summary["forbidden"] = {"method": method, "path": path, "body": r.text[:500]}
                raise AssertionError(f"403 Forbidden from {method} {path}: {r.text[:500]}")
            if r.status_code != expect:
                raise AssertionError(f"{method} {path}: expected {expect}, got {r.status_code}: {r.text[:800]}")
            return r

        # 3) GET /api/health
        hr = request("GET", "/api/health")
        health = hr.json()
        check("GET /api/health 200 with temp DATA_DIR and allowlist",
              health.get("ok") is True
              and Path(health.get("data_dir", "")).resolve() == data_dir
              and Path(health.get("scripts_dir", "")).resolve() == data_dir / "scripts"
              and Path(health.get("projects_dir", "")).resolve() == data_dir / "projects"
              and str(tmp_root) in str(health.get("root", ""))
              and any(Path(p).resolve() == data_dir.resolve() for p in health.get("media_roots", []))
              and any(Path(p).resolve() == data_dir.resolve() for p in health.get("project_roots", [])),
              health)
        check("editor root is the temporary profile copy (not a source checkout)",
              str(Path(health.get("root", "")).resolve()).startswith(str(tmp_root) + os.sep),
              health.get("root"))

        # 4) モック TTS サーバーとプロバイダ登録
        mock = MockTTS()
        r = request("POST", "/api/tts/providers", json_body={
            "provider": {
                "id": "irodori-openai", "kind": "irodori-openai", "name": "Mock Irodori",
                "base_url": mock.base_url, "model": "irodori-tts", "enabled": True,
            }
        })
        check("mock TTS provider registered via /api/tts/providers",
              r.status_code == 200 and build_provider_ok(r.json()), r.text[:400])
        tts_meta = {
            "providerId": "irodori-openai", "model": "irodori-tts",
            "voice_mode": "id", "voice": "none", "speed": 1.0,
        }

        # 5) POST /api/new_script
        r = request("POST", "/api/new_script", json_body={
            "name": "e2e clean install",
            "source_video": str(video),
            "meta": {"tts": tts_meta},
        })
        newj = r.json()
        script_path = Path(str(newj.get("script_path") or ""))
        project_dir = Path(str(newj.get("project_dir") or ""))
        check("POST /api/new_script created a script inside temp DATA_DIR",
              newj.get("ok") is True and newj.get("lines") == 0
              and script_path.is_file() and str(script_path.resolve()).startswith(str(data_dir) + os.sep)
              and str(project_dir.resolve()).startswith(str(data_dir) + os.sep),
              newj)
        check("new_script recorded temp source_video/project_dir",
              newj.get("source_video") == str(video) and str(project_dir) == newj.get("project_dir")
              and str(project_dir).endswith("e2e-clean-install-render"),
              newj)

        # 6) POST /api/add_lines
        r = request("POST", "/api/add_lines", json_body={
            "script_path": str(script_path), "project_dir": str(project_dir),
            "source_video": str(video),
            "lines": [
                {"at": 0.0, "text": "クリーンインストール E2E その一"},
                {"at": 0.5, "text": "クリーンインストール E2E その二"},
            ],
            "base_revision": 0,
        })
        addj = r.json()
        check("POST /api/add_lines added 2 lines",
              addj.get("ok") is True and addj.get("added_count") == 2
              and len(addj.get("added_ids") or []) == 2, addj)

        # 7) POST /api/save（自動 synth をキック）
        disk = json.loads(script_path.read_text(encoding="utf-8"))
        r = request("POST", "/api/save", json_body={
            "script_path": str(script_path), "project_dir": str(project_dir),
            "source_video": str(video), "meta": disk.get("meta") or {},
            "lines": disk.get("lines") or [],
            "base_revision": disk.get("revision"),
            "by": "human",
        })
        savej = r.json()
        check("POST /api/save accepted", savej.get("ok") is True, savej)

        # 8) synth 完了待ち
        deadline = time.time() + 25.0
        synth: dict[str, Any] = {}
        while time.time() < deadline:
            r = request("GET", "/api/synth_status", params={"project_dir": str(project_dir)}, quiet=True)
            synth = r.json()
            if not synth.get("running") and synth.get("done", 0) >= 2 and not synth.get("errors"):
                break
            if not synth.get("running") and synth.get("errors"):
                break
            time.sleep(0.05)
        check("automatic synth generated both line audios",
              synth.get("running") is False and synth.get("done") == 2 and synth.get("total") == 2
              and synth.get("errors") == {} and len(mock.speech_requests()) >= 2,
              {"synth": synth, "speech_calls": len(mock.speech_requests())})

        # 9) /api/project /api/line_audio が 200 系（403 なし）
        r = request("GET", "/api/project", params={
            "script_path": str(script_path), "project_dir": str(project_dir),
            "source_video": str(video),
        })
        proj = r.json()
        check("GET /api/project 200 with both line audios ready",
              proj.get("line_audio") == [True, True]
              and [l.get("audio_state") for l in proj.get("script", {}).get("lines", [])] == ["ready", "ready"]
              and len(proj.get("durations") or []) == 2
              and all(float(d) > 0.1 for d in proj.get("durations") or []),
              {"line_audio": proj.get("line_audio"), "states": [l.get("audio_state") for l in proj.get("script", {}).get("lines", [])]})
        ar = request("GET", "/api/line_audio", params={
            "project_dir": str(project_dir), "index": 0, "script_path": str(script_path),
        })
        check("GET /api/line_audio index=0 200 RIFF wav",
              ar.status_code == 200 and ar.content[:4] == b"RIFF" and len(ar.content) > 44,
              f"status={ar.status_code} bytes={len(ar.content)}")
        ar1 = request("GET", "/api/line_audio", params={
            "project_dir": str(project_dir), "index": 1, "script_path": str(script_path),
        })
        check("GET /api/line_audio index=1 200 RIFF wav",
              ar1.status_code == 200 and ar1.content[:4] == b"RIFF" and len(ar1.content) > 44,
              f"status={ar1.status_code} bytes={len(ar1.content)}")

        # 10) POST /api/render（length 1.0 秒）
        r = request("POST", "/api/render", json_body={
            "script_path": str(script_path), "project_dir": str(project_dir),
            "source_video": str(video), "start": 0.0, "length": 1.0,
            "out_name": "render.mp4",
        })
        rj = r.json()
        job_id = str(rj.get("job_id") or "")
        out_path = Path(str(rj.get("out") or ""))
        log_file = Path(str(rj.get("log") or ""))
        check("POST /api/render started a job inside temp project_dir",
              bool(job_id) and str(out_path.resolve()).startswith(str(project_dir.resolve()) + os.sep)
              and str(out_path.resolve()).startswith(str(tmp_root) + os.sep)
              and str(log_file.resolve()).startswith(str(tmp_root) + os.sep),
              rj)
        deadline = time.time() + 45.0
        jobj: dict[str, Any] = {}
        while time.time() < deadline:
            r = request("GET", f"/api/job/{job_id}", quiet=True)
            jobj = r.json()
            if jobj.get("status") in ("ok",) or str(jobj.get("status", "")).startswith("failed"):
                break
            time.sleep(0.15)
        if jobj.get("status") != "ok":
            raise AssertionError(f"render job failed/timed out: {jobj} log={tail(log_file)}")
        check("render job completed ok and render.mp4 exists",
              jobj.get("status") == "ok" and jobj.get("out_exists") is True
              and out_path.is_file() and out_path.stat().st_size > 1000,
              {"job": jobj, "size": out_path.stat().st_size if out_path.is_file() else 0})

        # 11) ffprobe で映像＋音声を確認
        pr = subprocess.run(
            [ffprobe, "-v", "error",
             "-show_entries", "stream=codec_type,codec_name,width,height",
             "-show_entries", "format=duration",
             "-of", "json", str(out_path)],
            capture_output=True, text=True, timeout=30, check=True,
        )
        pinfo = json.loads(pr.stdout)
        streams = pinfo.get("streams") or []
        vstream = next((s for s in streams if s.get("codec_type") == "video"), None)
        astream = next((s for s in streams if s.get("codec_type") == "audio"), None)
        duration = float((pinfo.get("format") or {}).get("duration") or 0.0)
        check("ffprobe render.mp4 has video + audio streams and positive duration",
              vstream is not None and astream is not None
              and int(vstream.get("width") or 0) > 0 and int(vstream.get("height") or 0) > 0
              and duration > 0.3,
              {"video": vstream, "audio": astream, "duration": duration})
        summary["ffprobe"] = {
            "duration": round(duration, 3),
            "video": f"{vstream.get('codec_name')} {vstream.get('width')}x{vstream.get('height')}",
            "audio": str(astream.get("codec_name")),
        }
        print(f"[e2e] ffprobe: duration={duration:.3f}s video={summary['ffprobe']['video']} audio={summary['ffprobe']['audio']}", flush=True)

        # 12) 成果物がすべて一時ディレクトリ内 & 403 が一度もないこと
        artifacts = [video, script_path, project_dir, out_path, log_file]
        check("all artifacts are inside the temp root",
              all(str(a.resolve()).startswith(str(tmp_root) + os.sep) for a in artifacts),
              [str(a) for a in artifacts])
        check("no 403 responses occurred during the flow",
              not any(code == 403 for _, _, code in statuses),
              [s for s in statuses if s[2] == 403])
        summary["render_artifact"] = str(out_path)
        summary["http_requests"] = len(statuses)
        summary["statuses"] = sorted({f"{m} {p} -> {code}" for m, p, code in statuses})
        summary["ok"] = True
        print(f"[e2e] flow OK: {len(statuses)} HTTP requests, no 403; render={out_path} ({out_path.stat().st_size} bytes)", flush=True)

    except Exception as exc:  # noqa: BLE001
        summary["ok"] = False
        summary["error"] = str(exc)[:1200]
        print(f"[e2e] ERROR: {exc}", file=sys.stderr, flush=True)
        traceback.print_exc()
        if log_path is not None:
            t = tail(log_path)
            if t:
                print("[e2e] --- editor.log tail ---", file=sys.stderr)
                print(t, file=sys.stderr)
    finally:
        if client is not None:
            try:
                client.close()
            except Exception:  # noqa: BLE001
                pass
        if mock is not None:
            mock.close()
        # pid ファイルから再取得して確実に停止（例外で editor_pid 未取得でも）
        data_dir_env = os.environ.get("CUTLINE_DATA_DIR")
        if data_dir_env:
            pf = Path(data_dir_env) / "editor.pid"
            if editor_pid is None and pf.is_file():
                try:
                    editor_pid = int(pf.read_text(encoding="utf-8").strip())
                except ValueError:
                    pass
        stopped, closed = stop_editor(editor_pid, editor_port)
        summary["cleanup"] = {"editor_stopped": stopped, "port_closed": closed}
        if editor_port:
            print(f"[e2e] cleanup: editor_stopped={stopped} port_closed={closed}", flush=True)
        if not summary.get("ok") and log_path is not None:
            t = tail(log_path)
            if t:
                print("[e2e] --- editor.log tail (failure) ---", file=sys.stderr)
                print(t, file=sys.stderr)
        # cleanup 失敗はテスト失敗扱い
        if summary.get("ok") and not (stopped and closed):
            summary["ok"] = False
            summary["error"] = f"cleanup incomplete: editor_stopped={stopped} port_closed={closed}"
        summary["duration_s"] = round(time.time() - started, 2)
        summary["passed"] = sum(1 for _, ok, _ in checks if ok)
        summary["total"] = len(checks)
        summary["checks"] = [{"name": n, "ok": ok} for n, ok, _ in checks]
        print(json.dumps(summary, ensure_ascii=False), flush=True)

    return 0 if summary.get("ok") else 1


def build_provider_ok(js: Any) -> bool:
    try:
        providers = js.get("providers") if isinstance(js, dict) else None
        return isinstance(providers, list) and any(p.get("id") == "irodori-openai" for p in providers)
    except Exception:  # noqa: BLE001
        return False


if __name__ == "__main__":
    sys.exit(main())
