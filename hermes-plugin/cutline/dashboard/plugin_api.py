"""Cutline — Hermes ゲートウェイ内バックエンド（/api/plugins/cutline）。

Cutline（動画ハイライト用の字幕エディタ。本体は editor/app.py、既定 http://127.0.0.1:8770）への中継役。
- JSON API: デスクトップ UI の ``ctx.rest('/…')`` から呼ばれ、エディタサーバーへ素通しする
- バイナリ: 動画・行音声・BGM 試聴・レンダー結果をストリーミング中継する（Range 対応）
- エディタサーバーが落ちていても 503 + 分かりやすい JSON を返す

メディアの既定経路はデスクトップから tailnet のメディアベース
（``MEDIA_BASE``、既定 http://100.77.14.110:8770）を直接参照する。
本モジュールの ``/media`` 等は、直接届かない場合の代替（ゲートウェイ経由）として置いている。
"""
from __future__ import annotations

import os
import re
from typing import Any

import httpx
from fastapi import APIRouter, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse

router = APIRouter()

EDITOR_BASE = os.environ.get("CUTLINE_EDITOR_BASE", "http://127.0.0.1:8770").rstrip("/")
MEDIA_BASE = os.environ.get("CUTLINE_MEDIA_BASE", "http://100.77.14.110:8770").rstrip("/")
SCRATCH_DIR = os.environ.get("CUTLINE_SCRATCH_DIR", "/home/takapi-s/.hermes/profiles/youtube/cache/scratch")
TIMEOUT = float(os.environ.get("CUTLINE_EDITOR_TIMEOUT", "90"))
VERSION = "0.1.0"

_JOB_RE = re.compile(r"^[0-9a-f]{4,32}$")
_STREAM_CHUNK = 64 * 1024


def _down(reason: Any) -> JSONResponse:
    return JSONResponse(
        status_code=503,
        content={
            "error": "editor_unreachable",
            "message": "Cutline のエディタサーバーに接続できません（editor/app.py が動いているか確認してください）",
            "editor_base": EDITOR_BASE,
            "detail": str(reason)[:300],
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


async def _proxy_json(method: str, path: str, params: dict | None = None, body: dict | None = None) -> JSONResponse:
    url = f"{EDITOR_BASE}{path}"
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT) as client:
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
async def info() -> dict:
    """デスクトップ UI が使う接続情報。"""
    reachable = False
    detail = ""
    try:
        async with httpx.AsyncClient(timeout=3.0) as client:
            r = await client.get(f"{EDITOR_BASE}/api/health")
            reachable = r.status_code == 200
    except httpx.HTTPError as exc:
        detail = str(exc)[:200]
    return {
        "version": VERSION,
        "editor_base": EDITOR_BASE,
        "media_base": MEDIA_BASE,
        "scratch_dir": SCRATCH_DIR,
        "reachable": reachable,
        "detail": detail,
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


# ---------------------------------------------------------------- binary proxy


@router.get("/media")
async def media(request: Request, path: str = Query(...)) -> Any:
    return await _proxy_stream(request, "/media", {"path": path})


@router.get("/line_audio")
async def line_audio(request: Request, project_dir: str = Query(...), index: int = Query(...)) -> Any:
    return await _proxy_stream(request, "/api/line_audio", {"project_dir": project_dir, "index": index})


@router.get("/bgm_audio")
async def bgm_audio(request: Request, path: str = Query(...)) -> Any:
    return await _proxy_stream(request, "/api/bgm_audio", {"path": path})


@router.get("/rendered")
async def rendered(request: Request, path: str = Query(...)) -> Any:
    return await _proxy_stream(request, "/rendered", {"path": path})
