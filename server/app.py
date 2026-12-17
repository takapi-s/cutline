"""Cutline エディタサーバー（字幕位置・文言をGUIで編集して再レンダリングするローカルWebアプリ）。

Cutline プラグインパッケージ（server/）に同梱され、ゲートウェイの plugin_api.py が
未起動なら自動起動する（単体起動も可: ``python server/app.py``）。パスは許可したルート
配下のみ。

環境変数:
- ``CUTLINE_DATA_DIR``: データ根（既定 ``~/.hermes/cutline``）。``scripts/`` ``projects/`` を自動作成
- ``CUTLINE_PROJECTS_DIR``: 出力プロジェクト置き場（既定 ``<DATA_DIR>/projects``）
- ``CUTLINE_MEDIA_ROOTS`` / ``CUTLINE_PROJECT_ROOTS`` / ``CUTLINE_AUDIO_ROOTS``: os.pathsep 区切りの追加ルート
- ``CUTLINE_RENDER_PYTHON``: レンダー実行 python（既定 sys.executable）
- ``EDITOR_HOST`` / ``EDITOR_PORT``: 待ち受け（既定 127.0.0.1:8770）
"""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from urllib.parse import quote

from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, Field

# server/ 同梱モジュール（audio_settings / subtitle_style / make_longform / mcp_server）を読む
ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

try:  # パッケージとして import された場合
    from . import cutline_collab as collab
    from . import project_files
    from . import synth_worker
except ImportError:  # `python server/app.py` / spec ロード時は server/ が sys.path に入る
    import cutline_collab as collab
    import project_files
    import synth_worker

import audio_settings
import tts as tts_registry


def _env_paths(name: str) -> list[Path]:
    """os.pathsep 区切りのパス環境変数（空要素は無視、~ 展開）。"""
    out: list[Path] = []
    for part in os.environ.get(name, "").split(os.pathsep):
        part = part.strip()
        if part:
            out.append(Path(part).expanduser())
    return out


DATA_DIR = Path(os.environ.get("CUTLINE_DATA_DIR") or (Path.home() / ".hermes" / "cutline")).expanduser()
SCRIPTS_DIR = DATA_DIR / "scripts"
PROJECTS_DIR = Path(os.environ.get("CUTLINE_PROJECTS_DIR") or (DATA_DIR / "projects")).expanduser()
for _d in (DATA_DIR, SCRIPTS_DIR, PROJECTS_DIR):
    try:
        _d.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass

MEDIA_ROOTS = [DATA_DIR] + _env_paths("CUTLINE_MEDIA_ROOTS")
PROJECT_ROOTS = [SCRIPTS_DIR, PROJECTS_DIR] + _env_paths("CUTLINE_PROJECT_ROOTS")
AUDIO_ROOTS = [DATA_DIR / "bgm", DATA_DIR / "music"] + _env_paths("CUTLINE_AUDIO_ROOTS") + MEDIA_ROOTS
# project_dir / rendered の書き込み・読み出し許可ルート（旧 ROOT 相当も含む）
OUTPUT_ROOTS = [DATA_DIR, PROJECTS_DIR] + PROJECT_ROOTS + MEDIA_ROOTS
RENDER_PY = os.environ.get("CUTLINE_RENDER_PYTHON") or sys.executable
MAKE_LONGFORM = ROOT / "make_longform.py"
FFMPEG = os.environ.get("CUTLINE_FFMPEG") or "ffmpeg"
FFPROBE = os.environ.get("CUTLINE_FFPROBE") or "ffprobe"
THUMB_DIR = DATA_DIR / "thumbs"
THUMB_W, THUMB_H = 320, 180
THUMB_MAX_ITEMS = 200
THUMB_MAX_BYTES = 50 * 1024 * 1024
_THUMB_LOCK = threading.Lock()
AUDIO_MIME = {".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".ogg": "audio/ogg"}
JOBS: dict[str, dict] = {}

# 同一台本への保存を直列化するロック（read-modify-write の lost update 防止）。
# - threading.Lock: 単一プロセス内（FastAPI の同期エンドポイントは threadpool で並列に走る）
# - fcntl.flock: 複数プロセス／uvicorn worker をまたぐ排他（<script>.save.lock）
_SAVE_LOCKS: dict[str, threading.Lock] = {}
_SAVE_LOCKS_GUARD = threading.Lock()


def _script_save_lock(sp: Path) -> threading.Lock:
    key = str(sp.resolve())
    with _SAVE_LOCKS_GUARD:
        lock = _SAVE_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _SAVE_LOCKS[key] = lock
        return lock


@contextmanager
def _save_critical_section(sp: Path):
    """台本 sp の保存クリティカルセクション（load → apply_save → 書き込み → 履歴追記）。

    ロックファイルは消さない（unlink すると待機中プロセスが別 inode を掴んで排他が壊れる）。
    """
    tlock = _script_save_lock(sp)
    lock_path = sp.with_name(sp.name + ".save.lock")
    with tlock:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        fh = lock_path.open("a+")
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        finally:
            fh.close()


def _atomic_write(path: Path, text: str) -> None:
    """同じディレクトリの一時ファイルに書いて os.replace する（部分書き込みを残さない）。"""
    tmp = path.with_name(f".{path.name}.tmp-{os.getpid()}-{threading.get_ident()}")
    try:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass

@asynccontextmanager
async def _lifespan(_app: FastAPI):
    # TTS プロバイダの自動停止（アイドル 30 秒 tick）。デーモンスレッドで動く。
    tts_registry.start_lifecycle_monitor(30.0)
    try:
        yield
    finally:
        tts_registry.stop_lifecycle_monitor()


app = FastAPI(title="Commentary Editor", lifespan=_lifespan)


@app.exception_handler(collab.UnsupportedSchemaError)
async def _unsupported_schema_handler(_request: Request, exc: collab.UnsupportedSchemaError) -> JSONResponse:
    """未知の台本 schema を読み込み・保存の全経路で一貫した 422 で拒否する。"""
    return JSONResponse(
        status_code=422,
        content={
            "ok": False,
            "error": "unsupported_schema",
            "message": str(exc),
            "schema": exc.schema,
            "supported_schema": collab.SCHEMA_VERSION,
        },
    )


def _safe(path: str, roots: list[Path]) -> Path:
    p = Path(path).resolve()
    for r in roots:
        try:
            p.relative_to(r.resolve())
            return p
        except ValueError:
            continue
    raise HTTPException(403, f"not allowed: {path}")


def _estimate_dur(text: str) -> float:
    return project_files.estimate_duration(text)


def _line_durations(project: Path, script: dict) -> list[float]:
    """台本の行の実尺。lines/ キャッシュの wav から拾い、無ければ推定。"""
    return project_files.line_durations(project, script)


def _load(script_path: Path) -> dict:
    data = json.loads(script_path.read_text(encoding="utf-8"))
    collab.validate_script_schema(data)
    return data


class SavePayload(BaseModel):
    script_path: str
    project_dir: str
    source_video: str
    meta: dict
    lines: list[dict]
    # 楽観ロック用: この保存が前提にした revision（無ければチェックしない = 旧クライアント互換）
    base_revision: int | None = None
    # 変更者: "human"（既定）/ "tool:cutline_update_line" / "model:...". 履歴と origin に記録する
    by: str | None = None
    # 台本スキーマ（省略時は 1。クライアントが明示した未知 schema は 422 で拒否）
    script_schema: object | None = Field(default=None, alias="schema")


class SynthPayload(BaseModel):
    """行音声の順次生成を開始（POST /api/synth_lines）。"""
    script_path: str
    project_dir: str
    force: bool = False


class NewScriptPayload(BaseModel):
    """新規台本 JSON 作成（POST /api/new_script）。"""
    name: str
    source_video: str | None = None
    project_dir: str | None = None
    meta: dict | None = None
    script_schema: object | None = Field(default=None, alias="schema")


class EditLinesPayload(BaseModel):
    """行の追加／範囲置換ツール用（/api/add_lines, /api/replace_block）。"""
    script_path: str
    project_dir: str | None = None
    source_video: str | None = None
    lines: list[dict]
    base_revision: int | None = None
    by: str | None = None
    script_schema: object | None = Field(default=None, alias="schema")


class ReplaceBlockPayload(EditLinesPayload):
    start: float
    end: float


class RenderPayload(BaseModel):
    script_path: str
    project_dir: str
    source_video: str
    start: float = 0.0
    length: float | None = None
    game_volume: float | None = None  # 明示指定があれば meta.audio.game_volume より優先
    mix_only: bool = False
    out_name: str = "render.mp4"


@app.get("/api/projects")
def projects() -> dict:
    media = []
    for root in MEDIA_ROOTS:
        if not root.is_dir():
            continue
        files = sorted(root.glob("*.mp4"), key=lambda x: x.stat().st_mtime, reverse=True)
        for p in files:
            media.append({"path": str(p), "name": p.name, "size": p.stat().st_size,
                          "mtime": p.stat().st_mtime})
    scripts = []
    for root in PROJECT_ROOTS:
        if not root.is_dir():
            continue
        for p in root.rglob("*.json"):
            if p.name.endswith("-script.json") or p.name.startswith("script"):
                try:
                    entry = {"path": str(p), "name": p.name, "mtime": p.stat().st_mtime,
                             "source_video": None, "project_dir": None}
                except OSError:
                    continue
                # 台本 JSON の meta に保存された元動画・作業ディレクトリ（FR-P1 のプロジェクト紐付け）
                try:
                    raw = json.loads(p.read_text(encoding="utf-8"))
                    collab.validate_script_schema(raw)
                    meta = raw.get("meta") if isinstance(raw, dict) else None
                    if isinstance(meta, dict):
                        sv, pd = meta.get("source_video"), meta.get("project_dir")
                        if isinstance(sv, str) and sv:
                            entry["source_video"] = sv
                        if isinstance(pd, str) and pd:
                            entry["project_dir"] = pd
                except collab.UnsupportedSchemaError:
                    raise
                except (OSError, ValueError):
                    pass  # 読めない JSON はメタ無しで一覧には残す
                scripts.append(entry)
    scripts.sort(key=lambda x: x.get("mtime", 0), reverse=True)
    # 動画は新しい順に全件返す（切り出すと目的の動画が選べなくなる）
    return {"media": media, "scripts": scripts, "data_dir": str(DATA_DIR), "projects_dir": str(PROJECTS_DIR)}


def _find_script_for_project(pd: Path) -> Path | None:
    """project_dir の meta.project_dir を持つ台本を探す（line_audio の script 省略時互換用）。"""
    best: tuple[int, Path] | None = None
    target = str(pd)
    seen: set[str] = set()
    for root in PROJECT_ROOTS:
        if not root.is_dir():
            continue
        for p in root.rglob("*.json"):
            if not (p.name.endswith("-script.json") or p.name.startswith("script") or p.name.endswith("script.json")):
                continue
            rp = str(p.resolve())
            if rp in seen:
                continue
            seen.add(rp)
            try:
                raw = json.loads(p.read_text(encoding="utf-8"))
                collab.validate_script_schema(raw)
                meta = raw.get("meta") if isinstance(raw, dict) else None
                mpd = meta.get("project_dir") if isinstance(meta, dict) else None
                if isinstance(mpd, str) and mpd and str(Path(mpd).resolve()) == target:
                    st = p.stat()
                    if best is None or st.st_mtime_ns > best[0]:
                        best = (st.st_mtime_ns, p)
            except collab.UnsupportedSchemaError:
                raise
            except (OSError, ValueError):
                continue
    return best[1] if best else None


def _line_audio_states(audio_ready: list[bool], synth: dict) -> list[str]:
    errors = synth.get("errors") or {}
    running = bool(synth.get("running"))
    cur = synth.get("currentIndex")
    out: list[str] = []
    for i, ready in enumerate(audio_ready):
        if ready:
            out.append("ready")
        elif str(i) in errors:
            out.append("error")
        elif running and cur == i:
            out.append("generating")
        else:
            out.append("missing")
    return out


@app.get("/api/project")
def project(script_path: str = Query(...), project_dir: str = Query(...),
            source_video: str = Query(...)) -> dict:
    sp = _safe(script_path, PROJECT_ROOTS)
    pd = _safe(project_dir, OUTPUT_ROOTS)
    sv = _safe(source_video, MEDIA_ROOTS)
    script = collab.normalize_script(_load(sp))
    durations = _line_durations(pd, script)
    audio_ready = project_files.line_audio_ready(pd, script)
    peaks = project_files.line_peaks(pd, script)
    synth = synth_worker.manager.get_status(pd)
    states = _line_audio_states(audio_ready, synth)
    size = _probe_size(sv)
    lines = []
    for i, line in enumerate(script["lines"]):
        lines.append({**line, "dur": round(durations[i], 3), "audio_state": states[i]})
    return {
        "schema": script.get("schema", collab.SCHEMA_VERSION),
        "script": {"meta": script.get("meta", {}), "lines": lines},
        "revision": script["revision"],
        "durations": [round(d, 3) for d in durations],
        "line_audio": audio_ready,
        "peaks": peaks,
        "synth": synth,
        "video": {"path": str(sv), "url": f"/media?path={quote(str(sv))}", **size},
        "project_dir": str(pd),
        "script_path": str(sp),
    }


@app.get("/api/revision")
def revision(script_path: str = Query(...)) -> dict:
    """軽量な revision 確認（UI のポーリング用）。"""
    sp = _safe(script_path, PROJECT_ROOTS)
    if not sp.is_file():
        raise HTTPException(404, "no such script")
    script = _load(sp)
    st = sp.stat()
    return {
        "script_path": str(sp),
        "schema": collab.validate_script_schema(script),
        "revision": collab.revision_of(script),
        "lines": len(script.get("lines") or []),
        "mtime": st.st_mtime,
        "size": st.st_size,
    }


@app.get("/api/history")
def history(script_path: str = Query(...), limit: int = Query(20)) -> dict:
    """直近の変更履歴（誰が・どの revision で・何を変えたか）。新しい順。"""
    sp = _safe(script_path, PROJECT_ROOTS)
    script = _load(sp) if sp.is_file() else {"lines": [], "revision": 0}
    return {
        "script_path": str(sp),
        "revision": collab.revision_of(script),
        "entries": collab.read_history(collab.history_path(sp), limit=limit),
    }


def _probe_size(path: Path) -> dict:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0",
                        "-show_entries", "stream=width,height:format=duration",
                        "-of", "json", str(path)], capture_output=True, text=True)
    try:
        d = json.loads(r.stdout)
        st = d["streams"][0]
        return {"width": int(st["width"]), "height": int(st["height"]),
                "duration": float(d["format"]["duration"])}
    except Exception:
        return {"width": 1920, "height": 1080, "duration": 0.0}


@app.get("/media")
def media(path: str = Query(...)) -> FileResponse:
    p = _safe(path, MEDIA_ROOTS)
    if not p.is_file():
        raise HTTPException(404, "no such file")
    return FileResponse(p, media_type="video/mp4")


@app.get("/api/line_audio")
def line_audio(project_dir: str = Query(...), index: int = Query(...),
               script_path: str | None = Query(None)) -> FileResponse:
    """その行の音声 wav を返す。台本の現在テキスト/TTS設定に一致しなければ（stale）404。"""
    pd = _safe(project_dir, OUTPUT_ROOTS)
    script: dict | None = None
    sp: Path | None = None
    if script_path:
        sp = _safe(script_path, PROJECT_ROOTS)
        if sp.is_file():
            script = _load(sp)
    else:
        sp = _find_script_for_project(pd)
        if sp is not None and sp.is_file():
            script = _load(sp)
    if script is not None:
        p = project_files.line_audio_path(pd, index, script)
    else:
        # 台本が見つからない旧クライアント互換（script 不明時のみ index の最新 wav）
        p = project_files.line_audio_path(pd, index)
    if p is None or not p.is_file():
        raise HTTPException(404, f"no audio for line {index}")
    return FileResponse(p, media_type="audio/wav")


def _ffprobe_duration(p: Path) -> float | None:
    try:
        r = subprocess.run(
            [FFPROBE, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(p)],
            capture_output=True, text=True, timeout=30,
        )
        if r.returncode != 0:
            return None
        return float((r.stdout or "").strip().splitlines()[0])
    except Exception:  # noqa: BLE001
        return None


def _frame_mean_gray(p: Path, at: float) -> float | None:
    """指定時刻のフレームの平均輝度（0-255、8x8 gray）。取得できなければ None。"""
    try:
        r = subprocess.run(
            [FFMPEG, "-v", "error", "-ss", f"{at:.3f}", "-i", str(p), "-frames:v", "1",
             "-vf", "scale=8:8,format=gray", "-f", "rawvideo", "-"],
            capture_output=True, timeout=30,
        )
        raw = r.stdout or b""
        if r.returncode != 0 or len(raw) < 64:
            return None
        return sum(raw[:64]) / 64.0
    except Exception:  # noqa: BLE001
        return None


def _extract_thumb_frame(p: Path, at: float, out: Path) -> bool:
    """ffmpeg で 1 フレームを 16:9（320x180, scale+crop）の JPEG に書き出す。"""
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        r = subprocess.run(
            [FFMPEG, "-v", "error", "-ss", f"{at:.3f}", "-i", str(p), "-frames:v", "1",
             "-vf", f"scale={THUMB_W}:{THUMB_H}:force_original_aspect_ratio=increase,crop={THUMB_W}:{THUMB_H}",
             "-q:v", "4", "-y", str(out)],
            capture_output=True, timeout=60,
        )
        return r.returncode == 0 and out.is_file() and out.stat().st_size > 0
    except Exception:  # noqa: BLE001
        return False


def _thumb_cache_key(p: Path, at: float) -> str:
    st = p.stat()
    raw = f"{'v2'}|{p.resolve()}|{st.st_mtime_ns}|{st.st_size}|{at:.3f}|{THUMB_W}x{THUMB_H}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _prune_thumbs(directory: Path) -> None:
    """上限（件数/容量）を超えたら古いサムネイルから削除する。"""
    try:
        files = [f for f in directory.iterdir() if f.is_file() and f.suffix == ".jpg"]
        files.sort(key=lambda f: f.stat().st_mtime)
        total = sum(f.stat().st_size for f in files)
        while files and (len(files) > THUMB_MAX_ITEMS or total > THUMB_MAX_BYTES):
            old = files.pop(0)
            try:
                total -= old.stat().st_size
            except OSError:
                pass
            try:
                old.unlink()
            except OSError:
                pass
    except OSError:
        pass


@app.get("/api/thumb")
def thumb(path: str = Query(...), at: float = Query(5.0)):
    """動画のサムネイル（JPEG 320x180）。1 枚目は at（既定 5 秒、短尺は尺の中央）。

    真っ黒（平均輝度が極端に低い）だったら 25% の位置を 1 回だけ試す。
    キャッシュ: <DATA_DIR>/thumbs/<hash>.jpg（正規化パス + mtime + size + at + 仕様版）。
    """
    p = _safe(path, MEDIA_ROOTS)
    if not p.is_file():
        raise HTTPException(404, "no such file")
    at = max(0.0, float(at))
    try:
        key = _thumb_cache_key(p, at)
    except OSError:
        raise HTTPException(404, "no such file") from None
    out = THUMB_DIR / f"{key}.jpg"
    if not out.is_file():
        with _THUMB_LOCK:
            if not out.is_file():
                tmp = THUMB_DIR / f".{key}.tmp-{os.getpid()}-{threading.get_ident()}.jpg"
                tmp_alt = THUMB_DIR / f".{key}.alt-{os.getpid()}-{threading.get_ident()}.jpg"
                try:
                    ok = _extract_thumb_frame(p, at, tmp)
                    if not ok:
                        raise HTTPException(404, "thumbnail unavailable")
                    mean = _frame_mean_gray(p, at)
                    if mean is not None and mean < 10.0:
                        dur = _ffprobe_duration(p)
                        if dur and dur > 0:
                            alt = dur * 0.25
                            if abs(alt - at) > 0.05 and _extract_thumb_frame(p, alt, tmp_alt):
                                os.replace(tmp_alt, tmp)
                    THUMB_DIR.mkdir(parents=True, exist_ok=True)
                    os.replace(tmp, out)
                except HTTPException:
                    raise
                except Exception as exc:  # noqa: BLE001
                    raise HTTPException(404, f"thumbnail unavailable: {exc}") from None
                finally:
                    for f in (tmp, tmp_alt):
                        try:
                            if f.exists():
                                f.unlink()
                        except OSError:
                            pass
                _prune_thumbs(THUMB_DIR)
    return FileResponse(out, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=300"})


@app.get("/api/audio_files")
def audio_files() -> dict:
    """BGM候補（DATA_DIR/bgm, DATA_DIR/music, メディア根の直下）。"""
    return {"files": project_files.list_audio_files(AUDIO_ROOTS)}


def _check_bgm(path: str | None) -> None:
    if path:
        _safe(path, AUDIO_ROOTS)


@app.get("/api/bgm_audio")
def bgm_audio(path: str = Query(...)) -> FileResponse:
    """BGMの試聴用配信。"""
    p = _safe(path, AUDIO_ROOTS)
    if not p.is_file():
        raise HTTPException(404, "no such file")
    return FileResponse(p, media_type=AUDIO_MIME.get(p.suffix.lower(), "application/octet-stream"))


def _prepare_meta(raw_meta, source_video, project_dir) -> dict:
    """保存する meta を作る。source_video / project_dir は None でなければ必ず上書きする。"""
    meta = dict(raw_meta or {}) if isinstance(raw_meta, dict) else {}
    if source_video is not None:
        meta["source_video"] = source_video
    if project_dir is not None:
        meta["project_dir"] = project_dir
    if "audio" in meta:
        meta["audio"] = audio_settings.normalize_audio(meta.get("audio"))
        _check_bgm(meta["audio"]["bgm"]["path"])
    if "tts" in meta:
        try:
            clean = tts_registry.sanitize_tts_meta(meta.get("tts"))
        except ValueError as exc:
            raise HTTPException(400, f"meta.tts: {exc}") from None
        if clean is None:
            meta.pop("tts", None)
        else:
            meta["tts"] = clean
    return meta


def _commit_script(
    sp: Path,
    meta: dict,
    lines: list[dict],
    base_revision: int | None,
    by: str | None,
    *,
    transform=None,
):
    """保存の唯一の実体。load→（transform）→apply_save→書き込み→履歴追記を同じ排他内で行う。

    transform(current) -> (meta, lines, extra) を渡すと、現在台本を読んだ直後に
    行の追加・置換を行ってから apply_save する（add_lines / replace_block 用）。
    """
    hp = collab.history_path(sp)
    # 同一台本の同時保存はここで直列化する（load→apply_save→書き込み→履歴追記を排他）。
    with _save_critical_section(sp):
        current = _load(sp) if sp.is_file() else {"meta": {}, "lines": [], "revision": 0}
        extra: dict = {}
        if transform is not None:
            meta, lines, extra = transform(current)
        try:
            script, entry = collab.apply_save(
                current,
                {"meta": meta, "lines": lines},
                by=by or "human",
                base_revision=base_revision,
            )
        except collab.RevisionConflict as exc:
            body = collab.conflict_body(sp, current, exc.current_revision, exc.base_revision)
            return JSONResponse(status_code=409, content=body)
        except collab.LockedError as exc:
            return JSONResponse(
                status_code=409,
                content={
                    "ok": False,
                    "error": "locked",
                    "script_path": str(sp),
                    "locked_ids": exc.locked_ids,
                    "current_revision": collab.revision_of(current),
                    "hint": "ロック中の行はツールから変更できません（人が UI で解除してください）",
                },
            )
        if entry is None:
            # 行の変更なし（revision は増やさない）。meta（source_video / project_dir / audio 等）が
            # 変わっていれば、その差分は書き込む（チャット履歴・revision には載せない）。
            # schema の無い旧台本は、内容が同じ保存でも schema: 1 の正規形へ更新して書き込む。
            current_meta = current.get("meta") if isinstance(current, dict) and isinstance(current.get("meta"), dict) else {}
            current_has_schema = isinstance(current, dict) and current.get("schema") == collab.SCHEMA_VERSION
            meta_changed = meta != current_meta
            if meta_changed or not current_has_schema:
                updated = dict(script)
                updated["meta"] = meta
                updated["schema"] = collab.SCHEMA_VERSION
                _atomic_write(sp, json.dumps(updated, ensure_ascii=False, indent=2) + "\n")
                out = {"ok": True, "saved": str(sp), "unchanged": True,
                       "lines": len(script["lines"]), "revision": script["revision"], "changed": 0}
                if meta_changed:
                    out["meta_updated"] = True
                if not current_has_schema:
                    out["schema_updated"] = True
                out.update(extra)
                _auto_kick_synth(sp)
                return out
            out = {"ok": True, "saved": str(sp), "unchanged": True, "lines": len(script["lines"]),
                   "revision": script["revision"], "changed": 0}
            out.update(extra)
            _auto_kick_synth(sp)
            return out
        backup = sp.parent / f"{sp.stem}.bak-{time.strftime('%Y%m%d-%H%M%S')}{sp.suffix}"
        if sp.is_file():
            shutil.copy2(sp, backup)
        _atomic_write(sp, json.dumps(script, ensure_ascii=False, indent=2) + "\n")
        collab.append_history(hp, entry)
        out = {"ok": True, "saved": str(sp), "lines": len(script["lines"]), "revision": script["revision"],
               "changed": len(entry["changes"]), "by": entry["by"], "at": entry["at"]}
        out.update(extra)
        _auto_kick_synth(sp)
        return out


def _script_slug(name: str) -> str:
    """台本名 → ファイル名 slug。空・/ \\ .. 制御文字は拒否（HTTPException 400）。"""
    raw = str(name or "").strip()
    if not raw:
        raise HTTPException(400, "name must not be empty")
    if "/" in raw or "\\" in raw or ".." in raw:
        raise HTTPException(400, "name contains forbidden characters")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise HTTPException(400, "name contains control characters")
    slug = re.sub(r"[^\w\-.]+", "-", raw, flags=re.UNICODE).strip("-")
    if slug.endswith("-script"):
        slug = slug[: -len("-script")]
    slug = slug.rstrip(".-").strip("-")
    if not slug:
        raise HTTPException(400, "name has no usable characters")
    if len(slug) > 80:
        slug = slug[:80].rstrip(".-")
    return slug


def _default_project_dir(projects_dir: Path, script_path: Path) -> str:
    """projects_dir/<slug>-render（台本ファイル名から -script.json を除いた slug）。"""
    name = script_path.name
    slug = name[: -len("-script.json")] if name.endswith("-script.json") else script_path.stem
    return str(Path(projects_dir) / f"{slug}-render")


class _ScriptExistsError(Exception):
    def __init__(self, script_path: Path):
        self.script_path = script_path
        super().__init__(str(script_path))


@app.post("/api/new_script")
def new_script(payload: NewScriptPayload):
    """新しい台本 JSON（lines: [], revision: 0）を作成し、meta.source_video / meta.project_dir を記録する。

    - ファイル名はサーバ側で `<slug>-script.json` に生成（SCRIPTS_DIR 配下、名前は検証）
    - 既存ファイルと衝突したら 409 {"ok": False, "error": "exists", "script_path": ...}
    - meta 未指定時は既定の meta（audio 既定値込み）。meta.source_video / project_dir は必ず記録
    - project_dir 未指定なら `<PROJECTS_DIR>/<slug>-render`
    - 書き込みは通常保存と同じ排他・原子書き込み（_commit_script）を通す
    """
    collab.validate_schema_value(payload.script_schema)
    slug = _script_slug(payload.name)
    sp = (SCRIPTS_DIR / f"{slug}-script.json").resolve()
    try:
        sp.relative_to(SCRIPTS_DIR.resolve())
    except ValueError:
        raise HTTPException(400, "name resolves outside scripts dir") from None
    if payload.source_video:
        _safe(payload.source_video, MEDIA_ROOTS)
    if payload.project_dir:
        _safe(payload.project_dir, OUTPUT_ROOTS)
    source_video = payload.source_video or ""
    project_raw = payload.project_dir or _default_project_dir(PROJECTS_DIR, sp)
    project_dir = str(_safe(project_raw, OUTPUT_ROOTS))

    meta_in = dict(payload.meta or {})
    meta_in["audio"] = audio_settings.normalize_audio(meta_in.get("audio"))
    meta = _prepare_meta(meta_in, source_video, project_dir)

    def transform(current):
        if sp.is_file():
            raise _ScriptExistsError(sp)
        return meta, [], {}

    try:
        out = _commit_script(sp, meta, [], 0, "human", transform=transform)
    except _ScriptExistsError as exc:
        return JSONResponse(status_code=409, content={
            "ok": False, "error": "exists", "script_path": str(exc.script_path),
            "hint": "同じ名前の台本が既にあります",
        })
    if isinstance(out, dict):
        out = {**out, "ok": True, "script_path": str(sp), "project_dir": project_dir,
               "source_video": source_video, "revision": collab.revision_of(_load(sp)), "lines": 0}
    return out


@app.post("/api/save")
def save(payload: SavePayload):
    collab.validate_schema_value(payload.script_schema)
    sp = _safe(payload.script_path, PROJECT_ROOTS)
    # プロジェクト = 台本 + 元動画 + 作業ディレクトリ（FR-P1）。クライアントが meta に持ってこなくても
    # 保存リクエストの値を台本 JSON の meta に必ず書き込む（既存 meta の他キーは保持）
    meta = _prepare_meta(payload.meta, payload.source_video, payload.project_dir)
    return _commit_script(sp, meta, payload.lines, payload.base_revision, payload.by or "human")


@app.post("/api/add_lines")
def add_lines(payload: EditLinesPayload):
    """行を追加して 1 回の保存として確定する（id 自動採番・at 昇順挿入・origin/履歴/バックアップは既存保存と同一）。"""
    collab.validate_schema_value(payload.script_schema)
    sp = _safe(payload.script_path, PROJECT_ROOTS)
    if payload.project_dir is not None:
        _safe(payload.project_dir, OUTPUT_ROOTS)
    if payload.source_video is not None:
        _safe(payload.source_video, MEDIA_ROOTS)
    if not payload.lines:
        raise HTTPException(400, "lines must not be empty")

    def transform(current):
        norm = collab.normalize_script(current)["lines"]
        try:
            merged, added = collab.add_new_lines(norm, payload.lines)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
        meta = _prepare_meta(current.get("meta"), payload.source_video, payload.project_dir)
        info = {
            "added": [{"id": l["id"], "at": l["at"], "text": l["text"]} for l in added],
            "added_ids": [l["id"] for l in added],
            "added_count": len(added),
        }
        return meta, merged, info

    return _commit_script(sp, {}, [], payload.base_revision, payload.by or "human", transform=transform)


@app.post("/api/replace_block")
def replace_block(payload: ReplaceBlockPayload):
    """start <= at < end の未ロック行を削除し、lines を追加して 1 回の保存として確定する。

    locked の行は範囲内でも残し skipped_locked_ids / skipped_locked_count で返す。
    """
    sp = _safe(payload.script_path, PROJECT_ROOTS)
    if payload.project_dir is not None:
        _safe(payload.project_dir, OUTPUT_ROOTS)
    if payload.source_video is not None:
        _safe(payload.source_video, MEDIA_ROOTS)
    collab.validate_schema_value(payload.script_schema)
    if float(payload.end) < float(payload.start):
        raise HTTPException(400, "end must be >= start")

    def transform(current):
        norm = collab.normalize_script(current)["lines"]
        try:
            merged, added, removed, skipped = collab.replace_block_lines(
                norm, float(payload.start), float(payload.end), payload.lines
            )
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
        meta = _prepare_meta(current.get("meta"), payload.source_video, payload.project_dir)
        info = {
            "removed_ids": removed,
            "removed_count": len(removed),
            "added": [{"id": l["id"], "at": l["at"], "text": l["text"]} for l in added],
            "added_ids": [l["id"] for l in added],
            "added_count": len(added),
            "skipped_locked_ids": skipped,
            "skipped_locked_count": len(skipped),
        }
        return meta, merged, info

    return _commit_script(sp, {}, [], payload.base_revision, payload.by or "human", transform=transform)


# ---------------------------------------------------------------- TTS（音声プロバイダ・声設定）


def _tts_provider_for_request(payload: dict) -> dict:
    """preview/test 用に、リクエストの未保存プロバイダ（または保存済み/テンプレート）を解決する。"""
    raw_p = payload.get("provider")
    if isinstance(raw_p, dict):
        return raw_p
    pid = str(payload.get("providerId") or "").strip()
    if not pid:
        raise HTTPException(400, "provider または providerId が必要です")
    if pid not in tts_registry.TEMPLATES:
        raise HTTPException(400, f"不明なプロバイダIDです: {pid}")
    store = tts_registry.load_store()
    saved = store["providers"].get(pid)
    tpl = tts_registry.TEMPLATES[pid]
    if tpl.get("coming_soon"):
        return {**tpl}
    return {**tpl, **(saved or {})}


@app.get("/api/tts/providers")
def tts_providers_get() -> dict:
    """音声プロバイダ登録簿（秘密値なし。認証は環境変数名のみ）。"""
    return tts_registry.list_providers()


@app.post("/api/tts/providers")
def tts_providers_post(payload: dict = Body(...)) -> dict:
    try:
        return tts_registry.save_providers(payload)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


@app.post("/api/tts/start")
def tts_start(payload: dict = Body(...)) -> dict:
    """オンデマンド起動を非同期で開始する（即時返却）。進捗は GET /api/tts/providers で確認する。"""
    if isinstance(payload.get("provider"), dict):
        provider = payload["provider"]
    elif payload.get("providerId"):
        provider = _tts_provider_for_request(payload)
    else:
        provider = payload
    if not isinstance(provider, dict):
        raise HTTPException(400, "provider が必要です")
    return tts_registry.start_provider(provider)


@app.post("/api/tts/test")
def tts_test(payload: dict = Body(...)) -> dict:
    """未保存の入力でも実行できる接続テスト（合成はしない・起動は待たない）。"""
    if isinstance(payload.get("provider"), dict):
        provider = payload["provider"]
    elif payload.get("providerId"):
        provider = _tts_provider_for_request(payload)
    else:
        provider = payload
    if not isinstance(provider, dict):
        raise HTTPException(400, "provider が必要です")
    return tts_registry.test_provider(provider)


@app.get("/api/tts/voices")
def tts_voices(
    providerId: str | None = None,
    kind: str | None = None,
    base_url: str | None = None,
    model: str | None = None,
    api_key_env: str | None = None,
) -> dict:
    """声一覧（対応プロバイダのみ。未保存の入力でも取得可）。"""
    pid = str(providerId or "").strip()
    if not pid and kind:
        pid = kind
    if not pid or pid not in tts_registry.TEMPLATES:
        raise HTTPException(400, "providerId が不正です")
    tpl = tts_registry.TEMPLATES[pid]
    if tpl.get("coming_soon"):
        return {"ok": False, "supported": False, "voices": [], "providerId": pid, "state": "unsupported", "message": "VOICEVOX は今後対応予定です"}
    store = tts_registry.load_store()
    cfg = {**tpl, **(store["providers"].get(pid) or {})}
    for key, val in (("base_url", base_url), ("model", model), ("api_key_env", api_key_env)):
        if val is not None and str(val).strip() != "":
            cfg[key] = val
    return tts_registry.list_voices(cfg)


@app.post("/api/tts/preview")
def tts_preview(payload: dict = Body(...), format: str = Query("audio")):
    """短い固定例文で試聴音声を合成する。既存の台本・lines/・字幕は変更しない。

    既定は WAV バイナリ（audio/wav）。``?format=json`` は ``{ok, mime, audio_base64}`` を返す
    （ゲートウェイの JSON 中継・ui の data URL 再生用）。
    """
    provider = _tts_provider_for_request(payload)
    tts_meta = payload.get("tts") if isinstance(payload.get("tts"), dict) else {}
    try:
        audio = tts_registry.preview(provider, tts_meta)
    except tts_registry.TtsError as exc:
        if format == "json":
            return JSONResponse(status_code=200, content=exc.as_dict())
        return JSONResponse(status_code=502, content=exc.as_dict())
    except ValueError as exc:
        if format == "json":
            return JSONResponse(status_code=200, content={"ok": False, "state": "invalid_config", "message": str(exc)})
        return JSONResponse(status_code=400, content={"ok": False, "state": "invalid_config", "message": str(exc)})
    if format == "json":
        import base64 as _b64
        return {"ok": True, "mime": "audio/wav", "audio_base64": _b64.b64encode(audio).decode("ascii"), "bytes": len(audio)}
    return Response(content=audio, media_type="audio/wav")


@app.post("/api/synth_lines")
def synth_lines(payload: SynthPayload) -> dict:
    """未生成（テキスト/TTS設定不一致を含む）の行音声をバックグラウンドで順次生成開始。"""
    sp = _safe(payload.script_path, PROJECT_ROOTS)
    pd = _safe(payload.project_dir, OUTPUT_ROOTS)
    if not sp.is_file():
        raise HTTPException(404, "no such script")
    res = synth_worker.manager.start(pd, str(sp), force=bool(payload.force))
    return {"ok": True, **res}


@app.get("/api/synth_status")
def synth_status(project_dir: str = Query(...)) -> dict:
    pd = _safe(project_dir, OUTPUT_ROOTS)
    return synth_worker.manager.get_status(pd)


def _auto_synth_enabled() -> bool:
    raw = os.environ.get("CUTLINE_AUTO_SYNTH", "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def _auto_kick_synth(sp: Path, project_dir: str | Path | None = None) -> None:
    if not _auto_synth_enabled():
        return
    try:
        if not sp.is_file():
            return
        script = collab.normalize_script(_load(sp))
        meta = script.get("meta") if isinstance(script.get("meta"), dict) else {}
        pd_raw = str(project_dir or meta.get("project_dir") or "")
        if not pd_raw:
            return
        pd = _safe(pd_raw, OUTPUT_ROOTS)
        ready = project_files.line_audio_ready(pd, script)
        if all(ready):
            return
        synth_worker.manager.start(pd, str(sp))
    except Exception:  # noqa: BLE001 — 保存自体は成功させる（生成は後から再試行可能）
        pass


@app.post("/api/render")
def render(payload: RenderPayload) -> dict:
    sp = _safe(payload.script_path, PROJECT_ROOTS)
    pd = _safe(payload.project_dir, OUTPUT_ROOTS)
    sv = _safe(payload.source_video, MEDIA_ROOTS)
    script = _load(sp)
    audio = audio_settings.resolve_audio(script.get("meta"), {"game_volume": payload.game_volume})
    _check_bgm(audio["bgm"]["path"])
    job_id = uuid.uuid4().hex[:12]
    pd.mkdir(parents=True, exist_ok=True)
    out = pd / payload.out_name
    cmd = [RENDER_PY, str(MAKE_LONGFORM), str(sv), str(sp),
           "--out", str(out), "--outdir", str(pd),
           "--start", str(payload.start),
           "--game-volume", str(audio["game_volume"]),
           "--voice-db", str(audio["voice_db"]),
           "--ducking" if audio["ducking"] else "--no-ducking",
           "--burn"]
    if audio["bgm"]["path"]:
        cmd += ["--bgm", audio["bgm"]["path"], "--bgm-volume", str(audio["bgm"]["volume"]),
                "--bgm-loop" if audio["bgm"]["loop"] else "--no-bgm-loop",
                "--bgm-fade-in", str(audio["bgm"]["fade_in"]),
                "--bgm-fade-out", str(audio["bgm"]["fade_out"])]
    else:
        cmd += ["--bgm", ""]
    if payload.length:
        cmd += ["--length", str(payload.length)]
    if payload.mix_only:
        cmd += ["--mix-only"]
    log = pd / f"render-{job_id}.log"
    fh = log.open("w", encoding="utf-8")
    proc = subprocess.Popen(cmd, stdout=fh, stderr=subprocess.STDOUT, cwd=str(ROOT))
    JOBS[job_id] = {"proc": proc, "log": log, "out": out, "started": time.time()}
    return {"job_id": job_id, "out": str(out), "log": str(log)}


@app.get("/api/job/{job_id}")
def job(job_id: str) -> dict:
    j = JOBS.get(job_id)
    if not j:
        raise HTTPException(404, "unknown job")
    code = j["proc"].poll()
    tail = j["log"].read_text(encoding="utf-8", errors="replace")[-1500:] if j["log"].is_file() else ""
    return {
        "job_id": job_id,
        "status": "running" if code is None else ("ok" if code == 0 else f"failed({code})"),
        "out": str(j["out"]),
        "out_exists": j["out"].is_file(),
        "elapsed": round(time.time() - j["started"], 1),
        "tail": tail,
        "url": f"/rendered?path={j['out']}",
    }


@app.get("/rendered")
def rendered(path: str = Query(...)) -> FileResponse:
    p = _safe(path, OUTPUT_ROOTS)
    if not p.is_file():
        raise HTTPException(404, "no output yet")
    return FileResponse(p, media_type="video/mp4")


@app.get("/api/health")
def health() -> JSONResponse:
    return JSONResponse({
        "ok": True,
        "root": str(ROOT),
        "data_dir": str(DATA_DIR),
        "projects_dir": str(PROJECTS_DIR),
        "scripts_dir": str(SCRIPTS_DIR),
        "media_roots": [str(m) for m in MEDIA_ROOTS],
        "project_roots": [str(m) for m in PROJECT_ROOTS],
    })


if __name__ == "__main__":
    import uvicorn

    host = os.getenv("EDITOR_HOST", "127.0.0.1")
    port = int(os.getenv("EDITOR_PORT", "8770"))
    uvicorn.run(app, host=host, port=port)
