"""Cutline — Hermes ゲートウェイ内バックエンド（/api/plugins/cutline）。

Cutline（動画編集プラグイン）のバックエンド。エディタサーバー（同梱 ``server/app.py``、
既定 ``http://127.0.0.1:8770``）への中継役と、未起動時の自動起動を行う:
- JSON API: デスクトップ UI の ``ctx.rest('/…')`` から呼ばれ、エディタサーバーへ素通しする
- バイナリ: 動画・行音声・BGM 試聴・レンダー結果をストリーミング中継する（Range 対応）
- 自動起動: ``CUTLINE_EDITOR_BASE`` がループバックで未起動なら ``server/app.py`` を
  ``CUTLINE_EDITOR_PYTHON``（既定 ``sys.executable``）で detached 起動し、``/api/health`` を待つ。
  ``CUTLINE_EDITOR_AUTOSTART=0`` で無効。多重起動は health 確認＋flock＋pid ファイルで防止。
  既に systemd 等でエディタが生きている場合はそれをそのまま使う。
- 落ちていて起動もできない場合は 503 + 分かりやすい JSON を返す

環境変数（すべて任意）:
- ``CUTLINE_EDITOR_BASE`` (既定 ``http://127.0.0.1:8770``)
- ``CUTLINE_MEDIA_BASE``（未設定時は「そのリクエストのゲートウェイ自身の plugins API ベース」
  ``<base_url>/api/plugins/cutline``）。UI の ``<video>/<audio>`` が読む URL で、同じオリジンの
  ``/api/plugins/cutline/{media,line_audio,bgm_audio,rendered}`` 中継（Range 透過）にそのまま繋がる。
  別値（エディタ直 URL 等）を opt-in したい場合だけ設定する。
- ``CUTLINE_DATA_DIR`` (既定 ``~/.hermes/cutline``): scripts/ projects/ logs/ を自動作成。
  自動起動時はこの値から ``CUTLINE_PROJECTS_DIR`` / ``CUTLINE_PROJECT_ROOTS`` /
  ``CUTLINE_MEDIA_ROOTS`` / ``CUTLINE_AUDIO_ROOTS`` / ``CUTLINE_MEDIA_BASE`` の既定値を導出して
  子プロセスへ渡す（明示環境変数は上書きしない）
- ``CUTLINE_PROJECTS_DIR`` (既定 ``<DATA_DIR>/projects``)
- ``CUTLINE_MEDIA_ROOTS`` / ``CUTLINE_PROJECT_ROOTS`` / ``CUTLINE_AUDIO_ROOTS``: 追加ルート（os.pathsep 区切り）
- ``CUTLINE_EDITOR_PYTHON`` (既定 ``sys.executable``) / ``CUTLINE_EDITOR_AUTOSTART`` (既定 1)
- ``CUTLINE_EDITOR_START_TIMEOUT`` (既定 20 秒) / ``CUTLINE_EDITOR_TIMEOUT`` (プロキシ timeout 秒、既定 90)
"""
from __future__ import annotations

import asyncio
import fcntl
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Query, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in ("0", "false", "no", "off")


router = APIRouter()

EDITOR_BASE = os.environ.get("CUTLINE_EDITOR_BASE", "http://127.0.0.1:8770").rstrip("/")
DATA_DIR = Path(os.environ.get("CUTLINE_DATA_DIR") or (Path.home() / ".hermes" / "cutline")).expanduser()
PROJECTS_DIR = Path(os.environ.get("CUTLINE_PROJECTS_DIR") or (DATA_DIR / "projects")).expanduser()


def _media_base_override() -> str:
    """CUTLINE_MEDIA_BASE（env）→ <DATA_DIR>/media_base ファイル → 空（/info はリクエスト由来の
    ゲートウェイ plugins API ベースを既定に使う）。

    ゲートウェイの HTTP リスナーがループバックのみで、リモートデスクトップがトンネル経由で
    繋いでいる構成では、リクエスト由来のベースはデスクトップから直接届かない。デスクトップから
    届くエディタ URL（例: http://<tailnet-ip>:8770）をこのファイルに 1 行で書けば上書きできる。
    """
    v = os.environ.get("CUTLINE_MEDIA_BASE") or ""
    if not v.strip():
        f = DATA_DIR / "media_base"
        try:
            if f.is_file():
                v = f.read_text(encoding="utf-8").strip()
        except OSError:
            v = ""
    return v.strip().rstrip("/")


MEDIA_BASE = _media_base_override()
SCRATCH_DIR = str(DATA_DIR)
TIMEOUT = float(os.environ.get("CUTLINE_EDITOR_TIMEOUT", "90"))
AUTOSTART = _env_bool("CUTLINE_EDITOR_AUTOSTART", True)
START_TIMEOUT = float(os.environ.get("CUTLINE_EDITOR_START_TIMEOUT", "20"))
EDITOR_PYTHON = os.environ.get("CUTLINE_EDITOR_PYTHON") or sys.executable
PLUGIN_ROOT = Path(__file__).resolve().parent.parent
SERVER_DIR = PLUGIN_ROOT / "server"
APP_PY = SERVER_DIR / "app.py"
VERSION = "0.2.0"

_JOB_RE = re.compile(r"^[0-9a-f]{4,32}$")
_STREAM_CHUNK = 64 * 1024

_START_LOCK = threading.Lock()
_START_STATE: dict[str, Any] = {"error": "", "pid": None, "at": 0.0}


# ---------------------------------------------------------------- editor autostart


def _loopback_editor_base() -> bool:
    """EDITOR_BASE がこのホストのループバックを指すか（自動起動してよいか）。"""
    try:
        u = urlsplit(EDITOR_BASE)
    except ValueError:
        return False
    host = (u.hostname or "").lower()
    return u.scheme == "http" and host in ("127.0.0.1", "localhost", "::1")


def _editor_port() -> int:
    try:
        return urlsplit(EDITOR_BASE).port or 8770
    except ValueError:
        return 8770


def _ping_sync(timeout: float = 1.0) -> bool:
    try:
        import urllib.request

        with urllib.request.urlopen(f"{EDITOR_BASE}/api/health", timeout=timeout) as resp:
            return resp.status == 200
    except Exception:  # noqa: BLE001
        return False


async def _ping(timeout: float = 1.5) -> bool:
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            r = await client.get(f"{EDITOR_BASE}/api/health")
            return r.status_code == 200
    except Exception:  # noqa: BLE001
        return False


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _read_pid(path: Path) -> int | None:
    try:
        return int(path.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def _editor_env() -> dict[str, str]:
    """エディタ自動起動に渡す自己完結した env を作る。

    CUTLINE_DATA_DIR（既定 ~/.hermes/cutline）から既定値を導出し、既に明示されている
    CUTLINE_* 環境変数は上書きしない（os.environ.copy() の値を尊重する）。
    エディタ側 server/app.py の既定 allowlist（DATA_DIR 配下の scripts/・projects/）と整合させる。
    """
    data_dir = DATA_DIR.expanduser()
    projects_dir = PROJECTS_DIR.expanduser()
    scripts_dir = data_dir / "scripts"
    port = _editor_port()
    env = os.environ.copy()
    env["EDITOR_HOST"] = "127.0.0.1"
    env["EDITOR_PORT"] = str(port)
    env["CUTLINE_DATA_DIR"] = str(data_dir)
    env["CUTLINE_PROJECTS_DIR"] = str(projects_dir)
    # 明示 env が無い/空のときだけ DATA_DIR から既定値を導出する
    roots: list[str] = []
    for p in (data_dir, scripts_dir, projects_dir):
        sp = str(p)
        if sp not in roots:
            roots.append(sp)
    defaults = {
        "CUTLINE_PROJECT_ROOTS": os.pathsep.join(roots),
        "CUTLINE_MEDIA_ROOTS": str(data_dir),
        "CUTLINE_AUDIO_ROOTS": os.pathsep.join([str(data_dir / "bgm"), str(data_dir / "music")]),
        "CUTLINE_MEDIA_BASE": f"http://127.0.0.1:{port}",
    }
    for key, value in defaults.items():
        if not env.get(key):
            env[key] = value
    env["PYTHONPATH"] = str(SERVER_DIR) + (
        os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
    )
    return env


def _port_listening(port: int, timeout: float = 0.25) -> bool:
    """EDITOR_BASE のループバックホスト:port が既に listen しているか（healthy とは限らない）。"""
    import socket

    try:
        host = urlsplit(EDITOR_BASE).hostname or "127.0.0.1"
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _spawn_editor(env: dict[str, str]) -> subprocess.Popen:
    log_dir = DATA_DIR / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_fh = (log_dir / "editor.log").open("a", encoding="utf-8")
    try:
        log_fh.write(f"\n[{time.strftime('%Y-%m-%d %H:%M:%S')}] autostart: {EDITOR_PYTHON} {APP_PY} (port {_editor_port()})\n")
        log_fh.flush()
        return subprocess.Popen(
            [EDITOR_PYTHON, str(APP_PY)],
            cwd=str(SERVER_DIR),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )
    finally:
        log_fh.close()


def _launch_if_needed() -> None:
    """（同期・排他）エディタが生きていなければ 1 回だけ起動する。二重起動は flock/pid/health で防ぐ。"""
    global _START_STATE
    data_dir = DATA_DIR
    pid_path = data_dir / "editor.pid"
    lock_path = data_dir / "editor.autostart.lock"
    with _START_LOCK:
        try:
            data_dir.mkdir(parents=True, exist_ok=True)
            lock_fh = lock_path.open("a+")
        except OSError as exc:
            _START_STATE = {"error": f"data dir unusable: {exc}", "pid": None, "at": time.time()}
            return
        try:
            try:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                # 別プロセス／別リクエストが起動中。health 待ちに任せて spawn しない
                return
            try:
                if _ping_sync(0.8):
                    return
                pid = _read_pid(pid_path)
                if pid and _pid_alive(pid):
                    # 生きたプロセスが起動中かもしれない（health 待ちへ）
                    _START_STATE = {"error": "editor process is starting", "pid": pid, "at": time.time()}
                    return
                if not APP_PY.is_file():
                    _START_STATE = {"error": f"bundled editor not found: {APP_PY}", "pid": None, "at": time.time()}
                    return
                port = _editor_port()
                if _port_listening(port):
                    # 別プロセス（systemd / 起動中の editor 等）が既にポートを掴んでいる。
                    # 二重起動・bind 競合を避け、ensure_editor の health 待ちに任せる。
                    _START_STATE = {
                        "error": f"editor port {port} is already in use; waiting for the existing editor",
                        "pid": _read_pid(pid_path),
                        "at": time.time(),
                    }
                    return
                env = _editor_env()
                proc = _spawn_editor(env)
                try:
                    pid_path.write_text(f"{proc.pid}\n", encoding="utf-8")
                except OSError:
                    pass
                _START_STATE = {"error": "", "pid": proc.pid, "at": time.time()}
            except Exception as exc:  # noqa: BLE001
                _START_STATE = {"error": f"spawn failed: {exc}", "pid": None, "at": time.time()}
            finally:
                try:
                    fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
                except OSError:
                    pass
        finally:
            lock_fh.close()


async def ensure_editor() -> tuple[bool, str]:
    """エディタに到達できることを保証する。必要なら自動起動して health を待つ。

    戻り値: ``(ok, detail)``。ok=False の detail は 503 の detail に載せる理由。
    """
    if await _ping():
        return True, ""
    if not AUTOSTART:
        return False, "editor_unreachable (autostart disabled by CUTLINE_EDITOR_AUTOSTART=0)"
    if not _loopback_editor_base():
        return False, f"editor_unreachable ({EDITOR_BASE} is not a local loopback editor; autostart skipped)"
    await asyncio.to_thread(_launch_if_needed)
    deadline = time.monotonic() + max(0.2, START_TIMEOUT)
    while time.monotonic() < deadline:
        if await _ping(1.0):
            return True, ""
        await asyncio.sleep(0.15)
    err = str(_START_STATE.get("error") or "")
    log_path = DATA_DIR / "logs" / "editor.log"
    return False, (
        "editor autostart failed"
        + (f": {err}" if err else ": health check timed out")
        + f" (log: {log_path})"
    )


def _reset_start_state() -> None:
    """テスト用: 起動状態の記録をクリアする。"""
    _START_STATE.update({"error": "", "pid": None, "at": 0.0})


async def _ready() -> JSONResponse | None:
    """プロキシ前の共通ガード。エディタが使えなければ 503 JSON を返す。"""
    ok, detail = await ensure_editor()
    if ok:
        return None
    return _down(detail)


# ---------------------------------------------------------------- error payloads


def _down(reason: Any) -> JSONResponse:
    return JSONResponse(
        status_code=503,
        content={
            "error": "editor_unreachable",
            "message": "Cutline のエディタサーバーに接続できません（自動起動に失敗した場合はログを確認してください）",
            "editor_base": EDITOR_BASE,
            "detail": str(reason)[:300],
            "log": str(DATA_DIR / "logs" / "editor.log"),
        },
    )


def _upstream_error(status: int, detail: Any) -> JSONResponse:
    code = status if status in (400, 403, 404, 409, 422) else 502
    if status == 409:
        # 楽観ロック（revision_conflict）／行ロック（locked）の本体をそのまま UI に返す
        body = dict(detail) if isinstance(detail, dict) else {"detail": detail}
        body.setdefault("error", "editor_error")
        return JSONResponse(status_code=409, content=body)
    return JSONResponse(
        status_code=code,
        content={"error": "editor_error", "status": status, "detail": detail},
    )


async def _proxy_json(method: str, path: str, params: dict | None = None, body: dict | None = None, *, timeout: float | None = None) -> JSONResponse:
    if (err := await _ready()) is not None:
        return err
    url = f"{EDITOR_BASE}{path}"
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT if timeout is None else timeout) as client:
            resp = await client.request(method, url, params=params, json=body)
    except httpx.HTTPError as exc:
        return _down(exc)
    ctype = resp.headers.get("content-type", "")
    if "json" in ctype:
        payload = resp.json()
    else:
        payload = {"message": resp.text[:500]}
    if resp.status_code >= 400:
        return _upstream_error(resp.status_code, payload)
    return JSONResponse(status_code=200, content=payload)


async def _proxy_stream(request: Request, path: str, params: dict) -> Any:
    if (err := await _ready()) is not None:
        return err
    url = f"{EDITOR_BASE}{path}"
    headers = {}
    rng = request.headers.get("range")
    if rng:
        headers["range"] = rng
    client = httpx.AsyncClient(timeout=None)
    try:
        req = client.build_request("GET", url, params=params, headers=headers)
        resp = await client.send(req, stream=True)
    except httpx.HTTPError as exc:
        await client.aclose()
        return _down(exc)
    if resp.status_code >= 400:
        detail = (await resp.aread()).decode("utf-8", "replace")[:300]
        await resp.aclose()
        await client.aclose()
        return _upstream_error(resp.status_code, detail)

    forward: dict[str, str] = {}
    for name in ("content-length", "content-range", "accept-ranges", "etag", "last-modified"):
        value = resp.headers.get(name)
        if value:
            forward[name] = value

    async def stream():
        try:
            async for chunk in resp.aiter_bytes(_STREAM_CHUNK):
                yield chunk
        finally:
            await resp.aclose()
            await client.aclose()

    return StreamingResponse(
        stream(),
        status_code=resp.status_code,
        media_type=resp.headers.get("content-type", "application/octet-stream"),
        headers=forward,
    )


# ---------------------------------------------------------------- meta


@router.get("/info")
async def info(request: Request) -> dict:
    """デスクトップ UI が使う接続情報。エディタが未起動ならここで自動起動を試みる。

    media_base の既定は「このリクエストが来たゲートウェイ自身の plugins API ベース」
    （<base_url>/api/plugins/cutline）。これでリモートデスクトップ（別ホスト）でも
    同じオリジンの /api/plugins/cutline/{media,line_audio,bgm_audio,rendered} 中継に届く。
    CUTLINE_MEDIA_BASE があれば従来どおりそれを優先（エディタ直参照の opt-in）。
    """
    ok, detail = await ensure_editor()
    # 優先順位: CUTLINE_MEDIA_BASE(env) → <DATA_DIR>/media_base ファイル → リクエスト由来の plugins API ベース
    media_base = (
        MEDIA_BASE
        or _media_base_override()
        or (str(request.base_url).rstrip("/") + "/api/plugins/cutline")
    )
    return {
        "version": VERSION,
        "editor_base": EDITOR_BASE,
        "media_base": media_base,
        "data_dir": str(DATA_DIR),
        "projects_dir": str(PROJECTS_DIR),
        "scratch_dir": SCRATCH_DIR,
        "reachable": ok,
        "detail": detail,
        "autostart": bool(AUTOSTART),
    }


# ---------------------------------------------------------------- JSON proxy


@router.get("/projects")
async def projects() -> JSONResponse:
    return await _proxy_json("GET", "/api/projects")


def _render_stale(script_path: str, project_dir: str) -> bool:
    """台本が最後の render.mp4 より新しい（または render.mp4 未生成）なら True。判定不能なら False。"""
    try:
        script_m = os.path.getmtime(script_path)
        out = os.path.join(project_dir, "render.mp4")
        if not os.path.exists(out):
            return True
        return os.path.getmtime(out) < script_m
    except OSError:
        return False


@router.get("/project")
async def project(
    script_path: str = Query(...),
    project_dir: str = Query(...),
    source_video: str = Query(...),
) -> JSONResponse:
    if (err := await _ready()) is not None:
        return err
    params = {"script_path": script_path, "project_dir": project_dir, "source_video": source_video}
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT) as client:
            resp = await client.get(f"{EDITOR_BASE}/api/project", params=params)
    except httpx.HTTPError as exc:
        return _down(exc)
    ctype = resp.headers.get("content-type", "")
    payload = resp.json() if "json" in ctype else {"message": resp.text[:500]}
    if resp.status_code >= 400:
        return _upstream_error(resp.status_code, payload)
    payload["render_stale"] = _render_stale(script_path, project_dir)
    return JSONResponse(status_code=200, content=payload)


@router.get("/revision")
async def revision(script_path: str = Query(...)) -> JSONResponse:
    """軽量な revision 確認（UI の外部変更ポーリング用）。"""
    return await _proxy_json("GET", "/api/revision", params={"script_path": script_path})


@router.get("/history")
async def history(script_path: str = Query(...), limit: int = Query(20)) -> JSONResponse:
    """直近の変更履歴（誰が・どの revision で・何を変えたか）。"""
    return await _proxy_json("GET", "/api/history", params={"script_path": script_path, "limit": limit})


@router.post("/save")
async def save(request: Request) -> JSONResponse:
    try:
        body = await request.json()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=400, content={"error": "bad_request", "detail": str(exc)[:200]})
    return await _proxy_json("POST", "/api/save", body=body)


@router.post("/new_script")
async def new_script(request: Request) -> JSONResponse:
    """新規台本 JSON 作成（UI の「＋ 新規台本を作成…」）。エディタの /api/new_script へ中継。"""
    try:
        body = await request.json()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=400, content={"error": "bad_request", "detail": str(exc)[:200]})
    return await _proxy_json("POST", "/api/new_script", body=body)


@router.post("/synth_lines")
async def synth_lines(request: Request) -> JSONResponse:
    try:
        body = await request.json()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=400, content={"error": "bad_request", "detail": str(exc)[:200]})
    return await _proxy_json("POST", "/api/synth_lines", body=body)


@router.get("/synth_status")
async def synth_status(project_dir: str = Query(...)) -> JSONResponse:
    return await _proxy_json("GET", "/api/synth_status", params={"project_dir": project_dir})


@router.post("/render")
async def render(request: Request) -> JSONResponse:
    try:
        body = await request.json()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=400, content={"error": "bad_request", "detail": str(exc)[:200]})
    return await _proxy_json("POST", "/api/render", body=body)


@router.get("/job/{job_id}")
async def job(job_id: str) -> JSONResponse:
    if not _JOB_RE.match(job_id):
        return JSONResponse(status_code=400, content={"error": "bad_request", "detail": "invalid job id"})
    return await _proxy_json("GET", f"/api/job/{job_id}")


@router.get("/audio_files")
async def audio_files() -> JSONResponse:
    return await _proxy_json("GET", "/api/audio_files")


# ---------------------------------------------------------------- TTS（音声プロバイダ・声設定）


@router.get("/tts/providers")
async def tts_providers() -> JSONResponse:
    return await _proxy_json("GET", "/api/tts/providers")


@router.post("/tts/providers")
async def tts_providers_save(request: Request) -> JSONResponse:
    try:
        body = await request.json()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=400, content={"error": "bad_request", "detail": str(exc)[:200]})
    return await _proxy_json("POST", "/api/tts/providers", body=body)


@router.post("/tts/start")
async def tts_start(request: Request) -> JSONResponse:
    try:
        body = await request.json()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=400, content={"error": "bad_request", "detail": str(exc)[:200]})
    return await _proxy_json("POST", "/api/tts/start", body=body)


@router.post("/tts/test")
async def tts_test(request: Request) -> JSONResponse:
    try:
        body = await request.json()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=400, content={"error": "bad_request", "detail": str(exc)[:200]})
    return await _proxy_json("POST", "/api/tts/test", body=body)


@router.get("/tts/voices")
async def tts_voices(
    providerId: str = Query(...),
    kind: str | None = None,
    base_url: str | None = None,
    model: str | None = None,
    api_key_env: str | None = None,
) -> JSONResponse:
    params = {"providerId": providerId}
    for k, v in (("kind", kind), ("base_url", base_url), ("model", model), ("api_key_env", api_key_env)):
        if v is not None:
            params[k] = v
    return await _proxy_json("GET", "/api/tts/voices", params=params)


@router.post("/tts/preview")
async def tts_preview(request: Request, format: str = Query("json")) -> Any:
    """試聴合成。既定（format=json）は {ok, mime, audio_base64} を JSON で返す（UI 用）。
    format=audio は WAV バイナリをそのまま中継する。"""
    try:
        body = await request.json()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=400, content={"error": "bad_request", "detail": str(exc)[:200]})
    if format == "audio":
        if (err := await _ready()) is not None:
            return err
        try:
            async with httpx.AsyncClient(timeout=TIMEOUT) as client:
                resp = await client.post(f"{EDITOR_BASE}/api/tts/preview", json=body)
        except httpx.HTTPError as exc:
            return _down(exc)
        if resp.status_code >= 400:
            try:
                payload = resp.json()
            except Exception:  # noqa: BLE001
                payload = resp.text[:300]
            return _upstream_error(resp.status_code, payload)
        return Response(content=resp.content, media_type=resp.headers.get("content-type", "audio/wav"))
    return await _proxy_json("POST", "/api/tts/preview", params={"format": "json"}, body=body)


# ---------------------------------------------------------------- binary proxy


@router.get("/media")
async def media(request: Request, path: str = Query(...)) -> Any:
    return await _proxy_stream(request, "/media", {"path": path})


@router.get("/line_audio")
async def line_audio(request: Request, project_dir: str = Query(...), index: int = Query(...),
                     script_path: str | None = Query(None)) -> Any:
    params = {"project_dir": project_dir, "index": index}
    if script_path:
        params["script_path"] = script_path
    return await _proxy_stream(request, "/api/line_audio", params)


@router.get("/bgm_audio")
async def bgm_audio(request: Request, path: str = Query(...)) -> Any:
    return await _proxy_stream(request, "/api/bgm_audio", {"path": path})


@router.get("/thumb")
async def thumb(request: Request, path: str = Query(...), at: float = Query(5.0)) -> Any:
    """動画サムネイル（エディタの /api/thumb へバイナリ中継）。"""
    return await _proxy_stream(request, "/api/thumb", {"path": path, "at": at})


@router.get("/rendered")
async def rendered(request: Request, path: str = Query(...)) -> Any:
    return await _proxy_stream(request, "/rendered", {"path": path})
