"""Cutline — Hermes プラグイン（エージェント側）。

Hermes ツールとして cutline_* を 7 つ登録する。実体は既存 MCP サーバー
（editor/mcp_server.py）と同じロジックを共有する。デスクトップ UI は desktop/plugin.js、
バックエンドは dashboard/plugin_api.py。
"""
from __future__ import annotations

from . import schemas, tools

TOOLSET = "cutline"


def register(ctx) -> None:
    for schema in schemas.ALL:
        name = schema["name"]
        ctx.register_tool(
            name=name,
            toolset=TOOLSET,
            schema=schema,
            handler=tools.HANDLERS[name],
        )
