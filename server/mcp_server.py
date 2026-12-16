#!/usr/bin/env python3
"""字幕エディタのMCPサーバー（stdio・依存なし）。

エディタWebアプリ（既定 http://127.0.0.1:8770）のHTTP APIを叩く薄い層。
Hermesの manage_connections からは stdio の MCP として登録できる。

tools:
  open_project   - 台本と動画を開く（以後の操作対象になる）
  list_lines     - 行の一覧（at/text/pos/dur）
  update_line    - 文言・開始秒・サイズ・色の変更
  move_line      - x/y 座標の変更（動画ピクセル）
  add_lines      - 行を追加（id 自動採番・任意で即保存）
  replace_block  - start<=at<end の未ロック行を置換（任意で即保存）
  save_project   - JSONへ保存
  render         - 再レンダリング開始（job_id を返す）
  job_status     - ジョブの状態
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
import cutline_collab as collab  # noqa: E402  （同梱・stdlib のみ）

BASE = os.getenv("EDITOR_BASE_URL", "http://127.0.0.1:8770")
PROTOCOL = "2025-06-18"
SERVER_INFO = {"name": "commentary-editor", "version": "1.0.0"}
STATE: dict = {
    "project": None,
    "dirty": False,
    "revision": 0,        # このセッションが前提にしている台本 revision（保存の base_revision）
    "server_revision": None,
    "stale": False,       # 未保存の編集がある状態でサーバ側 revision が進んだ
    "by": None,           # 直近の編集ツール名（履歴/origin の by に使う）
}


class HttpError(Exception):
    """エディタ API が 4xx/5xx を返した（payload に JSON 本文）。"""

    def __init__(self, status: int, payload):
        self.status = status
        self.payload = payload
        super().__init__(f"HTTP {status}: {json.dumps(payload, ensure_ascii=False)[:500]}")

TOOLS = [
    {
        "name": "open_project",
        "description": "台本JSON・動画・作業ディレクトリを開く。以後のツールはこの対象を編集する。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "script_path": {"type": "string", "description": "台本JSONの絶対パス"},
                "project_dir": {"type": "string", "description": "voice.wav/lines がある作業ディレクトリ"},
                "source_video": {"type": "string", "description": "元動画の絶対パス"},
            },
            "required": ["script_path", "project_dir", "source_video"],
        },
    },
    {
        "name": "list_lines",
        "description": "行の一覧を返す（index, id, at, dur, text, pos, locked, origin と revision）。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "update_line",
        "description": "1行の文言・開始秒・文字サイズ・色を変更する。locked の行は拒否（error=locked）、台本が外部更新されていれば revision_conflict を返すので読み直す。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "index": {"type": "integer", "description": "0始まりの行番号"},
                "text": {"type": "string"},
                "at": {"type": "number", "description": "開始秒"},
                "size": {"type": "integer"},
                "color": {"type": "string", "description": "#RRGGBB"},
            },
            "required": ["index"],
        },
    },
    {
        "name": "move_line",
        "description": "字幕の位置を動画ピクセル座標で指定する（左上原点）。locked の行は拒否（error=locked）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "index": {"type": "integer"},
                "x": {"type": "integer"},
                "y": {"type": "integer"},
            },
            "required": ["index", "x", "y"],
        },
    },
    {
        "name": "add_lines",
        "description": "台本に行を追加する（lines=[{at, text, size?, color?, pos?}]）。id は自動採番して一意、at 昇順の位置に挿入、origin を記録、既存の locked 行には影響しない。save=true（既定）は同じ呼び出しで保存まで行い base_revision の楽観ロックに従う（409 は error=revision_conflict で読み直しを促す）。save=false はメモリ上の編集のみ（後で cutline_save_project）。返り値: added（id/at/text）, added_ids, added_count, revision, lines（総行数）, saved。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "lines": {
                    "type": "array",
                    "description": "追加する行（at は開始秒・必須、text は文言・必須、size/color/pos は任意）",
                    "items": {
                        "type": "object",
                        "properties": {
                            "at": {"type": "number", "description": "開始秒"},
                            "text": {"type": "string", "description": "字幕文言"},
                            "size": {"type": "integer"},
                            "color": {"type": "string", "description": "#RRGGBB"},
                            "pos": {"type": "object", "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}}},
                        },
                        "required": ["at", "text"],
                    },
                },
                "save": {"type": "boolean", "description": "true（既定）で即保存、false は編集のみ"},
            },
            "required": ["lines"],
        },
    },
    {
        "name": "replace_block",
        "description": "start <= at < end の範囲の行を、渡した lines に置き換える（範囲内の未ロック行を削除して新規追加。locked の行は残す）。1 リクエスト＝1 保存で原子的（base_revision 楽観ロック、409 は revision_conflict）。返り値: removed_ids, removed_count, added（id/at/text）, added_count, skipped_locked_ids, skipped_locked_count, revision, lines, saved。save=false は編集のみ。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "start": {"type": "number", "description": "置換範囲の開始秒（含む）"},
                "end": {"type": "number", "description": "置換範囲の終了秒（含まない）"},
                "lines": {
                    "type": "array",
                    "description": "範囲内に置く新しい行（空配列なら範囲内の未ロック行を削除）",
                    "items": {
                        "type": "object",
                        "properties": {
                            "at": {"type": "number"},
                            "text": {"type": "string"},
                            "size": {"type": "integer"},
                            "color": {"type": "string"},
                            "pos": {"type": "object", "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}}},
                        },
                        "required": ["at", "text"],
                    },
                },
                "save": {"type": "boolean", "description": "true（既定）で即保存、false は編集のみ"},
            },
            "required": ["start", "end", "lines"],
        },
    },
    {
        "name": "save_project",
        "description": "現在の編集内容を台本JSONへ保存する（base_revision による楽観ロック。409 なら読み直して再実行）。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "render",
        "description": "保存済み内容で再レンダリングを開始する。job_id を返す。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "start": {"type": "number", "description": "切り出し開始秒（既定0）"},
                "length": {"type": "number", "description": "切り出し長さ秒"},
                "game_volume": {"type": "number", "description": "ゲーム音の音量（既定0.30）"},
                "mix_only": {"type": "boolean", "description": "音声再生成をせずミックスだけやり直す"},
                "out_name": {"type": "string"},
            },
        },
    },
    {
        "name": "job_status",
        "description": "レンダリングジョブの状態を返す。",
        "inputSchema": {"type": "object", "properties": {"job_id": {"type": "string"}}, "required": ["job_id"]},
    },
]


def http_json(path: str, payload: dict | None = None, method: str = "GET", timeout: int = 300):
    url = BASE.rstrip("/") + path
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            body = json.loads(raw)
        except Exception:
            body = {"detail": raw[:500]}
        raise HttpError(exc.code, body) from None


def require_project() -> dict:
    if not STATE["project"]:
        raise ValueError("open_project を先に呼んでください")
    return STATE["project"]


def _clear_stale() -> None:
    STATE["stale"] = False
    STATE["server_revision"] = None


def _conflict(extra: dict | None = None) -> str:
    """更新系ツールの 409 相当（revision_conflict）応答。"""
    out = {
        "ok": False,
        "error": "revision_conflict",
        "code": "revision_conflict",
        "base_revision": STATE.get("revision"),
        "current_revision": STATE.get("server_revision"),
        "hint": "台本が外部（人／別セッション）で更新されました。cutline_list_lines か cutline_open_project で最新を読み直してから再実行してください",
    }
    if extra:
        out.update(extra)
    return json.dumps(out, ensure_ascii=False)


def refresh() -> dict:
    """最新状態を読み直す。

    - 未保存の編集が無ければ /api/project で読み直す（revision も更新）。
    - 未保存の編集があるときは /api/revision でサーバ側 revision を確認し、
      進んでいれば STATE["stale"]=True にする（更新系ツールは conflict を返す）。
    取得に失敗したときは手元の状態を残す。
    """
    project = require_project()
    if STATE.get("dirty"):
        try:
            q = urllib.parse.urlencode({"script_path": project["script_path"]})
            rev = http_json("/api/revision?" + q, timeout=30)
            STATE["server_revision"] = rev.get("revision")
            STATE["stale"] = STATE["server_revision"] != STATE.get("revision")
        except Exception:
            pass
        return project
    q = urllib.parse.urlencode({
        "script_path": project["script_path"],
        "project_dir": project["project_dir"],
        "source_video": project["video"]["path"],
    })
    try:
        fresh = http_json("/api/project?" + q, timeout=60)
    except Exception:
        return project
    fresh["project_dir"] = project["project_dir"]
    STATE["project"] = fresh
    STATE["revision"] = fresh.get("revision", 0)
    _clear_stale()
    return fresh


def _post_edit(path: str, body: dict) -> str:
    """編集系エンドポイント（/api/add_lines, /api/replace_block）へ 1 保存として送る。"""
    try:
        out = http_json(path, body, method="POST")
    except HttpError as exc:
        payload = exc.payload if isinstance(exc.payload, dict) else {"detail": exc.payload}
        payload = {"ok": False, **payload}
        if exc.status == 409:
            payload.setdefault("current_revision", None)
            payload.setdefault("hint", "台本が外部（人／別セッション）で更新されました。cutline_list_lines か cutline_open_project で最新を読み直してから再実行してください")
            STATE["server_revision"] = payload.get("current_revision", STATE.get("server_revision"))
        elif exc.status in (400, 422):
            payload.setdefault("error", "bad_request")
        return json.dumps(payload, ensure_ascii=False)
    STATE["dirty"] = False
    STATE["revision"] = out.get("revision", STATE.get("revision", 0))
    _clear_stale()
    return json.dumps(out, ensure_ascii=False)


def _line_row(d: dict, i: int, line: dict) -> dict:
    row = {"index": i, "id": line.get("id"), "at": line.get("at"), "dur": d["durations"][i],
           "text": line.get("text"), "pos": line.get("pos"), "locked": bool(line.get("locked"))}
    if isinstance(line.get("origin"), dict):
        row["origin"] = line["origin"]
    return row


def call_tool(name: str, args: dict) -> str:
    if name == "open_project":
        q = urllib.parse.urlencode({
            "script_path": args["script_path"],
            "project_dir": args["project_dir"],
            "source_video": args["source_video"],
        })
        d = http_json("/api/project?" + q)
        d["project_dir"] = args["project_dir"]
        STATE["project"] = d
        STATE["dirty"] = False
        STATE["revision"] = d.get("revision", 0)
        STATE["by"] = None
        _clear_stale()
        return json.dumps({"ok": True, "lines": len(d["script"]["lines"]),
                           "revision": STATE["revision"],
                           "video": d["video"], "script_path": d["script_path"]}, ensure_ascii=False)

    if name == "list_lines":
        if STATE.get("stale") and STATE.get("dirty"):
            # 人の編集が先に進んでいる → AI の未保存編集は破棄して最新を読み直す
            STATE["dirty"] = False
            _clear_stale()
        d = refresh()
        rows = [_line_row(d, i, line) for i, line in enumerate(d["script"]["lines"])]
        return json.dumps({"lines": rows, "revision": STATE.get("revision")}, ensure_ascii=False)

    if name == "update_line":
        d = refresh()
        if STATE.get("stale"):
            return _conflict()
        i = int(args["index"])
        line = d["script"]["lines"][i]
        if line.get("locked"):
            return json.dumps({"ok": False, "error": "locked", "code": "locked", "index": i,
                               "id": line.get("id"), "revision": STATE.get("revision"),
                               "hint": "この行はロック中のため変更できません。人が UI で解除するまで触らないでください",
                               "locked_ids": [line.get("id")]}, ensure_ascii=False)
        for key in ("text", "at", "size", "color"):
            if key in args and args[key] is not None:
                line[key] = args[key]
        STATE["dirty"] = True
        STATE["by"] = "tool:cutline_update_line"
        return json.dumps({"ok": True, "index": i, "id": line.get("id"), "line": line,
                           "revision": STATE.get("revision")}, ensure_ascii=False)

    if name == "move_line":
        d = refresh()
        if STATE.get("stale"):
            return _conflict()
        i = int(args["index"])
        line = d["script"]["lines"][i]
        if line.get("locked"):
            return json.dumps({"ok": False, "error": "locked", "code": "locked", "index": i,
                               "id": line.get("id"), "revision": STATE.get("revision"),
                               "hint": "この行はロック中のため変更できません。人が UI で解除するまで触らないでください",
                               "locked_ids": [line.get("id")]}, ensure_ascii=False)
        line["pos"] = {"x": int(args["x"]), "y": int(args["y"])}
        STATE["dirty"] = True
        STATE["by"] = "tool:cutline_move_line"
        return json.dumps({"ok": True, "index": i, "id": line.get("id"), "pos": line["pos"],
                           "revision": STATE.get("revision")}, ensure_ascii=False)

    if name == "add_lines":
        d = refresh()
        if STATE.get("stale"):
            return _conflict()
        raw = args.get("lines")
        if not isinstance(raw, list) or not raw:
            return json.dumps({"ok": False, "error": "bad_request", "detail": "lines は 1 件以上の配列で指定してください"},
                              ensure_ascii=False)
        save_now = args.get("save", True) is not False
        if save_now:
            body = {
                "script_path": d["script_path"],
                "project_dir": d["project_dir"],
                "source_video": d["video"]["path"],
                "lines": raw,
                "base_revision": STATE.get("revision"),
                "by": "tool:cutline_add_lines",
            }
            return _post_edit("/api/add_lines", body)
        norm = collab.normalize_script(d["script"])["lines"]
        try:
            merged, added = collab.add_new_lines(norm, raw)
        except ValueError as exc:
            return json.dumps({"ok": False, "error": "bad_request", "detail": str(exc)}, ensure_ascii=False)
        d["script"]["lines"] = merged
        STATE["project"] = d
        STATE["dirty"] = True
        STATE["by"] = "tool:cutline_add_lines"
        return json.dumps({
            "ok": True, "saved": False,
            "added": [{"id": l["id"], "at": l["at"], "text": l["text"]} for l in added],
            "added_ids": [l["id"] for l in added], "added_count": len(added),
            "revision": STATE.get("revision"), "lines": len(merged),
        }, ensure_ascii=False)

    if name == "replace_block":
        d = refresh()
        if STATE.get("stale"):
            return _conflict()
        try:
            start, end = float(args["start"]), float(args["end"])
        except (KeyError, TypeError, ValueError):
            return json.dumps({"ok": False, "error": "bad_request", "detail": "start/end は数値で指定してください"},
                              ensure_ascii=False)
        if end < start:
            return json.dumps({"ok": False, "error": "bad_request", "detail": "end は start 以上にしてください"},
                              ensure_ascii=False)
        raw = args.get("lines")
        if raw is None:
            raw = []
        if not isinstance(raw, list):
            return json.dumps({"ok": False, "error": "bad_request", "detail": "lines は配列で指定してください"},
                              ensure_ascii=False)
        save_now = args.get("save", True) is not False
        if save_now:
            body = {
                "script_path": d["script_path"],
                "project_dir": d["project_dir"],
                "source_video": d["video"]["path"],
                "start": start,
                "end": end,
                "lines": raw,
                "base_revision": STATE.get("revision"),
                "by": "tool:cutline_replace_block",
            }
            return _post_edit("/api/replace_block", body)
        norm = collab.normalize_script(d["script"])["lines"]
        try:
            merged, added, removed, skipped = collab.replace_block_lines(norm, start, end, raw)
        except ValueError as exc:
            return json.dumps({"ok": False, "error": "bad_request", "detail": str(exc)}, ensure_ascii=False)
        d["script"]["lines"] = merged
        STATE["project"] = d
        STATE["dirty"] = True
        STATE["by"] = "tool:cutline_replace_block"
        return json.dumps({
            "ok": True, "saved": False,
            "removed_ids": removed, "removed_count": len(removed),
            "added": [{"id": l["id"], "at": l["at"], "text": l["text"]} for l in added],
            "added_ids": [l["id"] for l in added], "added_count": len(added),
            "skipped_locked_ids": skipped, "skipped_locked_count": len(skipped),
            "revision": STATE.get("revision"), "lines": len(merged),
        }, ensure_ascii=False)

    if name == "save_project":
        d = require_project()
        if STATE.get("stale"):
            return _conflict()
        lines = []
        for line in d["script"]["lines"]:
            item = {"id": line.get("id"), "at": float(line.get("at", 0)), "text": line.get("text", "")}
            for key in ("pos", "size", "color"):
                if line.get(key):
                    item[key] = line[key]
            lines.append(item)
        try:
            out = http_json("/api/save", {"script_path": d["script_path"],
                                          "project_dir": d["project_dir"],
                                          "source_video": d["video"]["path"],
                                          "meta": d["script"].get("meta", {}),
                                          "lines": lines,
                                          "base_revision": STATE.get("revision"),
                                          "by": STATE.get("by") or "tool:cutline_save_project"},
                            method="POST")
        except HttpError as exc:
            payload = exc.payload if isinstance(exc.payload, dict) else {"detail": exc.payload}
            payload = {"ok": False, **payload}
            if exc.status == 409:
                payload.setdefault("current_revision", None)
                payload.setdefault("hint", "最新を読み直してから再実行してください（cutline_list_lines / cutline_open_project）")
                STATE["server_revision"] = payload.get("current_revision", STATE.get("server_revision"))
            return json.dumps(payload, ensure_ascii=False)
        STATE["dirty"] = False
        STATE["revision"] = out.get("revision", STATE.get("revision", 0))
        _clear_stale()
        return json.dumps(out, ensure_ascii=False)

    if name == "render":
        d = require_project()
        body = {
            "script_path": d["script_path"],
            "project_dir": d["project_dir"],
            "source_video": d["video"]["path"],
            "start": float(args.get("start", 0.0)),
            "length": args.get("length"),
            "mix_only": bool(args.get("mix_only", False)),
            "out_name": args.get("out_name", "render.mp4"),
        }
        if args.get("game_volume") is not None:  # 未指定なら meta.audio の設定を使う
            body["game_volume"] = float(args["game_volume"])
        out = http_json("/api/render", body, method="POST")
        return json.dumps(out, ensure_ascii=False)

    if name == "job_status":
        return json.dumps(http_json("/api/job/" + str(args["job_id"])), ensure_ascii=False)

    raise ValueError(f"unknown tool: {name}")


def send(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> None:
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            continue
        method = msg.get("method")
        mid = msg.get("id")
        if method == "initialize":
            send({"jsonrpc": "2.0", "id": mid, "result": {
                "protocolVersion": PROTOCOL,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            }})
        elif method == "tools/list":
            send({"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}})
        elif method == "tools/call":
            params = msg.get("params") or {}
            name = str(params.get("name") or "")
            args = params.get("arguments") or {}
            try:
                text = call_tool(name, args)
                send({"jsonrpc": "2.0", "id": mid,
                      "result": {"content": [{"type": "text", "text": text}]}})
            except Exception as exc:  # ツール実行の失敗は isError で返す
                send({"jsonrpc": "2.0", "id": mid,
                      "result": {"isError": True,
                                 "content": [{"type": "text", "text": f"{type(exc).__name__}: {exc}"}]}})
        elif method == "notifications/initialized":
            continue
        elif mid is not None:
            send({"jsonrpc": "2.0", "id": mid,
                  "error": {"code": -32601, "message": f"method not found: {method}"}})


if __name__ == "__main__":
    main()
