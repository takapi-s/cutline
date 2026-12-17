"""セリフ変更・新規行の音声を順次自動生成するバックグラウンドワーカー。

- プロジェクト（project_dir）ごとに同時実行は1本だけ。台本は毎ループ読み直し、
  現在の行テキスト＋TTS設定から期待される `NNN-<hash>.wav` が無い行だけを台本順に生成する。
- tts.synthesize（内部で ensure_ready によるオンデマンド起動）で 24kHz mono PCM16 WAV を作り、
  lines/ に原子的に書き込む（一時ファイル → os.replace）。同じ index の旧 wav は整理する。
- 生成中に台本が保存し直されたら、結果を書き込む直前に最新台本とハッシュを照合し、
  変わっていれば捨てて次ループで最新の未生成行を再評価する。失敗は errors に記録して続行。
"""
from __future__ import annotations

import io
import json
import os
import sys
import threading
import time
import uuid
import wave
from pathlib import Path

_SERVER_DIR = Path(__file__).resolve().parent
if str(_SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(_SERVER_DIR))

import line_audio_cache as lac  # noqa: E402
import tts as tts_registry  # noqa: E402


def _idle_status() -> dict:
    return {
        "running": False,
        "queued": 0,
        "done": 0,
        "total": 0,
        "currentIndex": None,
        "errors": {},
        "startedAt": None,
        "finishedAt": None,
        "providerId": "",
    }


def _public_snapshot(st: dict) -> dict:
    return {
        "running": bool(st.get("running")),
        "queued": int(st.get("queued") or 0),
        "done": int(st.get("done") or 0),
        "total": int(st.get("total") or 0),
        "currentIndex": st.get("currentIndex"),
        "errors": {str(k): str(v) for k, v in (st.get("errors") or {}).items()},
        "startedAt": st.get("startedAt"),
        "finishedAt": st.get("finishedAt"),
        "providerId": str(st.get("providerId") or ""),
    }


class SynthManager:
    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._projects: dict[str, dict] = {}

    @staticmethod
    def _key(project_dir: Path | str) -> str:
        try:
            return str(Path(project_dir).resolve())
        except OSError:
            return str(project_dir)

    def get_status(self, project_dir: Path | str) -> dict:
        key = self._key(project_dir)
        with self._guard:
            st = self._projects.get(key)
            if not st:
                return _idle_status()
            return _public_snapshot(st)

    def _script_still_expected(self, script_path: str, index: int, expected_name: str | None) -> bool:
        if expected_name is None:
            return False
        try:
            latest = json.loads(Path(script_path).read_text(encoding="utf-8"))
            lines = latest.get("lines") or []
            if index < 0 or index >= len(lines):
                return False
            cfg = lac.line_tts_cfg(latest)
            if not cfg:
                return False
            speaker, instruct = lac.line_audio_params(latest)
            name = lac.line_wav_name(cfg, lines[index], index, speaker=speaker, instruct=instruct)
            return name == expected_name
        except Exception:  # noqa: BLE001
            return True  # 一時的な読み取り失敗で結果を捨てすぎない（次ループで再評価）

    def _run(self, key: str) -> None:
        pd = Path(key)
        while True:
            with self._guard:
                st = self._projects.get(key)
                if not st:
                    return
                script_path = str(st.get("scriptPath") or "")
                force = bool(st.get("force"))
                st["reeval"] = False
            if not script_path:
                with self._guard:
                    st = self._projects.get(key)
                    if st:
                        st["running"] = False
                        st["queued"] = 0
                        st["currentIndex"] = None
                        st["finishedAt"] = time.time()
                        st["errors"] = {**(st.get("errors") or {}), "_worker": "script_path がありません"}
                return
            try:
                script = json.loads(Path(script_path).read_text(encoding="utf-8"))
            except Exception as exc:  # noqa: BLE001
                with self._guard:
                    st = self._projects.get(key)
                    if st:
                        st["running"] = False
                        st["queued"] = 0
                        st["currentIndex"] = None
                        st["finishedAt"] = time.time()
                        st["errors"] = {**(st.get("errors") or {}), "_worker": f"台本を読めません: {exc}"}
                return
            try:
                cfg = tts_registry.resolve_for_script(script.get("meta") or {})
            except Exception as exc:  # noqa: BLE001
                with self._guard:
                    st = self._projects.get(key)
                    if st:
                        st["running"] = False
                        st["queued"] = 0
                        st["currentIndex"] = None
                        st["finishedAt"] = time.time()
                        st["errors"] = {**(st.get("errors") or {}), "_worker": str(exc) or "TTS 設定エラー"}
                return

            lines = script.get("lines") or []
            speaker, instruct = lac.line_audio_params(script)
            lines_dir = pd / "lines"
            with self._guard:
                st = self._projects.get(key)
                if not st:
                    return
                st["providerId"] = str((cfg.get("provider") or {}).get("id") or "")
                attempted = set(st.get("attempted") or set())
            candidates: list[tuple[int, str]] = []
            for i, line in enumerate(lines):
                if i < 0 or i > 20000:
                    continue
                if not str((line or {}).get("text") or "").strip():
                    continue  # 空テキストの行は合成しない（新規行の仮テキスト等は対象）
                name = lac.line_wav_name(cfg, line, i, speaker=speaker, instruct=instruct)
                target = lines_dir / name
                if target.is_file() and not force:
                    continue
                sig = f"{i}:{name}"
                if sig in attempted:
                    continue
                candidates.append((i, name))
            with self._guard:
                st = self._projects.get(key)
                if not st:
                    return
                st["queued"] = len(candidates)
                st["total"] = int(st.get("done") or 0) + len(st.get("errors") or {}) + len(candidates)
                if not candidates:
                    if st.get("reeval"):
                        st["reeval"] = False
                        continue
                    st["running"] = False
                    st["queued"] = 0
                    st["currentIndex"] = None
                    st["finishedAt"] = time.time()
                    return
                index, name = candidates[0]
                sig = f"{index}:{name}"
                st["currentIndex"] = index
                st["errors"].pop(str(index), None)
            try:
                text = str((lines[index] or {}).get("text") or "")
                raw = tts_registry.synthesize(cfg["provider"], cfg["tts"], text)
                if not isinstance(raw, (bytes, bytearray)) or len(raw) < 12 or bytes(raw[:4]) != b"RIFF":
                    raise ValueError("TTS が WAV を返しませんでした")
                try:
                    with wave.open(io.BytesIO(bytes(raw)), "rb") as w:
                        if w.getnframes() <= 0:
                            raise ValueError("音声が空です")
                except wave.Error as exc:
                    raise ValueError(f"WAV を読めません: {exc}") from exc
                # 生成中に台本が再保存されていたら、古いハッシュの wav を書き込まない
                if not self._script_still_expected(script_path, index, name):
                    with self._guard:
                        st = self._projects.get(key)
                        if st:
                            st.setdefault("attempted", set()).add(sig)
                    continue
                lines_dir.mkdir(parents=True, exist_ok=True)
                target = lines_dir / name
                tmp = lines_dir / f".tmp-{name}-{uuid.uuid4().hex[:8]}"
                try:
                    tmp.write_bytes(bytes(raw))
                    os.replace(tmp, target)
                finally:
                    try:
                        if tmp.exists():
                            tmp.unlink()
                    except OSError:
                        pass
                lac.prune_stale_line_audio(lines_dir, index + 1, target)
                with self._guard:
                    st = self._projects.get(key)
                    if st:
                        st.setdefault("attempted", set()).add(sig)
                        st["done"] = int(st.get("done") or 0) + 1
                        st["errors"].pop(str(index), None)
                        st["currentIndex"] = None
            except Exception as exc:  # noqa: BLE001
                # 1行の失敗でワーカーを落とさない。記録して次の行へ進む
                with self._guard:
                    st = self._projects.get(key)
                    if st:
                        st.setdefault("attempted", set()).add(sig)
                        st["errors"][str(index)] = str(exc) or type(exc).__name__
                        st["currentIndex"] = None

    def start(self, project_dir: Path | str, script_path: str, *, force: bool = False) -> dict:
        key = self._key(project_dir)
        with self._guard:
            st = self._projects.get(key)
            if st and st.get("running") and st.get("thread") and st["thread"].is_alive():
                st["scriptPath"] = str(script_path)
                st["reeval"] = True
                if force:
                    st["force"] = True
                return {**_public_snapshot(st), "started": False, "alreadyRunning": True}
            st = {
                "running": True,
                "queued": 0,
                "done": 0,
                "total": 0,
                "currentIndex": None,
                "errors": {},
                "startedAt": time.time(),
                "finishedAt": None,
                "providerId": "",
                "scriptPath": str(script_path),
                "force": bool(force),
                "attempted": set(),
                "reeval": False,
                "thread": None,
            }
            t = threading.Thread(target=self._run, args=(key,), daemon=True, name="cutline-synth-" + key[-12:])
            st["thread"] = t
            self._projects[key] = st
            t.start()
            return {**_public_snapshot(st), "started": True, "alreadyRunning": False}


manager = SynthManager()
