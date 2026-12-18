"""TTS providers / adapters / render-cache probe (run with editor-venv python).

    editor-venv/bin/python tests/helpers/tts_probe.py

Starts a local dummy TTS server (qwen3tts / OpenAI-compatible / Irodori-compatible endpoints,
auth/5xx/slow failure routes), then exercises the real editor app (TestClient) and make_longform
in temp data dirs. Never touches ~/.hermes or 8770.
Prints a JSON summary ({"ok": bool, "results": [[name, ok, extra], ...]}) on the last line.
"""
from __future__ import annotations

import base64
import copy
import importlib.util
import contextlib
import io
import json
import os
import socket
import sys
import tempfile
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[2]
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT

SERVER_DIR = _PKG / "server"


def make_wav(rate=24000, ch=1, seconds=0.2, value=1200) -> bytes:
    n = int(rate * seconds)
    bio = io.BytesIO()
    with wave.open(bio, "wb") as w:
        w.setnchannels(ch)
        w.setsampwidth(2)
        w.setframerate(rate)
        frame = b"".join(int(value).to_bytes(2, "little", signed=True) for _ in range(ch))
        w.writeframes(frame * n)
    return bio.getvalue()


class DummyState:
    def __init__(self):
        self.requests: list[dict] = []
        self.voice_list = [
            # 実 Irodori-TTS-Server の GET /v1/audio/voices（data[] 形式）
            {"id": "none", "object": "voice", "ref_wav": None, "ref_wavs": None, "no_ref": True},
            {"id": "calm-low-f", "object": "voice", "name": "落ち着いた低めの女性"},
            {"id": "bright-m", "object": "voice", "name": "明るい男性"},
        ]


def start_dummy(state: DummyState):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):  # noqa: D401
            pass

        def _send(self, code: int, body: bytes, ctype: str = "application/json", extra_headers: dict | None = None):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            for k, v in (extra_headers or {}).items():
                self.send_header(k, v)
            try:
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                # クライアント側がタイムアウトで閉じた後の遅延応答（slow ルート）でサーバースレッドが落ちないようにする
                pass

        def _route(self, method: str):
            parsed = urlparse(self.path)
            path = parsed.path
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            body = None
            if raw:
                try:
                    body = json.loads(raw.decode("utf-8"))
                except Exception:
                    body = raw.decode("utf-8", "replace")
            state.requests.append({
                "method": method, "path": path, "body": body,
                "auth": self.headers.get("Authorization", ""),
                "query": parsed.query,
            })
            if "slow" in path:
                time.sleep(1.2)
            if "redirect" in path and "redirect-target" not in path:
                target = f"http://127.0.0.1:{self.server.server_address[1]}/redirect-target"
                self._send(302, b"", "text/plain", {"Location": target})
                return
            if "redirect-target" in path:
                self._send(200, json.dumps({"ok": True, "target": True}).encode())
                return
            if "caption400" in path and method == "POST":
                self._send(400, json.dumps({
                    "error": {
                        "message": "This MeanFlow model was distilled without voice captions; use a speaker reference or no speaker condition",
                        "type": "invalid_request_error",
                    }
                }).encode())
                return
            if "/health" in path and "/nohealth/" in path:
                self._send(404, json.dumps({"detail": "Not Found"}).encode())
                return
            if "unauth" in path:
                self._send(401, json.dumps({"error": "unauthorized"}).encode())
                return
            if "err500" in path:
                self._send(503, json.dumps({"error": "unavailable"}).encode())
                return
            if method == "GET":
                if path.endswith("/v1/audio/voices") or path.endswith("/audio/voices"):
                    # 実サーバ形式: {"object":"list","data":[{id,object,no_ref,...}]}
                    self._send(200, json.dumps({"object": "list", "data": state.voice_list}).encode())
                    return
                if path.endswith("/v1/voices") or path.endswith("/voices"):
                    self._send(200, json.dumps({"object": "list", "data": state.voice_list}).encode())
                    return
                if path.endswith("/v1/tts"):
                    # 実際の Qwen3-TTS は POST 専用 → 405 を返す
                    self._send(405, json.dumps({"detail": "Method Not Allowed"}).encode())
                    return
                if "/noapi" in path:
                    self._send(404, json.dumps({"detail": "Not Found"}).encode())
                    return
                self._send(200, json.dumps({"ok": True}).encode())
                return
            if path.endswith("/v1/tts"):
                audio = make_wav(24000, 1, 0.15)
                self._send(200, json.dumps({"audio": base64.b64encode(audio).decode()}).encode())
                return
            if path.endswith("/v1/audio/speech"):
                # 16kHz stereo を返して PCM16 24k mono への変換も通す
                audio = make_wav(16000, 2, 0.15)
                self._send(200, audio, "audio/wav")
                return
            self._send(404, json.dumps({"error": "not found", "path": path}).encode())

        def do_GET(self):
            self._route("GET")

        def do_POST(self):
            self._route("POST")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port


def main() -> int:
    results: list[list] = []

    def check(name, cond, extra=""):
        results.append([name, bool(cond), str(extra)[:260]])

    data_dir = Path(tempfile.mkdtemp(prefix="cutline-tts-data-"))
    os.environ["CUTLINE_DATA_DIR"] = str(data_dir)
    os.environ["CUTLINE_PROJECTS_DIR"] = str(data_dir / "projects")
    os.environ["CUTLINE_TTS_TEST_TIMEOUT"] = "0.4"
    os.environ["CUTLINE_TTS_PREVIEW_TIMEOUT"] = "0.5"
    # ローカルに実 Qwen サーバーがあってもテストがそれを使わないよう向き先を固定（ダミー server 起動後に上書き）
    os.environ["SECRET_IRODORI_TOKEN"] = "super-secret-token-value-xyz"
    (data_dir / "scripts").mkdir(parents=True, exist_ok=True)
    (data_dir / "projects").mkdir(parents=True, exist_ok=True)
    (data_dir / "demo.mp4").write_bytes(b"fake-video")
    if str(SERVER_DIR) not in sys.path:
        sys.path.insert(0, str(SERVER_DIR))

    state = DummyState()
    srv, port = start_dummy(state)
    base = f"http://127.0.0.1:{port}"

    os.environ["CUTLINE_QWEN_TTS_URL"] = base + "/v1/tts"
    import tts  # noqa: E402
    import make_longform  # noqa: E402

    def reset_req():
        state.requests.clear()

    try:
        # ---------------- store / sanitize (no secrets) ----------------
        irodori_cfg = {
            "id": "irodori-openai", "kind": "irodori-openai", "name": "Irodori-TTS",
            "base_url": base, "model": "irodori-tts", "api_key_env": "SECRET_IRODORI_TOKEN",
            "enabled": True,
        }
        saved = tts.save_providers({"provider": irodori_cfg})
        pub = saved["providers"][0]
        raw_store = tts.store_path().read_text(encoding="utf-8")
        check("store: save irodori revision 1", saved["revision"] == 1 and pub["configured"] is True, saved.get("revision"))
        check("store: api_key_env is a name only (no secret in file/response)",
              "SECRET_IRODORI_TOKEN" in raw_store and "super-secret-token-value-xyz" not in raw_store
              and "super-secret-token-value-xyz" not in json.dumps(saved),
              pub)
        check("store: api_key_env_set reflected without value", pub.get("api_key_env_set") is True)
        check("store: irodori supports_speed true", pub.get("supports_speed") is True, pub)
        saved_openai = tts.save_providers({"provider": {"id": "openai", "base_url": base + "/v1", "model": "tts-1"}})
        oa = [p for p in saved_openai["providers"] if p["id"] == "openai"][0]
        check("store: openai supports_speed defaults false unless explicit", oa.get("supports_speed") is False, oa)
        oa2 = tts.save_providers({"provider": {"id": "openai", "base_url": base + "/v1", "model": "tts-1", "supports_speed": True}})
        check("store: openai supports_speed true persisted",
              [p for p in oa2["providers"] if p["id"] == "openai"][0].get("supports_speed") is True)
        listed = tts.list_providers()
        check("store: fixed provider list order + templates",
              [p["id"] for p in listed["providers"]] == ["irodori-openai", "qwen3tts", "openai", "irodori-cpu", "voicevox"], [p["id"] for p in listed["providers"]])
        check("store: voicevox marked coming_soon/disabled",
              any(p["id"] == "voicevox" and p["coming_soon"] and not p["enabled"] for p in listed["providers"]))
        try:
            tts.save_providers({"provider": {"id": "voicevox", "base_url": base}})
            vv_rejected = False
        except ValueError as exc:
            vv_rejected = "VOICEVOX" in str(exc)
        check("store: voicevox cannot be saved", vv_rejected)

        # invalid provider validation
        bad_cases = [
            {"id": "irodori-openai", "base_url": "ftp://x"},
            {"id": "irodori-openai", "base_url": "http://user:pass@127.0.0.1:1"},
            {"id": "irodori-openai", "base_url": base, "api_key_env": "sk-actual-secret-key"},
            {"id": "irodori-openai", "base_url": base, "model": ""},
        ]
        bad_ok = True
        for c in bad_cases:
            try:
                tts.sanitize_provider(c)
                bad_ok = False
            except ValueError:
                pass
        check("store: invalid base_url/env-name/model rejected", bad_ok)
        # URL 検証: http/https のみ・userinfo 禁止・制御文字禁止を明示的に確認
        bad_urls = [
            "ftp://127.0.0.1:8088", "//127.0.0.1:8088", "http://",
            "http://user:pass@127.0.0.1:8088", "http://user@127.0.0.1:8088",
            "http://127.0.0.1:8088/a\x07b", "http://127.0.0.1:8088/a\nb", "javascript:alert(1)",
        ]
        url_rejected = True
        for bad_u in bad_urls:
            try:
                tts._clean_base_url(bad_u)
                url_rejected = False
            except ValueError:
                pass
        check("url policy: non-http(s), userinfo and control-char URLs rejected", url_rejected)
        check("url policy: http and https allowed (trailing slash stripped)",
              tts._clean_base_url("http://127.0.0.1:8088/") == "http://127.0.0.1:8088"
              and tts._clean_base_url("https://example.com/api/") == "https://example.com/api")

        # ---------------- app endpoints ----------------
        import app as editor_app
        from fastapi.testclient import TestClient

        client = TestClient(editor_app.app)
        r = client.get("/api/tts/providers")
        j = r.json()
        check("api: GET /api/tts/providers", r.status_code == 200 and len(j["providers"]) == 5 and "super-secret" not in r.text, r.status_code)
        check("api: GET /api/tts/providers exposes api_key_env/api_key_env_set only (never secret value)",
              all("api_key_env" in p and "api_key_env_set" in p and "api_key" not in p for p in j["providers"])
              and "super-secret-token-value-xyz" not in r.text,
              [sorted(p.keys()) for p in j["providers"]])
        r_post = client.post("/api/tts/providers", json={"provider": {**irodori_cfg, "api_key": "super-secret-token-value-xyz"}})
        pj = r_post.json() if r_post.status_code == 200 else {}
        check("api: POST /api/tts/providers never echoes API key value (api_key_env/api_key_env_set only)",
              r_post.status_code == 200
              and "super-secret-token-value-xyz" not in r_post.text
              and all("api_key_env" in p and "api_key_env_set" in p and "api_key" not in p for p in pj.get("providers", []))
              and "super-secret-token-value-xyz" not in tts.store_path().read_text(encoding="utf-8"),
              r_post.text[:400])

        # connection test (unsaved input, no synthesis)
        reset_req()
        r = client.post("/api/tts/test", json={"provider": {"id": "irodori-openai", "base_url": base, "model": "irodori-tts"}})
        j = r.json()
        check("api: test unsaved provider -> ok / 接続OK・合成未確認",
              r.status_code == 200 and j.get("ok") is True and j.get("message") == "接続OK・合成未確認", j)
        check("api: test does not synthesize (GET only; irodori hits /health)", len(state.requests) == 1 and state.requests[0]["method"] == "GET" and state.requests[0]["path"] == "/health", state.requests)

        r = client.post("/api/tts/test", json={"provider": {"id": "irodori-openai", "base_url": base + "/unauth"}})
        j = r.json()
        check("api: test 401 -> unauthorized message",
              j.get("ok") is False and j.get("state") == "unauthorized"
              and j.get("message") == "認証に失敗しました。環境変数名とサーバー側のキーを確認してください", j)
        r = client.post("/api/tts/test", json={"provider": {"id": "irodori-openai", "base_url": base + "/err500"}})
        j = r.json()
        check("api: test 503 -> サーバーエラー (HTTP 503)",
              j.get("ok") is False and j.get("state") == "server_error" and "サーバーエラー (HTTP 503)" in j.get("message", ""), j)
        r = client.post("/api/tts/test", json={"provider": {"id": "irodori-openai", "base_url": base + "/slow"}})
        j = r.json()
        check("api: test timeout -> timeout message",
              j.get("ok") is False and j.get("state") == "timeout" and j.get("message") == "接続がタイムアウトしました", j)
        # closed port -> unreachable
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        closed_port = s.getsockname()[1]
        s.close()
        r = client.post("/api/tts/test", json={"provider": {"id": "irodori-openai", "base_url": f"http://127.0.0.1:{closed_port}"}})
        j = r.json()
        check("api: test connection refused -> unreachable message",
              j.get("ok") is False and j.get("state") == "unreachable"
              and j.get("message") == "接続できません。URLとサーバーの起動状態を確認してください", j)

        # メタデータIP/ホスト拒否（loopback/private は許可したまま）
        for bad_url in [
            "http://169.254.169.254/latest",
            "http://169.254.170.2/v2/credentials",
            "http://100.100.100.200/latest/meta-data",
            "http://[fd00:ec2::254]/latest",
            "http://metadata.google.internal/computeMetadata",
            "http://2852039166/latest",
            "http://0xa9fea9fe/latest",
        ]:
            before = len(state.requests)
            r = client.post("/api/tts/test", json={"provider": {"id": "irodori-openai", "base_url": bad_url}})
            j = r.json()
            check("api: metadata url rejected without network: " + bad_url,
                  j.get("ok") is False and j.get("state") == "invalid_config"
                  and "メタデータ" in j.get("message", "") and len(state.requests) == before, j)
        for ok_url in ["http://127.0.0.1:8088", "http://192.168.1.20:8088", "http://10.0.0.5:8088"]:
            check("url policy: loopback/private allowed: " + ok_url, tts._clean_base_url(ok_url) == ok_url.rstrip("/"))
        # リダイレクトは自動追従しない
        reset_req()
        r = client.post("/api/tts/test", json={"provider": {"id": "irodori-openai", "base_url": base + "/redirect"}})
        j = r.json()
        check("api: redirect not followed on test (invalid_config + explicit message)",
              j.get("ok") is False and j.get("state") == "invalid_config"
              and "リダイレクト" in j.get("message", "") and j.get("http_status") == 302
              and all("redirect-target" not in x["path"] for x in state.requests)
              and len(state.requests) == 1, (j, state.requests))
        reset_req()
        j = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-openai", "base_url": base + "/redirect"},
            "tts": {"voice_mode": "id", "voice": "x"},
        }).json()
        check("api: redirect not followed on preview",
              j.get("ok") is False and j.get("state") == "invalid_config"
              and "リダイレクト" in j.get("message", "")
              and all("redirect-target" not in x["path"] for x in state.requests), (j, state.requests))

        # kind-specific probe: qwen3tts POST-only URL (GET 405) must not be treated as failure
        reset_req()
        r = client.post("/api/tts/test", json={"provider": {"id": "qwen3tts", "base_url": base + "/v1/tts"}})
        j = r.json()
        check("api: test qwen3tts POST-only URL GET 405 -> サーバーに到達・合成未確認",
              j.get("ok") is True and j.get("state") == "reachable" and j.get("http_status") == 405
              and j.get("message") == "サーバーに到達・合成未確認",
              j)
        check("api: qwen3tts probe hits configured URL directly (kind-specific)",
              len(state.requests) == 1 and state.requests[0]["method"] == "GET" and state.requests[0]["path"] == "/v1/tts",
              state.requests)
        # irodori/openai probe uses /v1/models first; 404 on models+base -> reachable message
        reset_req()
        r = client.post("/api/tts/test", json={"provider": {"id": "irodori-openai", "base_url": base + "/noapi"}})
        j = r.json()
        check("api: test irodori 404 on models+base -> サーバーに到達・合成未確認",
              j.get("ok") is True and j.get("state") == "reachable"
              and j.get("message") == "サーバーに到達・合成未確認", j)
        check("api: irodori probe tries /health then /v1/models (never base root)",
              [x["path"] for x in state.requests] == ["/noapi/health", "/noapi/v1/models"],
              [x["path"] for x in state.requests])
        # /health が404でも /v1/models が200なら接続OK（フォールバック）
        reset_req()
        r = client.post("/api/tts/test", json={"provider": {"id": "irodori-openai", "base_url": base + "/nohealth"}})
        j = r.json()
        check("api: irodori /health 404 -> falls back to /v1/models and succeeds",
              j.get("ok") is True and j.get("state") == "ok" and j.get("message") == "接続OK・合成未確認"
              and [x["path"] for x in state.requests] == ["/nohealth/health", "/nohealth/v1/models"],
              (j, [x["path"] for x in state.requests]))
        reset_req()
        r = client.post("/api/tts/test", json={"provider": {"id": "openai", "base_url": base + "/v1", "model": "tts-1"}})
        j = r.json()
        check("api: test openai base ending /v1 probes /v1/models",
              j.get("ok") is True and j.get("state") == "ok" and j.get("message") == "接続OK・合成未確認"
              and len(state.requests) == 1 and state.requests[0]["path"] == "/v1/models",
              (j, state.requests))

        # voices（実サーバは GET /v1/audio/voices → object=list / data[]）
        reset_req()
        r = client.get("/api/tts/voices", params={"providerId": "irodori-openai"})
        j = r.json()
        check("api: voices for irodori parses data[] and includes none label",
              r.status_code == 200 and j.get("supported") is True
              and [v["id"] for v in j.get("voices", [])] == ["none", "calm-low-f", "bright-m"]
              and j["voices"][0].get("name") == "指定なし（none）", j)
        check("api: voices hits /v1/audio/voices (not legacy /v1/voices)",
              [x["path"] for x in state.requests] == ["/v1/audio/voices"], [x["path"] for x in state.requests])
        r = client.get("/api/tts/voices", params={"providerId": "qwen3tts"})
        j = r.json()
        check("api: voices unsupported for qwen3tts", j.get("supported") is False and j.get("voices") == [], j)
        # unsaved voice lookup via query overrides
        r = client.get("/api/tts/voices", params={"providerId": "irodori-openai", "base_url": base})
        check("api: voices with unsaved base_url", r.json().get("supported") is True and len(r.json().get("voices", [])) == 3, r.json())

        # preview: qwen3tts (saved config)
        qwen_cfg = {"id": "qwen3tts", "base_url": base + "/v1/tts"}
        client.post("/api/tts/providers", json={"provider": qwen_cfg})
        reset_req()
        r = client.post("/api/tts/preview", json={"provider": qwen_cfg, "tts": {"voice": "Ono_Anna", "instruct": "落ち着いて"}})
        check("api: preview qwen returns wav binary", r.status_code == 200 and r.headers.get("content-type", "").startswith("audio/wav") and r.content[:4] == b"RIFF", r.status_code)
        req_tts = [x for x in state.requests if x["path"].endswith("/v1/tts") and x["method"] == "POST"]
        check("api: qwen preview sends legacy-compatible body + fixed phrase",
              len(req_tts) == 1 and req_tts[0]["body"]["text"] == tts.PREVIEW_TEXT
              and req_tts[0]["body"]["speaker"] == "Ono_Anna" and req_tts[0]["body"]["instruct"] == "落ち着いて"
              and req_tts[0]["body"]["non_streaming_mode"] is True, req_tts)
        r = client.post("/api/tts/preview?format=json", json={"provider": qwen_cfg, "tts": {"voice": "Ono_Anna"}})
        j = r.json()
        check("api: preview format=json returns base64 audio", j.get("ok") is True and j.get("mime") == "audio/wav" and base64.b64decode(j["audio_base64"]).startswith(b"RIFF"), list(j.keys()))
        check("api: preview does not create scripts/project files", list((data_dir / "projects").glob("*")) == [] and list((data_dir / "scripts").glob("*")) == [])

        # preview: irodori caption mode + unsaved provider + Bearer env
        reset_req()
        r = client.post("/api/tts/preview", json={
            "provider": irodori_cfg,
            "tts": {"voice_mode": "caption", "voice_caption": "落ち着いた低めの女性", "style_caption": "ゆっくりめ", "speed": 1.1},
        })
        check("api: preview irodori caption -> wav", r.status_code == 200 and r.content[:4] == b"RIFF", r.status_code)
        speech = [x for x in state.requests if x["path"].endswith("/v1/audio/speech")]
        body = speech[0]["body"] if speech else {}
        check("api: irodori body {model, input, voice:'none', response_format:wav, speed, irodori{voice_caption,style_caption}}",
              len(speech) == 1 and body.get("model") == "irodori-tts" and body.get("input") == tts.PREVIEW_TEXT
              and body.get("voice") == "none" and body.get("response_format") == "wav" and body.get("speed") == 1.1
              and body.get("irodori", {}).get("voice_caption") == "落ち着いた低めの女性"
              and body.get("irodori", {}).get("style_caption") == "ゆっくりめ"
              and "ref_wav" not in body.get("irodori", {}), body)
        check("api: irodori Bearer from env var name (value not logged)",
              speech and speech[0]["auth"] == "Bearer super-secret-token-value-xyz")
        # normalize 16k stereo -> 24k mono PCM16
        r = client.post("/api/tts/preview?format=json", json={
            "provider": irodori_cfg, "tts": {"voice_mode": "id", "voice": "calm-low-f"},
        })
        audio = base64.b64decode(r.json()["audio_base64"])
        with wave.open(io.BytesIO(audio), "rb") as w:
            params = (w.getnchannels(), w.getsampwidth(), w.getframerate())
        check("api: provider wav normalized to 24k mono PCM16", params == (1, 2, 24000), params)

        # irodori id mode body
        reset_req()
        client.post("/api/tts/preview?format=json", json={"provider": irodori_cfg, "tts": {"voice_mode": "id", "voice": "calm-low-f"}})
        speech = [x for x in state.requests if x["path"].endswith("/v1/audio/speech")]
        check("api: irodori id mode sends voice id without voice_caption",
              speech and speech[0]["body"].get("voice") == "calm-low-f" and "voice_caption" not in speech[0]["body"].get("irodori", {}), speech[0]["body"] if speech else None)
        # voice:"none" は id モードの正当値（no speaker condition）
        reset_req()
        r = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-openai", "base_url": base},
            "tts": {"voice_mode": "id", "voice": "none", "style_caption": "ゆっくり、聞き取りやすく"},
        })
        speech = [x for x in state.requests if x["path"].endswith("/v1/audio/speech")]
        check("api: irodori id mode voice none allowed (no speaker condition)",
              r.json().get("ok") is True and speech and speech[0]["body"].get("voice") == "none"
              and speech[0]["body"].get("irodori", {}).get("style_caption") == "ゆっくり、聞き取りやすく"
              and "voice_caption" not in speech[0]["body"].get("irodori", {}), r.json())
        # MeanFlow 音声キャプション非対応の 400 は detail（error.message）を保持する
        reset_req()
        r = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-openai", "base_url": base + "/caption400"},
            "tts": {"voice_mode": "caption", "voice": "none", "voice_caption": "落ち着いた低めの女性"},
        })
        j = r.json()
        check("api: voice_caption 400 keeps server error.message in detail (MeanFlow)",
              j.get("ok") is False and j.get("state") == "server_error" and j.get("http_status") == 400
              and "サーバーエラー (HTTP 400)" in j.get("message", "")
              and "MeanFlow model was distilled without voice captions" in j.get("detail", ""), j)
        # ref mode body
        reset_req()
        r = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-openai", "base_url": base},
            "tts": {"voice_mode": "ref", "voice": "none", "ref_wav": "/srv/voices/ref.wav"},
        })
        speech = [x for x in state.requests if x["path"].endswith("/v1/audio/speech")]
        check("api: irodori ref mode sends voice none + ref_wav only (択一)",
              r.json().get("ok") is True and speech and speech[0]["body"].get("voice") == "none"
              and speech[0]["body"].get("irodori", {}).get("ref_wav") == "/srv/voices/ref.wav"
              and "voice_caption" not in speech[0]["body"].get("irodori", {}), r.json())
        # ref_wav traversal rejected
        r = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-openai", "base_url": base},
            "tts": {"voice_mode": "ref", "ref_wav": "/srv/../etc/passwd"},
        })
        check("api: ref_wav traversal rejected", r.json().get("ok") is False and r.json().get("state") == "invalid_config" and ".." in r.json().get("message", ""), r.json())
        # ref_wav は CUTLINE_TTS_REF_ROOTS 配下のみ許可（境界・外・相対・制御文字）
        ref_root = data_dir / "refs"
        ref_root.mkdir(exist_ok=True)
        ref_inside = ref_root / "voice.wav"
        ref_inside.write_bytes(b"RIFF")
        ref_outside = data_dir / "outside-voice.wav"
        ref_outside.write_bytes(b"RIFF")
        old_ref_roots = os.environ.get("CUTLINE_TTS_REF_ROOTS")
        os.environ["CUTLINE_TTS_REF_ROOTS"] = str(ref_root)
        try:
            meta_ref_ok = tts.sanitize_tts_meta({"providerId": "irodori-openai", "voice_mode": "ref", "ref_wav": str(ref_inside)})
            check("ref_wav: path under CUTLINE_TTS_REF_ROOTS allowed",
                  meta_ref_ok.get("ref_wav") == str(ref_inside), meta_ref_ok)
            def ref_rejected(path: str) -> bool:
                try:
                    tts.sanitize_tts_meta({"providerId": "irodori-openai", "voice_mode": "ref", "ref_wav": path})
                    return False
                except ValueError:
                    return True
            check("ref_wav: outside roots / relative / control chars rejected",
                  ref_rejected(str(ref_outside)) and ref_rejected("voices/ref.wav")
                  and ref_rejected(str(ref_inside) + "\x07"))
            reset_req()
            r_bad_ref = client.post("/api/tts/preview?format=json", json={
                "provider": {"id": "irodori-openai", "base_url": base},
                "tts": {"voice_mode": "ref", "voice": "none", "ref_wav": str(ref_outside)},
            })
            check("api: ref_wav outside CUTLINE_TTS_REF_ROOTS rejected without synthesis",
                  r_bad_ref.json().get("ok") is False and r_bad_ref.json().get("state") == "invalid_config"
                  and not any(x["path"].endswith("/v1/audio/speech") for x in state.requests),
                  r_bad_ref.json())
            reset_req()
            r_ok_ref = client.post("/api/tts/preview?format=json", json={
                "provider": {"id": "irodori-openai", "base_url": base},
                "tts": {"voice_mode": "ref", "voice": "none", "ref_wav": str(ref_inside)},
            })
            speech = [x for x in state.requests if x["path"].endswith("/v1/audio/speech")]
            check("api: ref_wav inside CUTLINE_TTS_REF_ROOTS accepted and sent",
                  r_ok_ref.json().get("ok") is True and speech
                  and speech[0]["body"].get("irodori", {}).get("ref_wav") == str(ref_inside),
                  r_ok_ref.json())
        finally:
            if old_ref_roots is None:
                os.environ.pop("CUTLINE_TTS_REF_ROOTS", None)
            else:
                os.environ["CUTLINE_TTS_REF_ROOTS"] = old_ref_roots
        # openai mode body (no irodori extras, speed allowed)
        reset_req()
        r = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "openai", "base_url": base, "model": "tts-1"},
            "tts": {"voice_mode": "id", "voice": "alloy", "speed": 0.9},
        })
        speech = [x for x in state.requests if x["path"].endswith("/v1/audio/speech")]
        check("api: openai-compatible body has no irodori extras",
              r.json().get("ok") is True and speech and speech[0]["body"].get("model") == "tts-1"
              and speech[0]["body"].get("voice") == "alloy" and speech[0]["body"].get("speed") == 0.9
              and "irodori" not in speech[0]["body"], speech[0]["body"] if speech else None)
        # preview errors
        reset_req()
        j = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-openai", "base_url": base + "/unauth"}, "tts": {"voice_mode": "id", "voice": "x"},
        }).json()
        check("api: preview 401 -> unauthorized message", j.get("ok") is False and j.get("state") == "unauthorized"
              and j.get("message") == "認証に失敗しました。環境変数名とサーバー側のキーを確認してください", j)
        j = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-openai", "base_url": base + "/err500"}, "tts": {"voice_mode": "id", "voice": "x"},
        }).json()
        check("api: preview 503 -> サーバーエラー (HTTP 503)", j.get("ok") is False and "サーバーエラー (HTTP 503)" in j.get("message", ""), j)
        j = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-openai", "base_url": base + "/slow"}, "tts": {"voice_mode": "id", "voice": "x"},
        }).json()
        check("api: preview timeout -> timeout message", j.get("ok") is False and j.get("state") == "timeout" and j.get("message") == "接続がタイムアウトしました", j)
        j = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "voicevox", "base_url": base}, "tts": {"voice_mode": "id", "voice": "x"},
        }).json()
        check("api: preview voicevox unsupported", j.get("ok") is False, j)

        # ---------------- meta.tts roundtrip / legacy compat ----------------
        script_path = data_dir / "scripts" / "tts-demo-script.json"
        legacy_meta = {"voice": "Ono_Anna", "instruct": "やわらかく", "source_video": str(data_dir / "demo.mp4"), "project_dir": str(data_dir / "projects" / "tts-demo-render")}
        r = client.post("/api/save", json={
            "script_path": str(script_path), "project_dir": legacy_meta["project_dir"], "source_video": legacy_meta["source_video"],
            "meta": legacy_meta, "lines": [{"id": "L0001", "at": 0.5, "text": "こんにちは"}], "base_revision": 0, "by": "human",
        })
        check("meta: legacy script save ok", r.status_code == 200, r.text[:120])
        disk = json.loads(script_path.read_text(encoding="utf-8"))
        check("meta: legacy script keeps meta.voice/instruct and has no meta.tts", disk["meta"].get("voice") == "Ono_Anna" and "tts" not in disk["meta"], disk["meta"])
        tts_meta = {
            "providerId": "irodori-openai", "model": "irodori-tts", "voice_mode": "caption",
            "voice": "none", "voice_caption": "落ち着いた低めの女性", "style_caption": "少しゆっくり",
            "speed": 1.0,
        }
        r = client.post("/api/save", json={
            "script_path": str(script_path), "project_dir": legacy_meta["project_dir"], "source_video": legacy_meta["source_video"],
            "meta": {**legacy_meta, "tts": tts_meta}, "lines": disk["lines"], "base_revision": 1, "by": "human",
        })
        disk = json.loads(script_path.read_text(encoding="utf-8"))
        check("meta: meta.tts saved roundtrip", r.status_code == 200 and disk["meta"].get("tts", {}).get("voice_caption") == "落ち着いた低めの女性"
              and disk["meta"]["tts"].get("voice_mode") == "caption" and disk["meta"]["tts"].get("voice") == "none", disk["meta"].get("tts"))
        r = client.get("/api/project", params={"script_path": str(script_path), "project_dir": legacy_meta["project_dir"], "source_video": legacy_meta["source_video"]})
        check("meta: /api/project returns meta.tts", r.status_code == 200 and r.json()["script"]["meta"].get("tts", {}).get("providerId") == "irodori-openai", r.text[:120])
        none_meta = tts.sanitize_tts_meta({"providerId": "irodori-openai", "voice_mode": "id", "voice": "none"})
        check("sanitize: id mode voice none allowed (no speaker condition)", none_meta.get("voice") == "none" and none_meta.get("voice_mode") == "id", none_meta)
        legacy_ref = tts.sanitize_tts_meta({"providerId": "irodori-openai", "voice_mode": "ref", "voice": "calm-low-f", "ref_wav": "/srv/ref.wav"})
        check("sanitize: irodori ref mode forces voice none (択一; legacy voice id dropped)",
              legacy_ref.get("voice") == "none" and legacy_ref.get("ref_wav") == "/srv/ref.wav", legacy_ref)
        legacy_body = tts._openai_body({"kind": "irodori-openai", "base_url": base, "model": "irodori-tts"}, legacy_ref, "こんにちは", "irodori-openai")
        check("build body: legacy ref meta sends voice none + ref_wav only",
              legacy_body.get("voice") == "none" and legacy_body.get("irodori", {}).get("ref_wav") == "/srv/ref.wav"
              and "voice_caption" not in legacy_body.get("irodori", {}), legacy_body)
        r = client.post("/api/save", json={
            "script_path": str(script_path), "project_dir": legacy_meta["project_dir"], "source_video": legacy_meta["source_video"],
            "meta": {**legacy_meta, "tts": {"providerId": "irodori-openai", "voice_mode": "ref", "ref_wav": "/x/../secret.wav"}},
            "lines": disk["lines"], "base_revision": 2, "by": "human",
        })
        check("meta: invalid meta.tts rejected 400", r.status_code == 400 and "meta.tts" in r.text, r.status_code)

        # ---------------- config resolution + digest ----------------
        cfg1 = tts.resolve_for_script({**legacy_meta, "tts": tts_meta})
        cfg2 = tts.resolve_for_script({**legacy_meta, "tts": {**tts_meta, "voice_caption": "明るい女性"}})
        check("resolve: voice setting changes digest", cfg1["digest"] != cfg2["digest"] and cfg1["cache_legacy"] is False)
        qwen_saved = {"id": "qwen3tts", "base_url": base + "/v1/tts"}
        saved_again = tts.save_providers({"provider": {**irodori_cfg, "model": "irodori-tts"}})
        cfg3 = tts.resolve_for_script({**legacy_meta, "tts": tts_meta})
        check("resolve: provider settings revision changes digest", saved_again["revision"] >= 3 and cfg3["digest"] != cfg1["digest"], (saved_again["revision"], cfg1["digest"][:6], cfg3["digest"][:6]))
        legacy_cfg = tts.resolve_for_script({"voice": "Ono_Anna", "instruct": "やわらかく"})
        check("resolve: no meta.tts -> legacy Qwen config", legacy_cfg["legacy"] is True and legacy_cfg["cache_legacy"] is True and legacy_cfg["provider"]["base_url"] == tts.LEGACY_QWEN_URL)
        # disabled provider -> explicit error (never fall back)
        tts.save_providers({"provider": {**irodori_cfg, "enabled": False}})
        try:
            tts.resolve_for_script({**legacy_meta, "tts": tts_meta})
            disabled_err = ""
        except tts.TtsConfigError as exc:
            disabled_err = str(exc)
        check("resolve: disabled provider raises explicit error", "無効" in disabled_err, disabled_err)
        # missing provider config -> error
        try:
            tts.resolve_for_script({**legacy_meta, "tts": {"providerId": "openai", "voice_mode": "id", "voice": "alloy"}}, store_file=data_dir / "empty-tts.json")
            missing_err = ""
        except tts.TtsConfigError as exc:
            missing_err = str(exc)
        check("resolve: unconfigured provider raises explicit error (no silent switch)", "未設定" in missing_err, missing_err)
        # re-enable irodori for render tests
        tts.save_providers({"provider": {**irodori_cfg, "enabled": True, "model": "irodori-tts"}})
    finally:
        pass

    # ---------------- lifecycle: オンデマンド起動・自動停止 ----------------
    try:
        import shlex
        import signal

        def free_port() -> int:
            sk = socket.socket()
            sk.bind(("127.0.0.1", 0))
            p = sk.getsockname()[1]
            sk.close()
            return p

        ctl = data_dir / "lifecycle_ctl.py"
        ctl_script = """
import http.server, json, os, signal, socketserver, subprocess, sys, time, wave, io
mode = sys.argv[1]; port = int(sys.argv[2]); sd = sys.argv[3]
def flag(n): return os.path.join(sd, n)
if mode == '_serve':
    with open(flag('started'), 'w') as f: f.write(str(os.getpid()))
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def _send(self, code, body, ctype='application/json'):
            self.send_response(code); self.send_header('Content-Type', ctype); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
        def do_GET(self):
            if '/health' in self.path or '/v1/models' in self.path:
                self._send(200, json.dumps({'ok': True}).encode())
            else: self._send(404, b'{}')
        def do_POST(self):
            n = int(self.headers.get('Content-Length') or 0); self.rfile.read(n)
            if '/v1/audio/speech' in self.path:
                buf = io.BytesIO(); w = wave.open(buf, 'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(b'\\x00\\x00' * 1600); w.close()
                self._send(200, buf.getvalue(), 'audio/wav')
            else: self._send(404, b'{}')
    socketserver.TCPServer.allow_reuse_address = True
    srv = socketserver.TCPServer(('127.0.0.1', port), H)
    srv.serve_forever()
elif mode == 'start':
    with open(flag('start_called'), 'a') as f: f.write('1\\n')
    subprocess.Popen([sys.executable, __file__, '_serve', str(port), sd], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, start_new_session=True, close_fds=True)
    time.sleep(0.2)
elif mode == 'stop':
    with open(flag('stop_called'), 'w') as f: f.write('1')
    p = flag('started')
    if os.path.exists(p):
        try: os.kill(int(open(p).read().strip()), signal.SIGTERM)
        except Exception: pass
    time.sleep(0.1)
"""
        ctl.write_text(ctl_script.lstrip(), encoding="utf-8")
        lf_port = free_port()
        lf_base = f"http://127.0.0.1:{lf_port}"
        pyq = shlex.quote(sys.executable)
        ctlq = shlex.quote(str(ctl))
        sdq = shlex.quote(str(data_dir))
        start_cmd = ["bash", "-c", f"{pyq} {ctlq} start {lf_port} {sdq}"]
        stop_cmd = ["bash", "-c", f"{pyq} {ctlq} stop {lf_port} {sdq}"]
        lf_cfg = {
            "id": "irodori-openai", "kind": "irodori-openai", "name": "Irodori Lifecycle",
            "base_url": lf_base, "model": "irodori-tts", "enabled": True,
            "start_command": start_cmd, "stop_command": stop_cmd,
            "start_timeout_seconds": 5, "idle_stop_seconds": 60,
        }
        old_poll = tts._POLL_INTERVAL
        old_clock = tts._clock
        old_sleep = tts._sleep
        tts._POLL_INTERVAL = 0.05
        tts.reset_lifecycle_state()

        def wait_provider(pid, pred, timeout_s=6.0):
            """GET /api/tts/providers をポーリングして条件を満たす provider を返す。"""
            end = time.time() + timeout_s
            last = None
            while time.time() < end:
                r = client.get("/api/tts/providers")
                if r.status_code == 200:
                    ps = r.json().get("providers") or []
                    last = next((x for x in ps if x and x.get("id") == pid), None)
                    if last is not None and pred(last):
                        return last
                time.sleep(0.05)
            return last

        try:
            # (d) コマンド検証: shell 禁止・危険な先頭トークン拒否・文字列/Windowsパス・既定値
            def bad_cmd(cmd) -> bool:
                try:
                    tts.sanitize_provider({"id": "irodori-openai", "base_url": "http://127.0.0.1:8088",
                                           "model": "irodori-tts", "start_command": cmd})
                    return False
                except ValueError:
                    return True

            bad_cases = [
                "python -c 1", ["python", "-c", "1"], ["sh", "-c", "true"], ["rm", "-rf", "/tmp"],
                ["/bin/rm", "x"], {"a": 1}, [1, 2], ["bash", ""], "bash -c 'unterminated",
                ["bash", "-c", "echo \x07"], ["bash"] * 41, ["bash", "x" * 2001],
            ]
            check("lifecycle: dangerous/non-whitelisted commands rejected", all(bad_cmd(c) for c in bad_cases),
                  [c for c in bad_cases if not bad_cmd(c)])
            ok_cmds = [
                ["ssh", "-V"], ["powershell", "-NoProfile"], ["pwsh", "-NoProfile"],
                ["cmd", "/c", "echo hi"], ["bash", "-c", "true"], "bash -c 'true'",
                "powershell -NoProfile -File C:\\path\\to\\Irodori-TTS-Server\\start.ps1",
            ]
            parsed_ok = True
            win_parsed = ""
            for oc in ok_cmds:
                try:
                    pr = tts.sanitize_provider({"id": "irodori-openai", "base_url": "http://127.0.0.1:8088",
                                                "model": "irodori-tts", "start_command": oc})
                    if not isinstance(pr.get("start_command"), list) or not pr["start_command"]:
                        parsed_ok = False
                    if isinstance(oc, str) and oc.startswith("powershell"):
                        win_parsed = pr["start_command"][-1]
                except ValueError:
                    parsed_ok = False
            check("lifecycle: whitelisted commands + string parse (Windows path kept)", parsed_ok and win_parsed == "C:\\path\\to\\Irodori-TTS-Server\\start.ps1", (parsed_ok, win_parsed))
            # defaults + ranges
            base_prov = tts.sanitize_provider({"id": "irodori-openai", "base_url": "http://127.0.0.1:8088", "model": "irodori-tts"})
            check("lifecycle: defaults start_timeout=300 / idle_stop=600 / commands empty",
                  base_prov["start_timeout_seconds"] == 300 and base_prov["idle_stop_seconds"] == 600
                  and base_prov["start_command"] == [] and base_prov["stop_command"] == [], base_prov)
            persist_probe = tts.sanitize_provider({"id": "irodori-openai", "base_url": "http://127.0.0.1:8088", "model": "irodori-tts", "updated_at": "2020-01-01T00:00:00Z"})
            check("lifecycle: sanitize preserves stored updated_at (cache digest stable across time)",
                  persist_probe.get("updated_at") == "2020-01-01T00:00:00Z", persist_probe.get("updated_at"))
            idle0 = tts.sanitize_provider({"id": "irodori-openai", "base_url": "http://127.0.0.1:8088", "model": "irodori-tts", "idle_stop_seconds": 0})
            check("lifecycle: idle_stop_seconds=0 allowed (no auto stop)", idle0["idle_stop_seconds"] == 0)

            def bad_field(key, val) -> bool:
                try:
                    tts.sanitize_provider({"id": "irodori-openai", "base_url": "http://127.0.0.1:8088", "model": "irodori-tts", key: val})
                    return False
                except ValueError:
                    return True

            check("lifecycle: timeout/idle range validation",
                  bad_field("start_timeout_seconds", 0) and bad_field("start_timeout_seconds", 601)
                  and bad_field("idle_stop_seconds", 30) and bad_field("idle_stop_seconds", 7201)
                  and bad_field("start_timeout_seconds", "abc"), "range validation")
            # _run_command は shell=False（argv のみ）
            captured = {}
            orig_run = tts.subprocess.run

            def fake_run(*args, **kwargs):
                captured.update({"args": args, "kwargs": kwargs})
                class R:
                    returncode = 0
                    stdout = "ok"
                    stderr = ""
                return R()

            tts.subprocess.run = fake_run
            try:
                rc, _o, _e = tts._run_command(["bash", "-c", "echo hi"], timeout=20)
            finally:
                tts.subprocess.run = orig_run
            check("lifecycle: _run_command uses argv list + shell=False",
                  rc == 0 and captured.get("kwargs", {}).get("shell") is False
                  and captured.get("args", (None,))[0] == ["bash", "-c", "echo hi"], captured.get("kwargs"))

            # (e) 未設定なら従来どおり（起動コマンド実行なし）
            closed_lf = free_port()
            j = client.post("/api/tts/test", json={"provider": {"id": "openai", "base_url": f"http://127.0.0.1:{closed_lf}", "model": "tts-1"}}).json()
            check("lifecycle: unset start_command keeps legacy unreachable + flags false",
                  j.get("ok") is False and j.get("state") == "unreachable"
                  and j.get("message") == "接続できません。URLとサーバーの起動状態を確認してください"
                  and j.get("started") is False and j.get("start_attempted") is False
                  and j.get("has_start_command") is False, j)

            # (a) 停止中の test/preview は同期起動せず即 not_running → /api/tts/start 非同期起動 → ready → test/preview 成功
            t0 = time.time()
            j_nr = client.post("/api/tts/test", json={"provider": lf_cfg}).json()
            j_pr = client.post("/api/tts/preview?format=json", json={
                "provider": lf_cfg, "tts": {"voice_mode": "id", "voice": "none", "style_caption": "ゆっくり"},
            }).json()
            elapsed_nr = time.time() - t0
            check("lifecycle: stopped test/preview return not_running immediately (no synchronous start)",
                  j_nr.get("ok") is False and j_nr.get("state") == "not_running"
                  and j_pr.get("ok") is False and j_pr.get("state") == "not_running"
                  and not (data_dir / "start_called").exists() and elapsed_nr < 1.0,
                  (j_nr, j_pr, elapsed_nr, (data_dir / "start_called").exists()))
            t0 = time.time()
            r = client.post("/api/tts/start", json={"provider": lf_cfg})
            j = r.json()
            start_latency = time.time() - t0
            check("lifecycle: POST /tts/start returns starting immediately (not waiting for server)",
                  r.status_code == 200 and j.get("ok") is True and j.get("state") == "starting"
                  and j.get("starting") is True and j.get("running") is False and j.get("started") is False
                  and start_latency < 1.0, (j, start_latency))
            # 二重 start は既存起動に相乗りし、起動コマンドは1回だけ
            r2 = client.post("/api/tts/start", json={"provider": lf_cfg}).json()
            check("lifecycle: second /tts/start during starting joins existing start (single-flight)",
                  r2.get("ok") is True and r2.get("state") == "starting" and r2.get("already_starting") is True, r2)
            pub_running = wait_provider("irodori-openai", lambda p: p.get("running") is True and p.get("starting") is False)
            check("lifecycle: provider poll transitions to running after background start",
                  pub_running is not None and pub_running.get("running") is True
                  and pub_running.get("starting") is False
                  and pub_running.get("lifecycle", {}).get("running") is True
                  and pub_running.get("lifecycle", {}).get("started_by_us") is True
                  and pub_running.get("lifecycle", {}).get("starting") is False
                  and pub_running.get("lifecycle", {}).get("start_error") == "",
                  pub_running and pub_running.get("lifecycle"))
            wait_flag = False
            for _ in range(30):
                if (data_dir / "start_called").is_file():
                    wait_flag = True
                    break
                time.sleep(0.05)
            calls = (data_dir / "start_called").read_text().splitlines() if (data_dir / "start_called").is_file() else []
            check("lifecycle: start_command ran once (single-flight, flag + health)",
                  wait_flag and len(calls) == 1 and (data_dir / "started").is_file(), (wait_flag, calls))
            jt = client.post("/api/tts/test", json={"provider": lf_cfg}).json()
            check("lifecycle: /tts/test succeeds when already running without starting",
                  jt.get("ok") is True and jt.get("state") == "ok"
                  and jt.get("started") is False and jt.get("start_attempted") is False
                  and float(jt.get("waited_seconds", 0)) == 0.0 and jt.get("running") is True,
                  jt)
            jp = client.post("/api/tts/preview?format=json", json={
                "provider": lf_cfg, "tts": {"voice_mode": "id", "voice": "none", "style_caption": "ゆっくり"},
            }).json()
            check("lifecycle: synthesis succeeds after async start (WAV RIFF; no sync wait)",
                  jp.get("ok") is True and base64.b64decode(jp.get("audio_base64", "")).startswith(b"RIFF"), list(jp.keys()))
            r3 = client.post("/api/tts/start", json={"provider": lf_cfg}).json()
            calls3 = (data_dir / "start_called").read_text().splitlines() if (data_dir / "start_called").is_file() else []
            check("lifecycle: /tts/start when health OK returns running immediately (no extra start)",
                  r3.get("ok") is True and r3.get("state") == "running" and r3.get("running") is True
                  and r3.get("started") is False and r3.get("starting") is False and len(calls3) == 1, (r3, calls3))
            # GET/POST providers expose lifecycle + running + starting/start_error
            saved_lc = tts.save_providers({"provider": lf_cfg})
            pub_lc = [p for p in saved_lc["providers"] if p["id"] == "irodori-openai"][0]
            check("lifecycle: public provider exposes lifecycle + commands + running/starting/start_error",
                  pub_lc.get("lifecycle", {}).get("has_start_command") is True
                  and pub_lc.get("lifecycle", {}).get("has_stop_command") is True
                  and pub_lc.get("lifecycle", {}).get("idle_stop_seconds") == 60
                  and pub_lc.get("lifecycle", {}).get("started_by_us") is True
                  and pub_lc.get("lifecycle", {}).get("running") is True
                  and pub_lc.get("lifecycle", {}).get("starting") is False
                  and pub_lc.get("lifecycle", {}).get("start_error") == ""
                  and pub_lc.get("running") is True and pub_lc.get("starting") is False and pub_lc.get("start_error") == ""
                  and pub_lc.get("start_command") == start_cmd and pub_lc.get("stop_command") == stop_cmd
                  and pub_lc.get("start_timeout_seconds") == 5, pub_lc.get("lifecycle"))
            # /tts/start で起動コマンド未設定は即 unreachable（起動コマンド未設定）
            closed_lf2 = free_port()
            bad_no_cmd = {
                "id": "openai", "kind": "openai", "base_url": f"http://127.0.0.1:{closed_lf2}", "model": "tts-1",
            }
            jnc = client.post("/api/tts/start", json={"provider": bad_no_cmd}).json()
            check("lifecycle: /tts/start without start_command returns unreachable with unset note",
                  jnc.get("ok") is False and jnc.get("state") == "unreachable"
                  and "起動コマンド未設定" in jnc.get("message", "") and jnc.get("starting") is False, jnc)
            # 非同期起動失敗: starting → start_error（起動待ち1秒 + 終了コード、コマンド内容は漏らさない）
            bad_lf = {
                "id": "openai", "kind": "openai", "base_url": f"http://127.0.0.1:{closed_lf2}", "model": "tts-1",
                "start_command": ["bash", "-c", "echo SECRET_TOKEN; exit 7"], "start_timeout_seconds": 1,
                "idle_stop_seconds": 0,
            }
            tts.save_providers({"provider": bad_lf})
            tbs0 = time.time()
            jbs = client.post("/api/tts/start", json={"provider": bad_lf}).json()
            tbs = time.time() - tbs0
            pub_starting = wait_provider("openai", lambda p: p.get("starting") is True)
            pub_failed = wait_provider("openai", lambda p: p.get("starting") is False and bool(p.get("start_error")), timeout_s=5.0)
            serr = (pub_failed or {}).get("start_error") or (pub_failed or {}).get("lifecycle", {}).get("start_error") or ""
            check("lifecycle: async start failure returns starting fast, exposes start_error after timeout",
                  jbs.get("ok") is True and jbs.get("state") == "starting" and tbs < 1.0
                  and (pub_starting is None or pub_starting.get("starting") is True)
                  and pub_failed is not None and pub_failed.get("running") is False
                  and pub_failed.get("starting") is False
                  and "起動コマンドを実行しましたが起動しませんでした" in serr
                  and "起動待ち 1 秒" in serr and "終了コード 7" in serr
                  and "SECRET_TOKEN" not in serr,
                  (jbs, tbs, serr))
            # start_command / stop_command の内容がエラー応答・出力ログに漏れない
            leak_start_secret = "SECRET_START_CMD_VALUE_987"
            leak_stop_secret = "SECRET_STOP_CMD_VALUE_654"
            leak_cfg = {
                "id": "openai", "kind": "openai", "base_url": f"http://127.0.0.1:{closed_lf2}", "model": "tts-1",
                "start_command": ["bash", "-c", f"echo {leak_start_secret}; exit 7"],
                "stop_command": ["bash", "-c", f"echo {leak_stop_secret}"],
                "start_timeout_seconds": 1, "idle_stop_seconds": 0,
            }
            tts.save_providers({"provider": leak_cfg})
            captured = io.StringIO()
            with contextlib.redirect_stdout(captured), contextlib.redirect_stderr(captured):
                j_leak_start = client.post("/api/tts/start", json={"provider": leak_cfg}).json()
                pub_leak_failed = wait_provider("openai", lambda p: p.get("starting") is False and bool(p.get("start_error")), timeout_s=5.0)
                j_leak_test = client.post("/api/tts/test", json={"provider": leak_cfg}).json()
            leak_serr = (pub_leak_failed or {}).get("start_error") or (pub_leak_failed or {}).get("lifecycle", {}).get("start_error") or ""
            leak_blob = json.dumps([j_leak_start, j_leak_test, leak_serr], ensure_ascii=False) + captured.getvalue()
            check("lifecycle: start/stop command contents never appear in error responses or logs",
                  bool(leak_serr)
                  and leak_start_secret not in leak_blob and leak_stop_secret not in leak_blob
                  and "super-secret-token-value-xyz" not in leak_blob,
                  {"start_error": leak_serr, "captured": captured.getvalue()[:300]})
            # 元の openai 設定へ戻す
            tts.save_providers({"provider": {"id": "openai", "base_url": base + "/v1", "model": "tts-1", "enabled": True,
                                             "start_command": [], "stop_command": [], "start_timeout_seconds": 300,
                                             "idle_stop_seconds": 600}})

            # (c) idle_stop_seconds 経過 + 短い tick の monitor で stop_command 実行 → 状態リセット
            fake_now = {"t": time.time() + 61.0}
            tts._clock = lambda: fake_now["t"]
            tts._sleep = lambda sec: time.sleep(min(max(float(sec), 0.01), 0.05))
            ev = tts.start_lifecycle_monitor(0.05)
            deadline = time.time() + 4.0
            while time.time() < deadline:
                if (data_dir / "stop_called").is_file():
                    break
                time.sleep(0.05)
            tts.stop_lifecycle_monitor()
            st_after = tts._state_snapshot("irodori-openai")
            # port closed check (wait a moment for SIGTERM)
            port_closed = False
            for _ in range(20):
                try:
                    sk = socket.create_connection(("127.0.0.1", lf_port), timeout=0.2)
                    sk.close()
                    time.sleep(0.05)
                except OSError:
                    port_closed = True
                    break
            saved_after = tts.list_providers()
            pub_after = [p for p in saved_after["providers"] if p["id"] == "irodori-openai"][0]
            check("lifecycle: idle stop executes stop_command via short monitor tick and resets state",
                  (data_dir / "stop_called").is_file() and port_closed
                  and st_after.get("started_by_us") is False and st_after.get("last_used") is None
                  and st_after.get("running") is False,
                  (st_after, (data_dir / "stop_called").is_file(), port_closed))
            check("lifecycle: provider list reflects stopped/running false after auto stop",
                  pub_after.get("lifecycle", {}).get("running") is False
                  and pub_after.get("lifecycle", {}).get("started_by_us") is False, pub_after.get("lifecycle"))
        finally:
            tts.stop_lifecycle_monitor()
            tts._POLL_INTERVAL = old_poll
            tts._clock = old_clock
            tts._sleep = old_sleep
            # 後続のレンダーテスト用に irodori を元のダミーサーバー設定へ戻す
            try:
                tts.save_providers({"provider": {
                    "id": "irodori-openai", "base_url": base, "model": "irodori-tts",
                    "enabled": True, "start_command": [], "stop_command": [],
                    "start_timeout_seconds": 300, "idle_stop_seconds": 600,
                }})
                tts.reset_lifecycle_state()
            except Exception:
                pass
            # ダミーサーバーの後始末（残っていれば停止）
            try:
                if (data_dir / "started").is_file():
                    pid = int((data_dir / "started").read_text().strip())
                    try:
                        os.kill(pid, signal.SIGTERM)
                    except Exception:
                        pass
            except Exception:
                pass
    except Exception as exc:  # noqa: BLE001
        import traceback
        tb = traceback.format_exc()
        print(tb, file=sys.stderr)
        check("lifecycle probe crashed", False, tb[-800:])

    # ---------------- make_longform: adapters / cache key / mix-only invalidation ----------------
    try:
        import argparse
        tests_dir = data_dir / "render-work"
        tests_dir.mkdir(parents=True, exist_ok=True)
        proj = tests_dir / "proj"
        proj.mkdir(exist_ok=True)
        outdir = tests_dir / "out"
        outdir.mkdir(exist_ok=True)
        lines = [{"id": "L0001", "at": 0.0, "text": "一行目です"}, {"id": "L0002", "at": 3.0, "text": "二行目です"}]
        script_file = tests_dir / "render-script.json"
        tts_meta = {"providerId": "irodori-openai", "model": "irodori-tts", "voice_mode": "id", "voice": "calm-low-f", "speed": 1.0, "style_caption": "落ち着いて"}
        script_file.write_text(json.dumps({"meta": {"tts": tts_meta, "audio": {}, "project_dir": str(proj)}, "lines": lines, "revision": 1}, ensure_ascii=False), encoding="utf-8")
        src = tests_dir / "dummy.mp4"
        src.write_bytes(b"fake")

        # stub ffmpeg-dependent steps (mix / probes / ass write) so main() runs without media
        orig = {
            "mix": make_longform.mix,
            "probe_size": make_longform.probe_size,
            "probe_duration": make_longform.probe_duration,
            "write_ass": make_longform.subtitle_style.write_ass,
        }
        def _fake_mix(source_, voice_, out_, *a, **k):
            Path(out_).write_bytes(b"fake-render")
        make_longform.mix = _fake_mix
        make_longform.probe_size = lambda p: (1920, 1080)
        make_longform.probe_duration = lambda p: 20.0
        make_longform.subtitle_style.write_ass = lambda *a, **k: None

        def run_main(extra_args):
            old = sys.argv
            sys.argv = ["make_longform.py", str(src), str(script_file), "--out", str(outdir / "render.mp4"), "--outdir", str(outdir), *extra_args]
            try:
                make_longform.main()
            finally:
                sys.argv = old

        reset_req()
        run_main([])
        voice_wav = outdir / "voice.wav"
        voice_meta = outdir / "voice.meta.json"
        cache_files = list((outdir / "lines").glob("*.wav"))
        synth_calls_1 = [x for x in state.requests if x["path"].endswith("/v1/audio/speech")]
        check("render: irodori dispatches /v1/audio/speech per line", len(synth_calls_1) == 2 and voice_wav.is_file() and len(cache_files) == 2, (len(synth_calls_1), len(cache_files)))
        check("render: voice.meta.json written with signature", voice_meta.is_file() and bool(json.loads(voice_meta.read_text()).get("signature")))
        with wave.open(str(voice_wav), "rb") as w:
            vparams = (w.getnchannels(), w.getsampwidth(), w.getframerate())
        check("render: voice.wav is 24k mono PCM16", vparams == (1, 2, 24000), vparams)
        keys_a = sorted(p.name.split("-", 1)[1] for p in cache_files)

        # same settings + mix-only -> reuse voice, no synthesis
        reset_req()
        run_main(["--mix-only"])
        check("render: mix-only same voice reuses voice.wav (no synth)", len(state.requests) == 0 and len(list((outdir / "lines").glob("*.wav"))) == 2, len(state.requests))

        # change voice setting -> new line cache keys + mix-only must NOT reuse old voice
        tts_meta2 = {**tts_meta, "style_caption": "早口め"}
        script_file.write_text(json.dumps({"meta": {"tts": tts_meta2, "audio": {}, "project_dir": str(proj)}, "lines": lines, "revision": 2}, ensure_ascii=False), encoding="utf-8")
        reset_req()
        run_main(["--mix-only"])
        synth_calls_2 = [x for x in state.requests if x["path"].endswith("/v1/audio/speech")]
        cache_files_2 = list((outdir / "lines").glob("*.wav"))
        check("render: voice change invalidates cache key and mix-only regenerates",
              len(synth_calls_2) == 2 and len(cache_files_2) == 2
              and synth_calls_2[0]["body"].get("irodori", {}).get("style_caption") == "早口め", (len(synth_calls_2), len(cache_files_2)))
        new_keys = sorted(p.name.split("-", 1)[1] for p in cache_files_2)
        check("render: cache keys include voice settings and old line wavs are removed (one wav per index)",
              len(set(new_keys)) == 2 and set(keys_a).isdisjoint(set(new_keys))
              and sorted(p.name[:3] for p in cache_files_2) == ["001", "002"], new_keys)

        # mix-only again -> reuse
        reset_req()
        run_main(["--mix-only"])
        check("render: mix-only after regeneration reuses (0 synth)", len(state.requests) == 0, len(state.requests))

        # disabled provider: explicit failure, no fallback to another voice
        tts.save_providers({"provider": {**irodori_cfg, "enabled": False, "model": "irodori-tts"}})
        exit_msg = ""
        try:
            run_main([])
        except SystemExit as exc:
            exit_msg = str(exc)
        check("render: disabled provider aborts with explicit error (no fallback)", "音声設定エラー" in exit_msg and "無効" in exit_msg, exit_msg)
        tts.save_providers({"provider": {**irodori_cfg, "enabled": True, "model": "irodori-tts"}})

        # legacy script (no meta.tts) uses Qwen legacy endpoint and legacy cache key formula
        import hashlib
        legacy_script = tests_dir / "legacy-script.json"
        legacy_lines = [{"id": "L0001", "at": 0.0, "text": "旧台本です"}]
        legacy_script.write_text(json.dumps({"meta": {"voice": "Ono_Anna", "instruct": "やわらかく", "audio": {}}, "lines": legacy_lines, "revision": 1}, ensure_ascii=False), encoding="utf-8")
        legacy_out = tests_dir / "legacy-out"
        legacy_out.mkdir(exist_ok=True)
        reset_req()
        old = sys.argv
        sys.argv = ["make_longform.py", str(src), str(legacy_script), "--out", str(legacy_out / "render.mp4"), "--outdir", str(legacy_out)]
        try:
            make_longform.main()
        finally:
            sys.argv = old
        qwen_calls = [x for x in state.requests if x["path"].endswith("/v1/tts")]
        want_legacy_key = hashlib.sha1("Ono_Anna|やわらかく|旧台本です".encode("utf-8")).hexdigest()[:16]
        check("render: legacy meta.voice/instruct keeps Qwen request + cache key",
              len(qwen_calls) == 1 and qwen_calls[0]["body"].get("speaker") == "Ono_Anna"
              and qwen_calls[0]["body"].get("instruct") == "やわらかく"
              and (legacy_out / "lines" / f"001-{want_legacy_key}.wav").is_file(),
              (qwen_calls[0]["body"] if qwen_calls else None, [p.name for p in (legacy_out / "lines").glob("*")]))
        # second legacy run uses cache (no synth) and mix-only reuses
        reset_req()
        old = sys.argv
        sys.argv = ["make_longform.py", str(src), str(legacy_script), "--out", str(legacy_out / "render.mp4"), "--outdir", str(legacy_out), "--mix-only"]
        try:
            make_longform.main()
        finally:
            sys.argv = old
        check("render: legacy mix-only reuses existing voice", len(state.requests) == 0, len(state.requests))

        make_longform.mix = orig["mix"]
        make_longform.probe_size = orig["probe_size"]
        make_longform.probe_duration = orig["probe_duration"]
        make_longform.subtitle_style.write_ass = orig["write_ass"]
    except Exception as exc:  # noqa: BLE001
        import traceback
        tb = traceback.format_exc()
        print(tb, file=sys.stderr)
        check("render probe crashed", False, tb[-800:])

    # ---------------- 内蔵 irodori-cpu（モックバイナリ・実モデル/ネットワーク不使用） ----------------
    cpu_process = None
    cpu_old_env = {k: os.environ.get(k) for k in (
        "CUTLINE_IRODORI_CPU_BIN", "CUTLINE_IRODORI_CPU_BIN_LOG",
        "CUTLINE_IRODORI_CPU_CACHE_DIR", "CUTLINE_IRODORI_CPU_MODEL",
    )}
    try:
        import tts_cpu

        cpu_dir = data_dir / "tts" / "irodori-cpu"
        (cpu_dir / "voices").mkdir(parents=True, exist_ok=True)
        (cpu_dir / "voices" / "qwen-ref.wav").write_bytes(make_wav(16000, 1, 0.2))
        cache_dir = data_dir / "cpu-cache"
        cpu_log = data_dir / "cpu-mock.log"
        mock_bin = data_dir / "mock-irodori-cpu"
        mock_src = """#!__PY__
import io, json, os, sys, wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
LOG = os.environ.get("CUTLINE_IRODORI_CPU_BIN_LOG", "")
def emit(obj):
    if LOG:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(json.dumps(obj, ensure_ascii=False) + "\\n")
def wav_bytes():
    bio = io.BytesIO()
    with wave.open(bio, "wb") as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(16000)
        w.writeframes(b"\\x10\\x00\\x10\\x00" * 1600)
    return bio.getvalue()
args = sys.argv[1:]
if not args:
    emit({"cmd": "none"}); sys.exit(2)
if args[0] == "pull":
    emit({"cmd": "pull", "args": args[1:]})
    cache = os.environ.get("CUTLINE_IRODORI_CPU_CACHE_DIR")
    if cache:
        d = os.path.join(cache, "sakasegawa--Irodori-TTS-v5-Small-MF-GGUF", "mock")
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "Irodori-TTS-1.3B-MF-v5-Q8_0.gguf"), "wb") as f:
            f.write(b"FAKEMODEL")
    sys.exit(0)
if args[0] == "voice":
    emit({"cmd": "voice", "args": args[1:]})
    with open(args[-1], "wb") as f:
        f.write(b"FAKEVOICE")
    sys.exit(0)
if args[0] == "serve":
    port = 0; host = ""; voices = []; i = 1
    while i < len(args):
        if args[i] == "--port" and i + 1 < len(args):
            port = int(args[i + 1]); i += 2
        elif args[i] == "--host" and i + 1 < len(args):
            host = args[i + 1]; i += 2
        elif args[i] == "--add-voice" and i + 1 < len(args):
            voices.append(args[i + 1]); i += 2
        else:
            i += 1
    emit({"cmd": "serve", "host": host, "port": port, "voices": voices, "argv_len": len(args)})
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *a):
            pass
        def _json(self, code, obj):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
        def do_GET(self):
            p = self.path.split("?", 1)[0]
            if p == "/health":
                self._json(200, {"status": "ok"})
            elif p == "/v1/models":
                self._json(200, {"object": "list", "data": [{"id": "irodori-tts-v5-mf"}]})
            else:
                self._json(404, {"error": "not found"})
        def do_POST(self):
            n = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(n) if n else b""
            try:
                body = json.loads(raw.decode("utf-8"))
            except Exception:
                body = None
            emit({"cmd": "request", "path": self.path, "body": body})
            if self.path.split("?", 1)[0] == "/v1/audio/speech":
                body = wav_bytes()
                self.send_response(200); self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            else:
                self._json(404, {"error": "not found"})
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
else:
    emit({"cmd": "unknown", "args": args}); sys.exit(2)
""".replace("__PY__", sys.executable)
        mock_bin.write_text(mock_src, encoding="utf-8")
        mock_bin.chmod(0o755)
        os.environ["CUTLINE_IRODORI_CPU_BIN"] = str(mock_bin)
        os.environ["CUTLINE_IRODORI_CPU_BIN_LOG"] = str(cpu_log)
        os.environ["CUTLINE_IRODORI_CPU_CACHE_DIR"] = str(cache_dir)
        os.environ.pop("CUTLINE_IRODORI_CPU_MODEL", None)

        def cpu_events():
            if not cpu_log.is_file():
                return []
            out = []
            for line in cpu_log.read_text(encoding="utf-8").splitlines():
                try:
                    out.append(json.loads(line))
                except Exception:
                    pass
            return out

        def wait_cpu(pred, timeout=6.0):
            deadline = time.time() + timeout
            while time.time() < deadline:
                r = client.get("/api/tts/providers")
                if r.status_code == 200:
                    for p in r.json().get("providers", []):
                        if p.get("id") == "irodori-cpu":
                            if pred(p):
                                return p
                            break
                time.sleep(0.05)
            return None

        # 管理外 URL を渡されても内部管理（空）に固定され、テンプレートとして保存できる
        r_cpu_save = client.post("/api/tts/providers", json={"provider": {
            "id": "irodori-cpu", "enabled": True, "start_timeout_seconds": 5,
            "idle_stop_seconds": 60, "base_url": "http://evil.example:9999",
        }})
        j_cpu_save = r_cpu_save.json() if r_cpu_save.status_code == 200 else {}
        cpu_pub = [p for p in j_cpu_save.get("providers", []) if p.get("id") == "irodori-cpu"]
        check("cpu: save provider as configured template (base_url forced internal)",
              r_cpu_save.status_code == 200 and len(cpu_pub) == 1
              and cpu_pub[0].get("configured") is True and cpu_pub[0].get("enabled") is True
              and cpu_pub[0].get("name") == "Irodori CPU（内蔵）"
              and cpu_pub[0].get("kind") == "irodori-openai"
              and cpu_pub[0].get("base_url") == ""
              and cpu_pub[0].get("model") == "irodori-tts-v5-mf"
              and "evil.example" not in tts.store_path().read_text(encoding="utf-8")
              and cpu_pub[0].get("lifecycle", {}).get("has_start_command") is True
              and cpu_pub[0].get("start_command") == [] and cpu_pub[0].get("stop_command") == [],
              cpu_pub[0] if cpu_pub else j_cpu_save)
        check("cpu: kind alias irodori-cpu normalizes to irodori-openai",
              tts.sanitize_provider({"id": "irodori-cpu", "kind": "irodori-cpu"}).get("kind") == "irodori-openai")
        r_list = client.get("/api/tts/providers")
        j_list = r_list.json()
        cpu_entry = [p for p in j_list.get("providers", []) if p.get("id") == "irodori-cpu"]
        check("cpu: GET /api/tts/providers exposes CPU provider (never secret)",
              r_list.status_code == 200 and len(cpu_entry) == 1
              and cpu_entry[0].get("configured") is True
              and "api_key" not in cpu_entry[0] and "super-secret" not in r_list.text,
              r_list.status_code)

        # voices 一覧はローカル voices/*.wav から（serve 起動なし）
        r_cv = client.get("/api/tts/voices", params={"providerId": "irodori-cpu"})
        j_cv = r_cv.json()
        check("cpu: voices lists registered wav names + none without spawning",
              r_cv.status_code == 200 and j_cv.get("supported") is True
              and [v.get("id") for v in j_cv.get("voices", [])] == ["none", "qwen-ref"]
              and j_cv.get("providerId") == "irodori-cpu"
              and not any(e.get("cmd") == "serve" for e in cpu_events()), j_cv)

        # 停止中: test/preview は not_running、start で非同期起動（pull/voice/serve が走る）
        j_cpu_test0 = client.post("/api/tts/test", json={"provider": {"id": "irodori-cpu"}}).json()
        j_cpu_prev0 = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-cpu"}, "tts": {"voice_mode": "id", "voice": "qwen-ref"},
        }).json()
        check("cpu: stopped test/preview return not_running (async start flow)",
              j_cpu_test0.get("ok") is False and j_cpu_test0.get("state") == "not_running"
              and j_cpu_test0.get("has_start_command") is True
              and j_cpu_prev0.get("ok") is False and j_cpu_prev0.get("state") == "not_running",
              (j_cpu_test0, j_cpu_prev0))
        r_cs = client.post("/api/tts/start", json={"provider": {"id": "irodori-cpu"}})
        j_cs = r_cs.json()
        check("cpu: POST /api/tts/start begins async start",
              r_cs.status_code == 200 and j_cs.get("ok") is True
              and (j_cs.get("state") in ("starting", "running")), j_cs)
        cpu_running = wait_cpu(lambda p: p.get("running") is True and p.get("starting") is False)
        events1 = cpu_events()
        cmd_names = [e.get("cmd") for e in events1]
        pull_ev = [e for e in events1 if e.get("cmd") == "pull"]
        voice_ev = [e for e in events1 if e.get("cmd") == "voice"]
        serve_ev = [e for e in events1 if e.get("cmd") == "serve"]
        check("cpu: async start pulls model once, generates voice, serves on loopback + add-voice",
              cpu_running is not None
              and cpu_running.get("running") is True
              and cpu_running.get("base_url", "").startswith("http://127.0.0.1:")
              and cpu_running.get("lifecycle", {}).get("started_by_us") is True
              and len(pull_ev) == 1 and pull_ev[0].get("args") == ["irodori-tts-v5-mf"]
              and len(voice_ev) == 1 and "qwen-ref.wav" in " ".join(voice_ev[0].get("args", []))
              and len(serve_ev) == 1
              and serve_ev[0].get("host") == "127.0.0.1"
              and serve_ev[0].get("voices", [""])[0].startswith("qwen-ref=")
              and (cpu_dir / "voices" / "qwen-ref.voice.gguf").is_file()
              and (cpu_dir / "serve.log").is_file(),
              (cpu_running, cmd_names, serve_ev))
        r_retest = client.post("/api/tts/test", json={"provider": {"id": "irodori-cpu"}}).json()
        check("cpu: test when running returns 接続OK・合成未確認 without spawning another serve",
              r_retest.get("ok") is True and r_retest.get("message") == "接続OK・合成未確認"
              and len([e for e in cpu_events() if e.get("cmd") == "serve"]) == 1, r_retest)

        # preview 成功（登録名 voice、model irodori-tts-v5-mf、WAV 正規化）
        r_cp = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-cpu"}, "tts": {"voice_mode": "id", "voice": "qwen-ref", "speed": 1.0},
        })
        j_cp = r_cp.json()
        cp_req = [e for e in cpu_events() if e.get("cmd") == "request" and "audio/speech" in e.get("path", "")]
        check("cpu: preview uses /v1/audio/speech with model/input/voice/response_format=wav",
              r_cp.status_code == 200 and j_cp.get("ok") is True
              and base64.b64decode(j_cp.get("audio_base64", "")).startswith(b"RIFF")
              and len(cp_req) == 1
              and cp_req[0]["body"].get("model") == "irodori-tts-v5-mf"
              and cp_req[0]["body"].get("voice") == "qwen-ref"
              and cp_req[0]["body"].get("response_format") == "wav"
              and cp_req[0]["body"].get("input") == tts.PREVIEW_TEXT,
              (j_cp if not j_cp.get("ok") else "ok", cp_req[-1:] if cp_req else None))
        j_attr = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-cpu"}, "tts": {"voice_mode": "caption", "voice_caption": "x"},
        }).json()
        check("cpu: unsupported voice_mode=caption is rejected explicitly",
              j_attr.get("ok") is False and j_attr.get("state") == "invalid_config"
              and "irodori-cpu" in j_attr.get("message", ""), j_attr)

        # 保存済み台本の synthesize 経路（resolve_for_script → ensure_ready 自動起動 → 合成）
        # 一旦アイドル停止させ、次回 synth が自動で再起動することを確認する。
        tick_res = tts.lifecycle_tick(now=time.time() + 3600)
        wait_cpu(lambda p: p.get("running") is False)
        check("cpu: idle_stop_seconds stops internally managed serve (lifecycle_tick)",
              tts_cpu.status().get("running") is False
              and "irodori-cpu" in (tick_res.get("stopped") or []),
              (tick_res, tts_cpu.status()))
        resolved = tts.resolve_for_script({"tts": {
            "providerId": "irodori-cpu", "model": "", "voice_mode": "id", "voice": "qwen-ref", "speed": 1.0,
        }})
        cpu_tts_cfg = tts.sanitize_tts_meta({"providerId": "irodori-cpu", "model": "irodori-tts-v5-mf", "voice_mode": "id", "voice": "qwen-ref"})
        wav_cpu = tts.synthesize(resolved["provider"], cpu_tts_cfg, "自動起動の合成テスト")
        synth_req = [e for e in cpu_events() if e.get("cmd") == "request" and "audio/speech" in e.get("path", "")]
        check("cpu: synthesize auto-starts managed serve and posts CPU body",
              wav_cpu[:4] == b"RIFF"
              and len([e for e in cpu_events() if e.get("cmd") == "serve"]) == 2
              and len(synth_req) == 2
              and synth_req[-1]["body"].get("input") == "自動起動の合成テスト"
              and synth_req[-1]["body"].get("voice") == "qwen-ref"
              and "speed" not in synth_req[-1]["body"],
              (len([e for e in cpu_events() if e.get("cmd") == "serve"]), synth_req[-1:] if synth_req else None))
        # 停止後: 未導入（明示 env 不正）はネットワークに出ず明確なエラー
        tts_cpu.stop_server()
        os.environ["CUTLINE_IRODORI_CPU_BIN"] = str(data_dir / "no-such-irodori-cpu")
        j_missing_test = client.post("/api/tts/test", json={"provider": {"id": "irodori-cpu"}}).json()
        r_missing_prev = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-cpu"}, "tts": {"voice_mode": "id", "voice": "qwen-ref"},
        }).json()
        j_missing_start = client.post("/api/tts/start", json={"provider": {"id": "irodori-cpu"}}).json()
        check("cpu: missing binary returns explicit not_installed error without download/network",
              j_missing_test.get("ok") is False and j_missing_test.get("state") == "not_installed"
              and "irodori-cpu" in j_missing_test.get("message", "")
              and r_missing_prev.get("ok") is False and r_missing_prev.get("state") == "not_installed"
              and j_missing_start.get("ok") is False and j_missing_start.get("state") == "not_installed"
              and "見つかりません" in j_missing_test.get("message", ""),
              (j_missing_test, r_missing_prev, j_missing_start))
        # 既存 provider（irodori-openai）は影響なし: 既定テンプレート・順序に含まれる
        check("cpu: existing irodori-openai still default template and converter unchanged",
              tts.TEMPLATES["irodori-openai"]["base_url"] == "http://127.0.0.1:8088"
              and tts.TEMPLATES["irodori-openai"]["model"] == "irodori-tts"
              and "irodori-cpu" in [p["id"] for p in tts.list_providers()["providers"]])
    except Exception as exc:  # noqa: BLE001
        import traceback
        tb = traceback.format_exc()
        print(tb, file=sys.stderr)
        check("cpu probe crashed", False, tb[-800:])
    finally:
        try:
            import tts_cpu as _tc
            _tc.stop_server()
        except Exception:
            pass
        for k, v in cpu_old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    srv.shutdown()
    ok = all(bool(x[1]) for x in results)
    print(json.dumps({"ok": ok, "passed": sum(1 for x in results if x[1]), "total": len(results), "results": results}, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
