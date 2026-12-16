"""字幕位置・文言をGUIで編集して再レンダリングするローカルWebアプリ。

サーバー上でホストし、tailnet 経由で手元のPCから開く想定。
- 動画の上に台本の行を重ねて表示し、ドラッグで位置を決める
- 行の文言・開始時刻・サイズ・色を編集してJSONに保存
- 保存した内容で ffmpeg（ASS焼き込み）を再実行

パスは許可したルート配下のみ（既定: /mnt/insight-capture と プロジェクト直下）。
"""
from __future__ import annotations

import fcntl
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:  # audio_settings はリポジトリ直下のモジュール
    sys.path.insert(0, str(ROOT))

try:  # `python editor/app.py` で直接起動したときは editor/ が sys.path に入る
    from . import cutline_collab as collab
    from . import project_files
except ImportError:
    import cutline_collab as collab
    import project_files

import audio_settings

STATIC = Path(__file__).resolve().parent / "static"
VENV_PY = ROOT / ".venv" / "bin" / "python"
MEDIA_ROOTS = [Path("/mnt/insight-capture"), ROOT]
PROJECT_ROOTS = [ROOT / "scripts", ROOT / "projects"]
AUDIO_ROOTS = [ROOT / "bgm", ROOT / "music", Path("/mnt/insight-capture")]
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

app = FastAPI(title="Commentary Editor")
app.mount("/static", StaticFiles(directory=str(STATIC)), name="static")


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
    return json.loads(script_path.read_text(encoding="utf-8"))


class SavePayload(BaseModel):
    script_path: str
    project_dir: str
    source_video: str
    meta: dict
    lines: list[dict]
    # 楽観ロック用: この保存が前提にした revision（無ければチェックしない = 旧クライアント互換）
    base_revision: int | None = None
    # 変更者: "human"（既定）/ "tool:cutline_update_line" / "model:..."。履歴と origin に記録する
    by: str | None = None


class RenderPayload(BaseModel):
    script_path: str
    project_dir: str
    source_video: str
    start: float = 0.0
    length: float | None = None
    game_volume: float | None = None  # 明示指定があれば meta.audio.game_volume より優先
    mix_only: bool = False
    out_name: str = "render.mp4"


@app.get("/", response_class=HTMLResponse)
def index() -> HTMLResponse:
    return HTMLResponse((STATIC / "index.html").read_text(encoding="utf-8"))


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
        for p in sorted(root.rglob("*.json")):
            if p.name.endswith("-script.json") or p.name.startswith("script"):
                scripts.append({"path": str(p), "name": p.name})
    # 動画は新しい順に全件返す（切り出すと目的の動画が選べなくなる）
    return {"media": media, "scripts": scripts}


@app.get("/api/project")
def project(script_path: str = Query(...), project_dir: str = Query(...),
            source_video: str = Query(...)) -> dict:
    sp = _safe(script_path, PROJECT_ROOTS)
    pd = _safe(project_dir, [ROOT, Path("/home/takapi-s/.hermes")])
    sv = _safe(source_video, MEDIA_ROOTS)
    script = collab.normalize_script(_load(sp))
    durations = _line_durations(pd, script)
    peaks = project_files.line_peaks(pd, script)
    size = _probe_size(sv)
    lines = []
    for i, line in enumerate(script["lines"]):
        lines.append({**line, "dur": round(durations[i], 3)})
    return {
        "script": {"meta": script.get("meta", {}), "lines": lines},
        "revision": script["revision"],
        "durations": [round(d, 3) for d in durations],
        "peaks": peaks,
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
def line_audio(project_dir: str = Query(...), index: int = Query(...)) -> FileResponse:
    """その行の音声 wav（lines/NNN-*.wav）を返す。無ければ404。"""
    pd = _safe(project_dir, [ROOT, Path("/home/takapi-s/.hermes")])
    p = project_files.line_audio_path(pd, index)
    if p is None or not p.is_file():
        raise HTTPException(404, f"no audio for line {index}")
    return FileResponse(p, media_type="audio/wav")


@app.get("/api/audio_files")
def audio_files() -> dict:
    """BGM候補（ROOT/bgm, ROOT/music, /mnt/insight-capture の直下）。"""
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


@app.post("/api/save")
def save(payload: SavePayload):
    sp = _safe(payload.script_path, PROJECT_ROOTS)
    meta = dict(payload.meta or {})
    if "audio" in meta:
        meta["audio"] = audio_settings.normalize_audio(meta.get("audio"))
        _check_bgm(meta["audio"]["bgm"]["path"])
    hp = collab.history_path(sp)
    # 同一台本の同時保存はここで直列化する（load→apply_save→書き込み→履歴追記を排他）。
    with _save_critical_section(sp):
        current = _load(sp) if sp.is_file() else {"meta": {}, "lines": [], "revision": 0}
        try:
            script, entry = collab.apply_save(
                current,
                {"meta": meta, "lines": payload.lines},
                by=payload.by or "human",
                base_revision=payload.base_revision,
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
            # 変更なし（revision は増やさない）
            return {"ok": True, "saved": str(sp), "unchanged": True, "lines": len(script["lines"]),
                    "revision": script["revision"], "changed": 0}
        backup = sp.parent / f"{sp.stem}.bak-{time.strftime('%Y%m%d-%H%M%S')}{sp.suffix}"
        if sp.is_file():
            shutil.copy2(sp, backup)
        _atomic_write(sp, json.dumps(script, ensure_ascii=False, indent=2) + "\n")
        collab.append_history(hp, entry)
        return {"ok": True, "saved": str(sp), "lines": len(script["lines"]), "revision": script["revision"],
                "changed": len(entry["changes"]), "by": entry["by"], "at": entry["at"]}


@app.post("/api/render")
def render(payload: RenderPayload) -> dict:
    sp = _safe(payload.script_path, PROJECT_ROOTS)
    pd = _safe(payload.project_dir, [ROOT, Path("/home/takapi-s/.hermes")])
    sv = _safe(payload.source_video, MEDIA_ROOTS)
    script = _load(sp)
    audio = audio_settings.resolve_audio(script.get("meta"), {"game_volume": payload.game_volume})
    _check_bgm(audio["bgm"]["path"])
    job_id = uuid.uuid4().hex[:12]
    out = pd / payload.out_name
    cmd = [str(VENV_PY), str(ROOT / "make_longform.py"), str(sv), str(sp),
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
    p = _safe(path, [ROOT, Path("/home/takapi-s/.hermes")])
    if not p.is_file():
        raise HTTPException(404, "no output yet")
    return FileResponse(p, media_type="video/mp4")


@app.get("/api/health")
def health() -> JSONResponse:
    return JSONResponse({"ok": True, "root": str(ROOT), "media_roots": [str(m) for m in MEDIA_ROOTS]})


if __name__ == "__main__":
    import uvicorn

    host = os.getenv("EDITOR_HOST", "127.0.0.1")
    port = int(os.getenv("EDITOR_PORT", "8770"))
    uvicorn.run(app, host=host, port=port)
