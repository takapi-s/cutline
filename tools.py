"""Cutline エージェントツールの実装。

同梱の MCP サーバー（server/mcp_server.py・依存なし）の ``call_tool`` をそのまま再利用し、
STATE と編集ロジックを二重実装しない。エディタサーバーは plugin_api.py が自動起動する
（CUTLINE_EDITOR_BASE / EDITOR_BASE_URL で URL を上書き可。既定 http://127.0.0.1:8770）。
"""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
from typing import Any

MCP_SERVER = Path(__file__).resolve().parent / "server" / "mcp_server.py"
_MOD: Any = None

_PREFIX = "cutline_"


def _mcp() -> Any:
    global _MOD
    if _MOD is None:
        path = MCP_SERVER
        spec = importlib.util.spec_from_file_location("cutline_mcp", path)
        if spec is None or spec.loader is None:
            raise RuntimeError(f"mcp_server.py を読み込めません: {path}")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        base = os.environ.get("CUTLINE_EDITOR_BASE") or os.environ.get("EDITOR_BASE_URL")
        if base:
            setattr(mod, "BASE", base)  # 実行時に決まるエディタのURLへ差し替える
        _MOD = mod
    return _MOD


def _call(tool: str, args: dict) -> str:
    """エラーも JSON 文字列で返す（ツールハンドラは例外を投げない）。"""
    try:
        return _mcp().call_tool(tool, dict(args or {}))
    except Exception as exc:  # noqa: BLE001
        return json.dumps({"error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False)


def _handler(short: str):
    def run(args: dict, **kwargs) -> str:
        return _call(short, args)
    run.__name__ = f"cutline_{short}"
    return run


open_project = _handler("open_project")
list_lines = _handler("list_lines")
update_line = _handler("update_line")
move_line = _handler("move_line")
add_lines = _handler("add_lines")
replace_block = _handler("replace_block")
save_project = _handler("save_project")
render = _handler("render")
job_status = _handler("job_status")

HANDLERS = {
    "cutline_open_project": open_project,
    "cutline_list_lines": list_lines,
    "cutline_update_line": update_line,
    "cutline_move_line": move_line,
    "cutline_add_lines": add_lines,
    "cutline_replace_block": replace_block,
    "cutline_save_project": save_project,
    "cutline_render": render,
    "cutline_job_status": job_status,
}
