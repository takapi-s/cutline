"""Cutline — Hermes プラグイン（エージェント側）。

- Hermes ツールとして cutline_* を 7 つ登録する（実体は同梱 server/mcp_server.py）。
- 同梱スキル skills/<name>/SKILL.md を ctx.register_skill で登録する（cutline:<name>）。
- デスクトップ UI は desktop/plugin.js、バックエンドは dashboard/plugin_api.py
  （同梱エディタサーバー server/app.py を自動起動・中継する）。
"""
from __future__ import annotations

from pathlib import Path

from . import schemas, tools

TOOLSET = "cutline"
SKILLS_DIR = Path(__file__).resolve().parent / "skills"


def _skill_frontmatter(text: str) -> tuple[str, str, dict]:
    """SKILL.md の YAML frontmatter から name / description を軽く読む（全文パーサは使わない）。"""
    name = ""
    description = ""
    body = text
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end != -1:
            body = text[end + 4:]
            for line in text[3:end].splitlines():
                key, sep, value = line.partition(":")
                if not sep:
                    continue
                value = value.strip().strip('"').strip("'")
                if key.strip() == "name":
                    name = value
                elif key.strip() == "description":
                    description = value
    return name, description, {"body": body}


def _register_skills(ctx) -> None:
    register = getattr(ctx, "register_skill", None)
    if not callable(register) or not SKILLS_DIR.is_dir():
        return
    for skill_dir in sorted(p for p in SKILLS_DIR.iterdir() if p.is_dir()):
        md = skill_dir / "SKILL.md"
        if not md.is_file():
            continue
        try:
            name, description, _meta = _skill_frontmatter(md.read_text(encoding="utf-8"))
            register(name or skill_dir.name, md, description)
        except Exception:  # noqa: BLE001 — スキル登録失敗でプラグイン全体を落とさない
            continue


def register(ctx) -> None:
    for schema in schemas.ALL:
        name = schema["name"]
        ctx.register_tool(
            name=name,
            toolset=TOOLSET,
            schema=schema,
            handler=tools.HANDLERS[name],
        )
    _register_skills(ctx)
