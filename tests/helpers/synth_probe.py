"""自動行音声生成（text照合・/api/synth_lines・/api/synth_status・自動キック）probe.

    editor-venv/bin/python tests/helpers/synth_probe.py

実サーバー（TestClient）＋ローカルダミーTTSサーバーで、一時データ根だけを使う。
最終行に JSON {"ok": bool, "passed": n, "total": n, "results": [...]} を出す。
"""
from __future__ import annotations

import importlib
import importlib.util
import io
import json
import os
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


def make_wav(seconds: float = 0.14, rate: int = 24000, value: int = 1800) -> bytes:
    n = max(1, int(rate * seconds))
    bio = io.BytesIO()
    with wave.open(bio, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(int(value).to_bytes(2, "little", signed=True) * n)
    return bio.getvalue()


class Dummy:
    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.fail_post = False
        self.delay = 0.0
        self.lock = threading.Lock()


def start_dummy(state: Dummy) -> tuple[ThreadingHTTPServer, int]:
    wav = make_wav()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):  # noqa: D401
            pass

        def _send(self, code: int, body: bytes, ctype: str = "application/json"):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _route(self, method: str):
            u = urlparse(self.path)
            n = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(n) if n else b""
            body = None
            if raw:
                try:
                    body = json.loads(raw.decode("utf-8"))
                except Exception:
                    body = raw.decode("utf-8", "replace")
            with state.lock:
                state.requests.append({"method": method, "path": u.path, "body": body})
                delay = state.delay
                fail = state.fail_post
            if method == "GET":
                return self._send(200, json.dumps({"ok": True}).encode())
            if method == "POST" and u.path.endswith("/v1/audio/speech"):
                if delay:
                    time.sleep(delay)
                if fail:
                    return self._send(503, json.dumps({"error": "unavailable"}).encode())
                return self._send(200, wav, "audio/wav")
            return self._send(404, json.dumps({"error": "not found", "path": u.path}).encode())

        def do_GET(self):  # noqa: N802
            self._route("GET")

        def do_POST(self):  # noqa: N802
            self._route("POST")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    srv.daemon_threads = True
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    return srv, int(srv.server_address[1])


def main() -> int:
    results: list[tuple[str, bool, str]] = []

    def check(name: str, cond: bool, extra="") -> None:
        results.append((name, bool(cond), str(extra)[:500]))

    with tempfile.TemporaryDirectory(prefix="cutline-synth-probe-") as td:
        tmp = Path(td)
        data = tmp / "data"
        projects = data / "projects"
        scripts = data / "scripts"
        scripts.mkdir(parents=True)
        projects.mkdir(parents=True)
        video = data / "demo.mp4"
        video.write_bytes(b"fake")
        os.environ["CUTLINE_DATA_DIR"] = str(data)
        os.environ["CUTLINE_PROJECTS_DIR"] = str(projects)
        os.environ["CUTLINE_MEDIA_ROOTS"] = str(data)
        os.environ["CUTLINE_TTS_TEST_TIMEOUT"] = "0.8"
        os.environ["CUTLINE_AUTO_SYNTH"] = "1"
        if str(SERVER_DIR) not in sys.path:
            sys.path.insert(0, str(SERVER_DIR))

        dstate = Dummy()
        srv, port = start_dummy(dstate)
        base = f"http://127.0.0.1:{port}"
        try:
            import tts  # noqa: E402

            tts.save_providers({"provider": {
                "id": "irodori-openai", "kind": "irodori-openai", "name": "Irodori",
                "base_url": base, "model": "irodori-tts", "enabled": True,
            }})
            tts_meta = {"providerId": "irodori-openai", "model": "irodori-tts", "voice_mode": "id", "voice": "none", "speed": 1.0}
            spec = importlib.util.spec_from_file_location("synth_probe_app", SERVER_DIR / "app.py")
            assert spec and spec.loader
            app_mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(app_mod)
            from fastapi.testclient import TestClient
            client = TestClient(app_mod.app)
            pf = app_mod.project_files
            proj = projects / "synth-demo-render"
            proj.mkdir(parents=True)
            sp = scripts / "synth-demo-script.json"

            def write_script(lines, rev, meta_extra=None):
                meta = {"tts": tts_meta, "audio": {}, "source_video": str(video), "project_dir": str(proj)}
                if meta_extra:
                    meta.update(meta_extra)
                sp.write_text(json.dumps({"meta": meta, "lines": lines, "revision": rev}, ensure_ascii=False), encoding="utf-8")

            lines = [
                {"id": "L1", "at": 0.0, "text": "行一です"},
                {"id": "L2", "at": 2.0, "text": "行二です"},
                {"id": "L3", "at": 4.0, "text": "行三です"},
            ]
            write_script(lines, 1)
            # 旧テキストの stale wav を置いても text照合で無視されること
            stale = proj / "lines" / "001-deadbeefcafebabe.wav"
            stale.parent.mkdir(parents=True, exist_ok=True)
            stale.write_bytes(make_wav(2.0))

            r = client.get("/api/project", params={"script_path": str(sp), "project_dir": str(proj), "source_video": str(video)})
            j = r.json()
            check("project: stale wav is ignored (line_audio false, durations estimated, audio_state missing)",
                  r.status_code == 200 and j["line_audio"] == [False, False, False]
                  and all(abs(d - pf.estimate_duration(t)) < 0.01 for d, t in zip(j["durations"], ["行一です", "行二です", "行三です"]))
                  and [l.get("audio_state") for l in j["script"]["lines"]] == ["missing", "missing", "missing"]
                  and j.get("synth", {}).get("running") is False, j.get("line_audio"))

            r = client.get("/api/line_audio", params={"project_dir": str(proj), "index": 0, "script_path": str(sp)})
            check("line_audio: stale wav returns 404 when script_path is given", r.status_code == 404, r.status_code)
            r = client.get("/api/line_audio", params={"project_dir": str(proj), "index": 0})
            check("line_audio: script auto-discovered from project_dir meta also 404 for stale wav", r.status_code == 404, r.status_code)

            # 保存→自動キック: 未生成の3行だけ順次生成される
            with dstate.lock:
                dstate.requests.clear()
            lines_rev2 = [dict(lines[0]), {**lines[1], "text": "行二を書き換え"}, dict(lines[2])]
            r = client.post("/api/save", json={
                "script_path": str(sp), "project_dir": str(proj), "source_video": str(video),
                "meta": {"tts": tts_meta, "audio": {}, "source_video": str(video), "project_dir": str(proj)},
                "lines": lines_rev2, "base_revision": 1, "by": "human",
            })
            check("save: auto synth kicks off after changing a line", r.status_code == 200 and r.json().get("ok") is True, r.text[:200])
            deadline = time.time() + 8.0
            status = {}
            while time.time() < deadline:
                status = client.get("/api/synth_status", params={"project_dir": str(proj)}).json()
                if not status.get("running") and status.get("done", 0) >= 3:
                    break
                time.sleep(0.05)
            with dstate.lock:
                speech = [x for x in dstate.requests if x["path"].endswith("/v1/audio/speech")]
            check("auto synth: generated missing lines sequentially (3 speech calls, status done=3, no errors)",
                  status.get("running") is False and status.get("done") == 3 and status.get("total") == 3
                  and status.get("errors") == {} and len(speech) == 3, {"status": status, "speech": len(speech)})
            bodies = [json.dumps(x.get("body"), ensure_ascii=False) for x in speech]
            check("auto synth: requests use the saved texts (including changed line 2)",
                  any("行一です" in b for b in bodies) and any("行二を書き換え" in b for b in bodies) and any("行三です" in b for b in bodies), bodies)
            r = client.get("/api/project", params={"script_path": str(sp), "project_dir": str(proj), "source_video": str(video)})
            j = r.json()
            files = sorted(p.name for p in (proj / "lines").glob("*.wav"))
            check("auto synth: project reports all ready/durations from wav/peaks and old stale wav is pruned",
                  j["line_audio"] == [True, True, True]
                  and [l.get("audio_state") for l in j["script"]["lines"]] == ["ready", "ready", "ready"]
                  and all(abs(d - 0.14) < 0.03 for d in j["durations"])
                  and all(len(p) > 0 for p in j["peaks"])
                  and len(files) == 3 and "001-deadbeefcafebabe.wav" not in files, files)
            r = client.get("/api/line_audio", params={"project_dir": str(proj), "index": 1, "script_path": str(sp)})
            check("line_audio: matching current text returns 200", r.status_code == 200 and r.content[:4] == b"RIFF", r.status_code)

            # 再保存で変えた行だけ再生成（既存一致行はキャッシュ利用）
            with dstate.lock:
                dstate.requests.clear()
            lines_rev3 = [dict(lines_rev2[0]), {**lines_rev2[1], "text": "行二をもう一度変更"}, dict(lines_rev2[2])]
            # meta.tts を同じにして保存。rev2 の状態を読みつつ base_revision 2
            r = client.post("/api/save", json={
                "script_path": str(sp), "project_dir": str(proj), "source_video": str(video),
                "meta": {"tts": tts_meta, "audio": {}, "source_video": str(video), "project_dir": str(proj)},
                "lines": lines_rev3, "base_revision": 2, "by": "human",
            })
            check("save rev3 ok", r.status_code == 200 and r.json().get("ok") is True, r.text[:200])
            deadline = time.time() + 8.0
            status = {}
            while time.time() < deadline:
                status = client.get("/api/synth_status", params={"project_dir": str(proj)}).json()
                if not status.get("running") and status.get("done", 0) >= 1:
                    break
                time.sleep(0.05)
            with dstate.lock:
                speech = [x for x in dstate.requests if x["path"].endswith("/v1/audio/speech")]
            check("re-save: only changed line is re-synthesized (1 speech call), errors empty",
                  len(speech) == 1 and status.get("done") == 1 and status.get("errors") == {},
                  {"speech": len(speech), "status": status})
            r = client.get("/api/project", params={"script_path": str(sp), "project_dir": str(proj), "source_video": str(video)})
            j = r.json()
            files = sorted(p.name for p in (proj / "lines").glob("*.wav"))
            check("re-save: all lines ready, stale old line2 wav replaced (3 files total)",
                  j["line_audio"] == [True, True, True] and len(files) == 3, files)

            # 実行中の再保存: 1行目を遅いTTSで合成中に台本を再保存しても壊れない
            with dstate.lock:
                dstate.requests.clear()
                dstate.delay = 0.35
            lines_rev4 = [dict(lines_rev3[0]), {**lines_rev3[1], "text": "実行中A"}, dict(lines_rev3[2])]
            r = client.post("/api/save", json={
                "script_path": str(sp), "project_dir": str(proj), "source_video": str(video),
                "meta": {"tts": tts_meta, "audio": {}, "source_video": str(video), "project_dir": str(proj)},
                "lines": lines_rev4, "base_revision": 3, "by": "human",
            })
            check("running re-save: initial save accepted", r.status_code == 200 and r.json().get("ok") is True, r.text[:150])
            # ワーカーが合成を始めるのを待ち、その間に line2(および line3) をさらに変更して再保存
            started = False
            for _ in range(80):
                with dstate.lock:
                    if any(x["path"].endswith("/v1/audio/speech") for x in dstate.requests):
                        started = True
                        break
                time.sleep(0.02)
            time.sleep(0.08)
            lines_rev5 = [dict(lines_rev4[0]), {**lines_rev4[1], "text": "実行中B"}, {**lines_rev4[2], "text": "実行中C"}]
            r2 = client.post("/api/save", json={
                "script_path": str(sp), "project_dir": str(proj), "source_video": str(video),
                "meta": {"tts": tts_meta, "audio": {}, "source_video": str(video), "project_dir": str(proj)},
                "lines": lines_rev5, "base_revision": 4, "by": "human",
            })
            deadline = time.time() + 10.0
            status = {}
            stable = 0
            last_done = -1
            while time.time() < deadline:
                status = client.get("/api/synth_status", params={"project_dir": str(proj)}).json()
                if not status.get("running"):
                    if status.get("done") == last_done:
                        stable += 1
                    else:
                        stable = 0
                        last_done = status.get("done")
                    if stable >= 3:
                        break
                time.sleep(0.08)
            with dstate.lock:
                dstate.delay = 0.0
            rp = client.get("/api/project", params={"script_path": str(sp), "project_dir": str(proj), "source_video": str(video)})
            jp = rp.json()
            files = sorted(p.name for p in (proj / "lines").glob("*.wav"))
            check("running re-save: worker re-evaluates latest script and finishes with all lines ready for latest texts",
                  started and r2.status_code == 200 and status.get("running") is False and status.get("errors") == {}
                  and jp["line_audio"] == [True, True, True] and len(files) == 3, {"status": status, "files": files})
            # 最新テキストのハッシュと一致していること（古い hash を残していない）
            cur = json.loads(sp.read_text(encoding="utf-8"))
            cfg = pf.lac.line_tts_cfg(cur)
            names = [pf.lac.line_wav_name(cfg, l, i) for i, l in enumerate(cur["lines"])]
            check("running re-save: files match latest texts (no stale hash files)", sorted(names) == files, {"names": names, "files": files})

            # 失敗しても落ちずに errors 記録し、後から再試行で回復する
            with dstate.lock:
                dstate.requests.clear()
                dstate.fail_post = True
            lines_rev6 = [dict(lines_rev5[0]), {**lines_rev5[1], "text": "失敗テスト"}, dict(lines_rev5[2])]
            r = client.post("/api/save", json={
                "script_path": str(sp), "project_dir": str(proj), "source_video": str(video),
                "meta": {"tts": tts_meta, "audio": {}, "source_video": str(video), "project_dir": str(proj)},
                "lines": lines_rev6, "base_revision": 5, "by": "human",
            })
            deadline = time.time() + 6.0
            status = {}
            while time.time() < deadline:
                status = client.get("/api/synth_status", params={"project_dir": str(proj)}).json()
                if not status.get("running") and status.get("errors"):
                    break
                time.sleep(0.05)
            r_proj = client.get("/api/project", params={"script_path": str(sp), "project_dir": str(proj), "source_video": str(video)})
            jp = r_proj.json()
            check("failure: worker records error without crashing, project marks line audio_state=error",
                  status.get("running") is False and "1" in status.get("errors", {})
                  and jp["script"]["lines"][1].get("audio_state") == "error" and jp["line_audio"][1] is False,
                  {"status": status, "states": [l.get("audio_state") for l in jp["script"]["lines"]]})
            with dstate.lock:
                dstate.fail_post = False
            r = client.post("/api/synth_lines", json={"script_path": str(sp), "project_dir": str(proj)})
            check("manual synth_lines starts after failure", r.status_code == 200 and r.json().get("ok") is True, r.text[:200])
            deadline = time.time() + 6.0
            status = {}
            while time.time() < deadline:
                status = client.get("/api/synth_status", params={"project_dir": str(proj)}).json()
                if not status.get("running") and status.get("done", 0) >= 1:
                    break
                time.sleep(0.05)
            jp = client.get("/api/project", params={"script_path": str(sp), "project_dir": str(proj), "source_video": str(video)}).json()
            check("manual retry recovers failed line (ready, errors cleared)",
                  status.get("errors") == {} and jp["line_audio"] == [True, True, True]
                  and jp["script"]["lines"][1].get("audio_state") == "ready", {"status": status})

            # CUTLINE_AUTO_SYNTH=0 では自動キックされない（手動 /api/synth_lines は可）
            os.environ["CUTLINE_AUTO_SYNTH"] = "0"
            with dstate.lock:
                dstate.requests.clear()
            lines_rev7 = [dict(lines_rev6[0]), {**lines_rev6[1], "text": "自動無効テスト"}, dict(lines_rev6[2])]
            r = client.post("/api/save", json={
                "script_path": str(sp), "project_dir": str(proj), "source_video": str(video),
                "meta": {"tts": tts_meta, "audio": {}, "source_video": str(video), "project_dir": str(proj)},
                "lines": lines_rev7, "base_revision": 6, "by": "human",
            })
            time.sleep(0.35)
            with dstate.lock:
                speech = [x for x in dstate.requests if x["path"].endswith("/v1/audio/speech")]
            status = client.get("/api/synth_status", params={"project_dir": str(proj)}).json()
            check("CUTLINE_AUTO_SYNTH=0 disables auto start (no speech calls)", r.status_code == 200 and len(speech) == 0 and status.get("running") is False,
                  {"speech": len(speech), "status": status})
            os.environ["CUTLINE_AUTO_SYNTH"] = "1"
            r = client.post("/api/synth_lines", json={"script_path": str(sp), "project_dir": str(proj), "force": False})
            deadline = time.time() + 6.0
            status = {}
            while time.time() < deadline:
                status = client.get("/api/synth_status", params={"project_dir": str(proj)}).json()
                if not status.get("running") and status.get("done", 0) >= 1:
                    break
                time.sleep(0.05)
            check("manual synth_lines still works when auto synth disabled", r.status_code == 200 and status.get("done") == 1 and status.get("errors") == {}, status)

            # force=true は既存の一致行も含めて再生成
            with dstate.lock:
                dstate.requests.clear()
            r = client.post("/api/synth_lines", json={"script_path": str(sp), "project_dir": str(proj), "force": True})
            deadline = time.time() + 8.0
            status = {}
            while time.time() < deadline:
                status = client.get("/api/synth_status", params={"project_dir": str(proj)}).json()
                if not status.get("running") and status.get("done", 0) >= 3:
                    break
                time.sleep(0.05)
            with dstate.lock:
                speech = [x for x in dstate.requests if x["path"].endswith("/v1/audio/speech")]
            check("force=true regenerates all 3 lines", r.status_code == 200 and len(speech) == 3 and status.get("done") == 3 and status.get("errors") == {},
                  {"speech": len(speech), "status": status})

            # 空テキストの行はワーカーが合成しない（リクエストを出さず完了し、サーバーも落ちない）
            with dstate.lock:
                dstate.requests.clear()
            lines_rev8 = [dict(lines_rev7[0]), dict(lines_rev7[1]), dict(lines_rev7[2]), {"id": "L9999", "at": 20.0, "text": ""}]
            r = client.post("/api/save", json={
                "script_path": str(sp), "project_dir": str(proj), "source_video": str(video),
                "meta": {"tts": tts_meta, "audio": {}, "source_video": str(video), "project_dir": str(proj)},
                "lines": lines_rev8, "base_revision": 7, "by": "human",
            })
            deadline = time.time() + 4.0
            status = {}
            while time.time() < deadline:
                status = client.get("/api/synth_status", params={"project_dir": str(proj)}).json()
                if not status.get("running"):
                    # 自動キック直後はまだ running を観測できないことがあるため少し待って再確認
                    time.sleep(0.15)
                    status = client.get("/api/synth_status", params={"project_dir": str(proj)}).json()
                    if not status.get("running"):
                        break
                time.sleep(0.05)
            with dstate.lock:
                speech = [x for x in dstate.requests if x["path"].endswith("/v1/audio/speech")]
            jp = client.get("/api/project", params={"script_path": str(sp), "project_dir": str(proj), "source_video": str(video)}).json()
            check("empty text line is skipped by synth worker (no speech call, no error, project stays healthy)",
                  r.status_code == 200 and r.json().get("ok") is True and len(speech) == 0
                  and status.get("running") is False and status.get("errors") == {}
                  and jp["line_audio"] == [True, True, True, False],
                  {"speech": len(speech), "status": status, "line_audio": jp["line_audio"]})

        finally:
            try:
                srv.shutdown()
                srv.server_close()
            except Exception:
                pass

    ok = all(c for _, c, _ in results)
    print(json.dumps({"ok": ok, "passed": sum(1 for _, c, _ in results if c), "total": len(results),
                      "results": [[n, c, e] for n, c, e in results if not c]}, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
