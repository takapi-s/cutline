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
            {"id": "calm-low-f", "name": "落ち着いた低めの女性"},
            {"id": "bright-m", "name": "明るい男性"},
        ]


def start_dummy(state: DummyState):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):  # noqa: D401
            pass

        def _send(self, code: int, body: bytes, ctype: str = "application/json"):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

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
            if "unauth" in path:
                self._send(401, json.dumps({"error": "unauthorized"}).encode())
                return
            if "err500" in path:
                self._send(503, json.dumps({"error": "unavailable"}).encode())
                return
            if method == "GET":
                if path.endswith("/v1/voices") or path.endswith("/voices"):
                    self._send(200, json.dumps({"voices": state.voice_list}).encode())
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
        listed = tts.list_providers()
        check("store: fixed provider list order + templates",
              [p["id"] for p in listed["providers"]] == ["irodori-openai", "qwen3tts", "openai", "voicevox"], [p["id"] for p in listed["providers"]])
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

        # ---------------- app endpoints ----------------
        import app as editor_app
        from fastapi.testclient import TestClient

        client = TestClient(editor_app.app)
        r = client.get("/api/tts/providers")
        j = r.json()
        check("api: GET /api/tts/providers", r.status_code == 200 and len(j["providers"]) == 4 and "super-secret" not in r.text, r.status_code)

        # connection test (unsaved input, no synthesis)
        reset_req()
        r = client.post("/api/tts/test", json={"provider": {"id": "irodori-openai", "base_url": base, "model": "irodori-tts"}})
        j = r.json()
        check("api: test unsaved provider -> ok / 接続OK・合成未確認",
              r.status_code == 200 and j.get("ok") is True and j.get("message") == "接続OK・合成未確認", j)
        check("api: test does not synthesize (GET only)", len(state.requests) == 1 and state.requests[0]["method"] == "GET", state.requests)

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

        # voices
        r = client.get("/api/tts/voices", params={"providerId": "irodori-openai"})
        j = r.json()
        check("api: voices for irodori", r.status_code == 200 and j.get("supported") is True and [v["id"] for v in j.get("voices", [])] == ["calm-low-f", "bright-m"], j)
        r = client.get("/api/tts/voices", params={"providerId": "qwen3tts"})
        j = r.json()
        check("api: voices unsupported for qwen3tts", j.get("supported") is False and j.get("voices") == [], j)
        # unsaved voice lookup via query overrides
        r = client.get("/api/tts/voices", params={"providerId": "irodori-openai", "base_url": base})
        check("api: voices with unsaved base_url", r.json().get("supported") is True and len(r.json().get("voices", [])) == 2, r.json())

        # preview: qwen3tts (saved config)
        qwen_cfg = {"id": "qwen3tts", "base_url": base + "/v1/tts"}
        client.post("/api/tts/providers", json={"provider": qwen_cfg})
        reset_req()
        r = client.post("/api/tts/preview", json={"provider": qwen_cfg, "tts": {"voice": "Ono_Anna", "instruct": "落ち着いて"}})
        check("api: preview qwen returns wav binary", r.status_code == 200 and r.headers.get("content-type", "").startswith("audio/wav") and r.content[:4] == b"RIFF", r.status_code)
        req_tts = [x for x in state.requests if x["path"].endswith("/v1/tts")]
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
        # ref mode body
        reset_req()
        r = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-openai", "base_url": base},
            "tts": {"voice_mode": "ref", "voice": "calm-low-f", "ref_wav": "/srv/voices/ref.wav"},
        })
        speech = [x for x in state.requests if x["path"].endswith("/v1/audio/speech")]
        check("api: irodori ref mode sends voice id first + ref_wav",
              r.json().get("ok") is True and speech and speech[0]["body"].get("voice") == "calm-low-f"
              and speech[0]["body"].get("irodori", {}).get("ref_wav") == "/srv/voices/ref.wav", r.json())
        # ref_wav traversal rejected
        r = client.post("/api/tts/preview?format=json", json={
            "provider": {"id": "irodori-openai", "base_url": base},
            "tts": {"voice_mode": "ref", "ref_wav": "/srv/../etc/passwd"},
        })
        check("api: ref_wav traversal rejected", r.json().get("ok") is False and r.json().get("state") == "invalid_config" and ".." in r.json().get("message", ""), r.json())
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
            tts.resolve_for_script({**legacy_meta, "tts": {"providerId": "openai", "voice_mode": "id", "voice": "alloy"}})
            missing_err = ""
        except tts.TtsConfigError as exc:
            missing_err = str(exc)
        check("resolve: unconfigured provider raises explicit error (no silent switch)", "未設定" in missing_err, missing_err)
        # re-enable irodori for render tests
        tts.save_providers({"provider": {**irodori_cfg, "enabled": True, "model": "irodori-tts"}})
    finally:
        pass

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
              len(synth_calls_2) == 2 and len(cache_files_2) == 4
              and synth_calls_2[0]["body"].get("irodori", {}).get("style_caption") == "早口め", (len(synth_calls_2), len(cache_files_2)))
        new_keys = sorted(p.name.split("-", 1)[1] for p in cache_files_2)
        check("render: cache keys include voice settings", set(keys_a).issubset(set(new_keys)) and len(set(new_keys)) == 4, new_keys)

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

    srv.shutdown()
    ok = all(bool(x[1]) for x in results)
    print(json.dumps({"ok": ok, "passed": sum(1 for x in results if x[1]), "total": len(results), "results": results}, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
