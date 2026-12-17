#!/usr/bin/env python3
"""FastAPI アプリ（server/app.py）の OpenAPI スキーマを JSON へ出力する。

- サーバー起動・実データ・個人環境は不要。CUTLINE_DATA_DIR を一時ディレクトリへ差し替えて
  アプリを import するため、既存の ~/.hermes/cutline 等には触れない。
- 出力は決定的（sort_keys=True, ensure_ascii=False, indent=2、末尾改行あり）。
- 既定の出力先: <plugin-root>/api/openapi.json

使い方:
    python scripts/export_openapi.py
    python scripts/export_openapi.py --output /tmp/openapi.json
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
SERVER_DIR = PLUGIN_ROOT / "server"
DEFAULT_OUTPUT = PLUGIN_ROOT / "api" / "openapi.json"

_ENV_KEYS_TO_CLEAR = (
    "CUTLINE_PROJECTS_DIR",
    "CUTLINE_PROJECT_ROOTS",
    "CUTLINE_MEDIA_ROOTS",
    "CUTLINE_AUDIO_ROOTS",
    "CUTLINE_MEDIA_BASE",
    "EDITOR_HOST",
    "EDITOR_PORT",
)


def _load_openapi() -> dict:
    """一時 DATA_DIR の隔離環境で server/app.py を読み込み app.openapi() を返す。"""
    saved_env = os.environ.copy()
    try:
        with tempfile.TemporaryDirectory(prefix="cutline-openapi-") as tmp:
            os.environ["CUTLINE_DATA_DIR"] = tmp
            for key in _ENV_KEYS_TO_CLEAR:
                os.environ.pop(key, None)
            if str(SERVER_DIR) not in sys.path:
                sys.path.insert(0, str(SERVER_DIR))
            spec = importlib.util.spec_from_file_location("cutline_openapi_export_app", SERVER_DIR / "app.py")
            if spec is None or spec.loader is None:
                raise RuntimeError(f"cannot load {SERVER_DIR / 'app.py'}")
            module = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = module
            spec.loader.exec_module(module)
            return module.app.openapi()
    finally:
        os.environ.clear()
        os.environ.update(saved_env)


def render_openapi() -> str:
    """決定的な OpenAPI JSON テキスト（末尾改行付き）を返す。"""
    return json.dumps(_load_openapi(), ensure_ascii=False, indent=2, sort_keys=True) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Export Cutline editor OpenAPI schema to JSON")
    parser.add_argument("--output", "-o", default=str(DEFAULT_OUTPUT), help="output JSON path (default: api/openapi.json)")
    args = parser.parse_args(argv)
    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(render_openapi(), encoding="utf-8")
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
