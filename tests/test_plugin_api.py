"""Hermes プラグインパッケージ（hermes-plugin/cutline）のテスト。

- 構成（plugin.yaml / manifest.json / schemas / tools の整合）
- dashboard/plugin_api.py のプロキシ動作とエラー時（FastAPI TestClient を使う probe を別 interpreter で実行）
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT  # public 構成（リポジトリルート = プラグインパッケージ）

PKG = _PKG
PROBE = ROOT / "tests" / "helpers" / "plugin_api_probe.py"


def _read_yaml_tools() -> list[str]:
    text = (PKG / "plugin.yaml").read_text(encoding="utf-8")
    tools: list[str] = []
    in_tools = False
    for line in text.splitlines():
        if line.startswith("provides_tools:"):
            in_tools = True
            continue
        if in_tools:
            if line.startswith("  - "):
                tools.append(line[4:].strip())
            elif line.strip():
                in_tools = False
    return tools


def test_package_layout():
    assert (PKG / "plugin.yaml").is_file()
    assert (PKG / "__init__.py").is_file()
    assert (PKG / "dashboard" / "manifest.json").is_file()
    assert (PKG / "dashboard" / "plugin_api.py").is_file()
    assert (PKG / "desktop" / "plugin.js").is_file()
    manifest = json.loads((PKG / "dashboard" / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["name"] == "cutline"
    assert manifest["api"] == "plugin_api.py"


def test_plugin_yaml_declares_the_registered_tools():
    sys.path.insert(0, str(PKG))
    try:
        import importlib

        schemas = importlib.import_module("schemas")
        names = [s["name"] for s in schemas.ALL]
    finally:
        sys.path.remove(str(PKG))
        for mod in ("schemas",):
            sys.modules.pop(mod, None)
    assert len(names) == 9
    assert names == [
        "cutline_open_project",
        "cutline_list_lines",
        "cutline_update_line",
        "cutline_move_line",
        "cutline_add_lines",
        "cutline_replace_block",
        "cutline_save_project",
        "cutline_render",
        "cutline_job_status",
    ]
    assert _read_yaml_tools() == names
    # 各スキーマは parameters を持つ object 型
    for schema in schemas.ALL:
        assert schema["parameters"]["type"] == "object"
        assert isinstance(schema["description"], str) and schema["description"]


def test_tools_module_exposes_a_handler_per_tool():
    sys.path.insert(0, str(PKG))
    try:
        import importlib

        tools = importlib.import_module("tools")
        schemas = importlib.import_module("schemas")
    finally:
        sys.path.remove(str(PKG))
        for mod in ("tools", "schemas"):
            sys.modules.pop(mod, None)
    for schema in schemas.ALL:
        handler = tools.HANDLERS.get(schema["name"])
        assert callable(handler), schema["name"]


def _fastapi_python() -> str | None:
    """fastapi と httpx が import できる interpreter を探す（.venv は pydantic 不整合で不可）。"""
    candidates = [ROOT / "editor-venv" / "bin" / "python", sys.executable, shutil.which("python3"), "/usr/bin/python3", "/usr/local/bin/python3"]
    seen = set()
    for cand in candidates:
        if not cand or str(cand) in seen:
            continue
        seen.add(str(cand))
        try:
            r = subprocess.run(
                [str(cand), "-c", "import fastapi, httpx, starlette; print('ok')"],
                capture_output=True, text=True, timeout=30,
            )
        except Exception:
            continue
        if r.returncode == 0:
            return str(cand)
    return None


def test_plugin_api_proxy_with_testclient():
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + httpx が使える Python が見つかりません")
    r = subprocess.run([py, str(PROBE)], capture_output=True, text=True, timeout=180, cwd=str(ROOT))
    assert r.returncode == 0, f"probe failed\nstdout={r.stdout}\nstderr={r.stderr}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data["ok"] is True, data
    assert data["total"] >= 15
