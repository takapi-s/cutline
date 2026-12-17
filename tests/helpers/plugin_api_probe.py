"""FastAPI TestClient probe for hermes-plugin/cutline/dashboard/plugin_api.py.

Runs under an interpreter with fastapi + httpx (the project .venv has a broken pydantic,
so tests/test_plugin_api.py launches this file with editor-venv's python instead).
A stub upstream HTTP server stands in for the editor server.
Exit code 0 only when every check passes; prints a JSON summary.
"""
from __future__ import annotations

import json
import os
import socket
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parents[2]
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT  # public 構成（リポジトリルート = プラグインパッケージ）

PLUGIN_DIR = _PKG
sys.path.insert(0, str(PLUGIN_DIR / "dashboard"))
# 既定の ~/.hermes/cutline を触らないよう一時データ根を先に与える
os.environ.setdefault("CUTLINE_DATA_DIR", tempfile.mkdtemp(prefix="cutline-api-probe-"))
os.environ.setdefault("CUTLINE_PROJECTS_DIR", os.path.join(os.environ["CUTLINE_DATA_DIR"], "projects"))

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import plugin_api  # noqa: E402

CALLS: list[tuple] = []
MEDIA_BYTES = b"0123456789" * 4


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A002
        pass

    def _json(self, code: int, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _bytes(self, code: int, data: bytes, ctype: str, extra: dict | None = None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):  # noqa: N802
        u = urlparse(self.path)
        q = parse_qs(u.query)
        CALLS.append(("GET", u.path, {k: v[0] for k, v in q.items()}))
        if u.path == "/api/health":
            return self._json(200, {"ok": True})
        if u.path == "/api/projects":
            return self._json(200, {"scripts": [{"path": "/x/a-script.json", "name": "a-script.json"}],
                                    "media": [{"path": "/m/v.mp4", "name": "v.mp4"}]})
        if u.path == "/api/project":
            return self._json(200, {"script": {"meta": {}, "lines": []}, "video": {"path": "/m/v.mp4"},
                                    "echo": {k: v[0] for k, v in q.items()},
                                    "script_path": q["script_path"][0], "project_dir": q["project_dir"][0]})
        if u.path == "/api/job/abc123":
            return self._json(200, {"job_id": "abc123", "status": "ok", "out": "/o.mp4", "elapsed": 1.2, "tail": "done"})
        if u.path == "/api/job/deadbeef":
            return self._json(404, {"detail": "unknown job"})
        if u.path == "/api/audio_files":
            return self._json(200, {"files": [{"path": "/m/a.mp3", "name": "a.mp3"}]})
        if u.path == "/api/tts/providers":
            return self._json(200, {"ok": True, "schema": 1, "revision": 2, "providers": [
                {"id": "irodori-openai", "name": "Irodori-TTS", "configured": True, "api_key_env": "X_KEY"},
                {"id": "qwen3tts", "name": "Qwen3-TTS（ローカル）", "configured": False},
            ]})
        if u.path == "/api/tts/voices":
            return self._json(200, {"ok": True, "supported": True, "voices": [{"id": "v1", "name": "Voice 1"}],
                                     "echo": {k: v[0] for k, v in q.items()}})
        if u.path == "/media":
            rng = self.headers.get("Range")
            if rng and rng.startswith("bytes="):
                a, b = rng[6:].split("-")
                start = int(a or 0)
                end = int(b) if b else len(MEDIA_BYTES) - 1
                chunk = MEDIA_BYTES[start:end + 1]
                return self._bytes(206, chunk, "video/mp4",
                                   {"Accept-Ranges": "bytes",
                                    "Content-Range": f"bytes {start}-{end}/{len(MEDIA_BYTES)}"})
            return self._bytes(200, MEDIA_BYTES, "video/mp4", {"Accept-Ranges": "bytes"})
        if u.path == "/api/line_audio":
            return self._bytes(200, b"RIFFwav", "audio/wav")
        if u.path == "/api/synth_status":
            return self._json(200, {"running": False, "queued": 0, "done": 0, "total": 0,
                                    "currentIndex": None, "errors": {}, "startedAt": None,
                                    "providerId": "", "echo": {k: v[0] for k, v in q.items()}})
        if u.path == "/api/bgm_audio":
            return self._bytes(200, b"ID3mp3", "audio/mpeg")
        if u.path == "/rendered":
            return self._json(404, {"detail": "no output yet"})
        return self._json(404, {"detail": "not found"})

    def do_POST(self):  # noqa: N802
        u = urlparse(self.path)
        q = parse_qs(u.query)
        n = int(self.headers.get("Content-Length", "0") or 0)
        try:
            body = json.loads(self.rfile.read(n).decode("utf-8") or "{}")
        except Exception:
            body = {}
        CALLS.append(("POST", u.path, body))
        if u.path == "/api/save":
            return self._json(200, {"ok": True, "saved": body.get("script_path"), "lines": len(body.get("lines", []))})
        if u.path == "/api/render":
            return self._json(200, {"job_id": "abc123", "out": "/o.mp4", "log": "/l"})
        if u.path == "/api/synth_lines":
            return self._json(200, {"ok": True, "started": True, "alreadyRunning": False,
                                    "running": True, "queued": 1, "done": 0, "total": 1,
                                    "currentIndex": None, "errors": {}, "echo": body})
        if u.path == "/api/tts/providers":
            return self._json(200, {"ok": True, "revision": 3, "saved": body})
        if u.path == "/api/tts/start":
            return self._json(200, {"ok": True, "state": "starting", "running": False, "starting": True, "started": False, "echo": body})
        if u.path == "/api/tts/test":
            return self._json(200, {"ok": True, "state": "ok", "message": "接続OK・合成未確認", "echo": body})
        if u.path == "/api/tts/preview":
            if (q.get("format") or [""])[0] == "json":
                return self._json(200, {"ok": True, "mime": "audio/wav", "audio_base64": "UklGRg==", "echo": body})
            return self._bytes(200, b"RIFFwav", "audio/wav")
        if u.path == "/api/new_script":
            if body.get("name") == "dup":
                return self._json(409, {"ok": False, "error": "exists", "script_path": "/data/scripts/dup-script.json"})
            if not str(body.get("name") or "").strip():
                return self._json(400, {"detail": "name must not be empty"})
            return self._json(200, {
                "ok": True,
                "script_path": f"/data/scripts/{body.get('name')}-script.json",
                "project_dir": "/data/projects/new-render",
                "source_video": body.get("source_video") or "",
                "revision": 0,
                "lines": 0,
            })
        return self._json(404, {"detail": "not found"})


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def main() -> int:
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    app = FastAPI()
    app.include_router(plugin_api.router, prefix="/api/plugins/cutline")
    client = TestClient(app)
    base = "/api/plugins/cutline"
    plugin_api.EDITOR_BASE = f"http://127.0.0.1:{port}"
    # フェイク editor が生きているので health は成功する。ダウン時の挙動は spawn 無効で検証する
    plugin_api.AUTOSTART = False

    results: list[tuple[str, bool, str]] = []

    def check(name: str, cond: bool, extra: str = "") -> None:
        results.append((name, bool(cond), extra))

    # --- info
    r = client.get(f"{base}/info")
    j = r.json()
    check("info 200", r.status_code == 200, r.text[:200])
    check("info reachable", j.get("reachable") is True and str(port) in j.get("editor_base", ""), str(j))
    check("info media/shape", isinstance(j.get("media_base"), str) and isinstance(j.get("scratch_dir"), str), str(j))
    check("info defaults/fields", isinstance(j.get("projects_dir"), str) and isinstance(j.get("data_dir"), str)
          and isinstance(j.get("autostart"), bool), str(j))
    # 既定の media_base は「このリクエストが来たゲートウェイ自身の plugins API ベース」（TestClient は http://testserver）
    check("info media_base defaults to gateway plugins API base",
          j.get("media_base") == "http://testserver/api/plugins/cutline", str(j.get("media_base")))
    # CUTLINE_MEDIA_BASE 相当（MEDIA_BASE）が設定されていれば従来どおりそちらを優先
    plugin_api.MEDIA_BASE = "http://192.0.2.55:9000"
    r_ov = client.get(f"{base}/info")
    check("info media_base override honored", r_ov.status_code == 200
          and r_ov.json().get("media_base") == "http://192.0.2.55:9000", r_ov.text[:200])
    plugin_api.MEDIA_BASE = ""
    r_def = client.get(f"{base}/info")
    check("info media_base returns to default base", r_def.json().get("media_base") == "http://testserver/api/plugins/cutline",
          r_def.text[:200])
    # media_base ファイル（<DATA_DIR>/media_base）: env 未設定時はファイルの URL を採用、env が優先、無ければ既定
    data_dir = Path(os.environ["CUTLINE_DATA_DIR"])
    mb_file = data_dir / "media_base"
    mb_file.write_text("http://198.51.100.7:8770/\n", encoding="utf-8")
    try:
        jf = client.get(f"{base}/info").json()
        check("media_base file used when env absent", jf.get("media_base") == "http://198.51.100.7:8770", str(jf.get("media_base")))
        check("_media_base_override reads file", plugin_api._media_base_override() == "http://198.51.100.7:8770",
              str(plugin_api._media_base_override()))
        os.environ["CUTLINE_MEDIA_BASE"] = "http://198.51.100.8:9999/"
        try:
            je = client.get(f"{base}/info").json()
            check("env CUTLINE_MEDIA_BASE beats media_base file", je.get("media_base") == "http://198.51.100.8:9999", str(je.get("media_base")))
        finally:
            os.environ.pop("CUTLINE_MEDIA_BASE", None)
    finally:
        mb_file.unlink(missing_ok=True)
    jr = client.get(f"{base}/info").json()
    check("after removing file falls back to request-derived base",
          jr.get("media_base") == "http://testserver/api/plugins/cutline", str(jr.get("media_base")))

    # --- JSON proxy
    r = client.get(f"{base}/projects")
    check("projects proxy", r.status_code == 200 and r.json()["scripts"][0]["name"] == "a-script.json", r.text[:200])

    script_path = "/x/my script.json"
    r = client.get(f"{base}/project", params={"script_path": script_path, "project_dir": "/p/q", "source_video": "/m/v.mp4"})
    j = r.json()
    check("project query forwarded", r.status_code == 200 and j["echo"]["script_path"] == script_path and j["echo"]["project_dir"] == "/p/q", r.text[:300])

    # --- render_stale（台本が render.mp4 より新しいか）: 実ファイルの mtime で判定
    import tempfile
    import time

    with tempfile.TemporaryDirectory() as td:
        sp = Path(td) / "s.json"
        sp.write_text("{}", encoding="utf-8")
        r = client.get(f"{base}/project", params={"script_path": str(sp), "project_dir": td, "source_video": "/m/v.mp4"})
        check("stale: render.mp4 無し -> True", r.json().get("render_stale") is True, r.text[:200])
        out = Path(td) / "render.mp4"
        out.write_bytes(b"x")
        os_utime = time.time() - 100

        os.utime(sp, (os_utime, os_utime))  # 台本を古くする
        r = client.get(f"{base}/project", params={"script_path": str(sp), "project_dir": td, "source_video": "/m/v.mp4"})
        check("stale: 台本が古い -> False", r.json().get("render_stale") is False, r.text[:200])
        os.utime(out, (os_utime - 50, os_utime - 50))  # render をさらに古く
        r = client.get(f"{base}/project", params={"script_path": str(sp), "project_dir": td, "source_video": "/m/v.mp4"})
        check("stale: render が古い -> True", r.json().get("render_stale") is True, r.text[:200])
    r = client.get(f"{base}/project", params={"script_path": "/nonexistent/s.json", "project_dir": "/nonexistent", "source_video": "/m/v.mp4"})
    check("stale: 判定不能 -> False", r.status_code == 200 and r.json().get("render_stale") is False, r.text[:200])

    r = client.post(f"{base}/save", json={"script_path": "/s.json", "project_dir": "/p", "source_video": "/v",
                                          "meta": {"audio": {"voice_db": 3}}, "lines": [{"at": 1, "text": "a"}]})
    check("save proxied", r.status_code == 200 and r.json()["saved"] == "/s.json" and r.json()["lines"] == 1, r.text[:200])
    check("save body reached upstream", any(c[0] == "POST" and c[1] == "/api/save" and c[2]["meta"]["audio"]["voice_db"] == 3 for c in CALLS))

    r = client.post(f"{base}/render", json={"script_path": "/s.json", "mix_only": True})
    check("render proxied", r.status_code == 200 and r.json()["job_id"] == "abc123", r.text[:200])

    r = client.get(f"{base}/job/abc123")
    check("job ok", r.status_code == 200 and r.json()["status"] == "ok", r.text[:200])
    n_before = len(CALLS)
    r = client.get(f"{base}/job/..%2Fetc")
    check("job bad id 400", r.status_code in (400, 404) and len(CALLS) == n_before, r.text[:200])
    r = client.get(f"{base}/job/deadbeef")
    check("job upstream 404 -> 404 editor_error", r.status_code == 404 and r.json()["error"] == "editor_error", r.text[:200])

    r = client.post(f"{base}/new_script", json={"name": "ui-new", "source_video": "/m/v.mp4", "project_dir": "/p/new-render"})
    jn = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
    check("new_script proxy 200", r.status_code == 200 and jn.get("ok") is True and jn.get("script_path") == "/data/scripts/ui-new-script.json",
          r.text[:300])
    r = client.post(f"{base}/new_script", json={"name": "dup"})
    check("new_script proxy 409 exists pass-through", r.status_code == 409 and r.json().get("error") == "exists"
          and r.json().get("script_path") == "/data/scripts/dup-script.json", r.text[:300])
    r = client.post(f"{base}/new_script", json={"name": ""})
    check("new_script proxy 400", r.status_code == 400, r.text[:200])

    r = client.get(f"{base}/audio_files")
    check("audio_files proxied", r.status_code == 200 and r.json()["files"][0]["name"] == "a.mp3", r.text[:200])

    r = client.post(f"{base}/save", content=b"{not json", headers={"Content-Type": "application/json"})
    check("save bad json 400", r.status_code == 400 and r.json()["error"] == "bad_request", r.text[:200])

    # --- binary streaming
    r = client.get(f"{base}/media", params={"path": "/m/v.mp4"})
    check("media 200 stream", r.status_code == 200 and r.content == MEDIA_BYTES and r.headers.get("content-type", "").startswith("video/mp4"),
          f"{r.status_code} {r.headers.get('content-type')}")
    r = client.get(f"{base}/media", params={"path": "/m/v.mp4"}, headers={"Range": "bytes=4-9"})
    check("media range 206", r.status_code == 206 and r.content == MEDIA_BYTES[4:10]
          and r.headers.get("content-range") == f"bytes 4-9/{len(MEDIA_BYTES)}" and r.headers.get("accept-ranges") == "bytes",
          f"{r.status_code} {dict(r.headers)}")
    r = client.get(f"{base}/line_audio", params={"project_dir": "/p", "index": 3})
    check("line_audio stream", r.status_code == 200 and r.content == b"RIFFwav" and r.headers.get("content-type", "").startswith("audio/wav"), r.text[:100])
    r = client.get(f"{base}/line_audio", params={"project_dir": "/p", "index": 3, "script_path": "/s.json"})
    last_la = [c for c in CALLS if c[0] == "GET" and c[1] == "/api/line_audio"][-1]
    check("line_audio forwards script_path", r.status_code == 200 and last_la[2].get("script_path") == "/s.json", last_la)
    r = client.get(f"{base}/bgm_audio", params={"path": "/m/a.mp3"})
    check("bgm_audio stream", r.status_code == 200 and r.content == b"ID3mp3" and r.headers.get("content-type", "").startswith("audio/mpeg"), r.text[:100])
    r = client.get(f"{base}/rendered", params={"path": "/o.mp4"})
    check("rendered 404 passthrough", r.status_code == 404 and r.json()["error"] == "editor_error", r.text[:200])

    # --- synth proxy routes
    r = client.get(f"{base}/synth_status", params={"project_dir": "/p"})
    check("synth_status GET proxy", r.status_code == 200 and r.json().get("running") is False
          and r.json().get("echo", {}).get("project_dir") == "/p", r.text[:200])
    r = client.post(f"{base}/synth_lines", json={"script_path": "/s.json", "project_dir": "/p", "force": False})
    check("synth_lines POST proxy", r.status_code == 200 and r.json().get("ok") is True
          and r.json().get("started") is True
          and r.json().get("echo", {}).get("script_path") == "/s.json", r.text[:200])

    # --- TTS proxy routes
    r = client.get(f"{base}/tts/providers")
    check("tts providers GET proxy", r.status_code == 200 and r.json()["providers"][0]["id"] == "irodori-openai"
          and "api_key_env" in r.json()["providers"][0], r.text[:200])
    r = client.post(f"{base}/tts/providers", json={"provider": {"id": "irodori-openai", "base_url": "http://127.0.0.1:8088"}})
    check("tts providers POST proxy", r.status_code == 200 and r.json().get("revision") == 3
          and r.json().get("saved", {}).get("provider", {}).get("id") == "irodori-openai", r.text[:200])
    r = client.post(f"{base}/tts/test", json={"provider": {"id": "irodori-openai", "base_url": "http://127.0.0.1:8088"}})
    check("tts test POST proxy", r.status_code == 200 and r.json().get("message") == "接続OK・合成未確認"
          and r.json().get("echo", {}).get("provider", {}).get("base_url") == "http://127.0.0.1:8088", r.text[:200])
    r = client.post(f"{base}/tts/start", json={"provider": {"id": "irodori-openai", "base_url": "http://127.0.0.1:8088"}})
    check("tts start POST proxy (async start relay)", r.status_code == 200 and r.json().get("state") == "starting"
          and r.json().get("starting") is True and r.json().get("echo", {}).get("provider", {}).get("id") == "irodori-openai", r.text[:200])
    # test/preview は起動を待たないため通常の上流 timeout（延長しない）
    seen_to = {}
    orig_ac = plugin_api.httpx.AsyncClient

    class _AC(orig_ac):
        def __init__(self, *a, **k):
            seen_to["timeout"] = k.get("timeout")
            super().__init__(*a, **k)

    plugin_api.httpx.AsyncClient = _AC
    try:
        r = client.post(f"{base}/tts/test", json={"provider": {"id": "irodori-openai", "base_url": "http://127.0.0.1:8088", "start_timeout_seconds": 300}})
    finally:
        plugin_api.httpx.AsyncClient = orig_ac
    check("tts test proxy does not extend timeout for start wait (normal gateway timeout)",
          r.status_code == 200 and seen_to.get("timeout") is not None and float(seen_to["timeout"]) <= float(plugin_api.TIMEOUT), seen_to)
    check("tts wait timeout helper removed (no start_timeout-based extension)", not hasattr(plugin_api, "_tts_wait_timeout"))
    r = client.get(f"{base}/tts/voices", params={"providerId": "irodori-openai", "base_url": "http://x"})
    check("tts voices GET proxy forwards params", r.status_code == 200 and r.json()["voices"][0]["id"] == "v1"
          and r.json()["echo"].get("base_url") == "http://x", r.text[:200])
    r = client.post(f"{base}/tts/preview", json={"provider": {"id": "irodori-openai", "base_url": "http://x"},
                                                  "tts": {"voice_mode": "id", "voice": "v1"}})
    check("tts preview JSON proxy", r.status_code == 200 and r.json().get("ok") is True
          and r.json().get("mime") == "audio/wav" and r.json().get("echo", {}).get("tts", {}).get("voice") == "v1", r.text[:200])
    r = client.post(f"{base}/tts/preview?format=audio", json={"provider": {"id": "irodori-openai", "base_url": "http://x"}, "tts": {}})
    check("tts preview binary proxy", r.status_code == 200 and r.content == b"RIFFwav"
          and r.headers.get("content-type", "").startswith("audio/wav"), r.text[:100])

    # --- editor down
    plugin_api.EDITOR_BASE = f"http://127.0.0.1:{free_port()}"
    r = client.get(f"{base}/projects")
    j = r.json()
    check("down -> 503 JSON", r.status_code == 503 and j.get("error") == "editor_unreachable" and "editor_base" in j and "message" in j, r.text[:300])
    r = client.get(f"{base}/info")
    check("info down reachable=false", r.status_code == 200 and r.json().get("reachable") is False, r.text[:200])
    r = client.get(f"{base}/media", params={"path": "/m/v.mp4"})
    check("media down -> 503 JSON", r.status_code == 503 and r.json().get("error") == "editor_unreachable", r.text[:200])

    srv.shutdown()
    failed = [n for n, ok, _ in results if not ok]
    print(json.dumps({"ok": not failed, "passed": len(results) - len(failed), "total": len(results),
                      "failed": failed, "detail": [{"name": n, "extra": e} for n, ok, e in results if not ok]},
                     ensure_ascii=False))
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
