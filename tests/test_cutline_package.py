"""Cutline プラグインパッケージの「導入だけで動く」検証。

- パッケージ構成（plugin.yaml / dashboard / desktop / server / skills）
- 個人環境依存の既定値が残っていないこと（grep）
- エージェント側 register(ctx): 7 ツール + 同梱スキル cutline:script-generation
- 同梱 MCP サーバー（server/mcp_server.py）をパッケージ内から読むこと
- エディタサーバーの汎用既定値（CUTLINE_DATA_DIR / CUTLINE_PROJECTS_DIR / *_ROOTS）
- plugin_api.py の自動起動（別 interpreter の probe: 実 server/app.py を一時データ根・空きポートで起動）
"""
from __future__ import annotations

import importlib
import json
import os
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
PROBE = ROOT / "tests" / "helpers" / "autostart_probe.py"


def _fastapi_python() -> str | None:
    """fastapi + httpx + uvicorn が import できる interpreter を探す（.venv は fastapi 無し）。"""
    candidates = [ROOT / "editor-venv" / "bin" / "python", sys.executable, shutil.which("python3")]
    seen: set[str] = set()
    for cand in candidates:
        if not cand or str(cand) in seen:
            continue
        seen.add(str(cand))
        try:
            r = subprocess.run(
                [str(cand), "-c", "import fastapi, httpx, uvicorn, starlette; print('ok')"],
                capture_output=True, text=True, timeout=30,
            )
        except Exception:  # noqa: BLE001
            continue
        if r.returncode == 0:
            return str(cand)
    return None


def test_package_layout_is_a_root_plugin_package():
    for rel in (
        "plugin.yaml",
        "__init__.py",
        "schemas.py",
        "tools.py",
        "README.md",
        "dashboard/manifest.json",
        "dashboard/plugin_api.py",
        "desktop/plugin.js",
        "server/app.py",
        "server/cutline_collab.py",
        "server/project_files.py",
        "server/mcp_server.py",
        "server/audio_settings.py",
        "server/subtitle_style.py",
        "server/make_longform.py",
        "server/static/index.html",
        "server/static/timeline.js",
        "skills/script-generation/SKILL.md",
        "skills/script-generation/scripts/sample_video.sh",
    ):
        assert (PKG / rel).is_file(), rel
    manifest = json.loads((PKG / "dashboard" / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["name"] == "cutline" and manifest["api"] == "plugin_api.py"
    # ルート直下にも plugin.yaml がある（hermes plugins install owner/repo のクローン先 = プラグイン根）
    assert (PKG / "plugin.yaml").is_file()


def test_no_personal_environment_defaults_in_package():
    """既定値に個人パス・個人 IP・固有名を残さない（上書きは環境変数で行う）。"""
    forbidden = ["/home/takapi", "insight-capture", "100.77.14.110", "kain30", "CUTLINE_EDITOR_REPO", "D:\\\\agents"]
    hits: list[str] = []
    skip_dirs = {".git", ".venv", "editor-venv", "tests", "docs", "node_modules", "__pycache__"}
    for path in PKG.rglob("*"):
        if not path.is_file() or path.suffix.lower() in (".pyc", ".pyo", ".png", ".jpg", ".ico"):
            continue
        if any(part in skip_dirs for part in path.relative_to(PKG).parts):
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        for needle in forbidden:
            if needle in text:
                hits.append(f"{path.relative_to(PKG)}: {needle}")
    assert not hits, hits


def test_register_ctx_registers_tools_and_bundled_skill():
    parent = str(PKG.parent)
    sys.path.insert(0, parent)
    try:
        for name in list(sys.modules):
            if name == "cutline" or name.startswith("cutline."):
                sys.modules.pop(name, None)
        pkg = importlib.import_module("cutline")

        class Ctx:
            def __init__(self):
                self.tools = []
                self.skills = []

            def register_tool(self, **kw):
                self.tools.append(kw)

            def register_skill(self, name, path, description="", frontmatter=None):
                self.skills.append((name, Path(path), description))

        ctx = Ctx()
        pkg.register(ctx)
        names = [t["name"] for t in ctx.tools]
        assert len(names) == 7 and all(n.startswith("cutline_") for n in names)
        assert all(t["toolset"] == "cutline" and callable(t["handler"]) for t in ctx.tools)
        assert len(ctx.skills) == 1, ctx.skills
        skill_name, skill_path, skill_desc = ctx.skills[0]
        assert skill_name == "script-generation", skill_name
        assert skill_path == PKG / "skills" / "script-generation" / "SKILL.md" and skill_path.is_file()
        assert skill_desc, "frontmatter description should be passed to register_skill"
        text = skill_path.read_text(encoding="utf-8")
        assert "name: script-generation" in text
        # プラグイン無効化で消える仕組み: ファイルはプロファイル skills/ へコピーしない（register_skill のみ）
    finally:
        sys.path.remove(parent)
        for name in list(sys.modules):
            if name == "cutline" or name.startswith("cutline."):
                sys.modules.pop(name, None)


def test_tools_use_bundled_mcp_server_and_base_env(monkeypatch):
    monkeypatch.setenv("CUTLINE_EDITOR_BASE", "http://127.0.0.1:19999")
    sys.path.insert(0, str(PKG))
    try:
        for name in ("tools", "schemas"):
            sys.modules.pop(name, None)
        tools = importlib.import_module("tools")
        assert tools.MCP_SERVER == PKG / "server" / "mcp_server.py" and tools.MCP_SERVER.is_file()
        mod = tools._mcp()
        assert callable(mod.call_tool)
        assert mod.BASE == "http://127.0.0.1:19999", mod.BASE
        assert set(tools.HANDLERS) == {
            "cutline_open_project", "cutline_list_lines", "cutline_update_line", "cutline_move_line",
            "cutline_save_project", "cutline_render", "cutline_job_status",
        }
    finally:
        sys.path.remove(str(PKG))
        for name in ("tools", "schemas", "cutline_mcp"):
            sys.modules.pop(name, None)


def test_editor_server_defaults_are_generic(tmp_path):
    """server/app.py は個人パスに依存せず CUTLINE_* 環境変数で解決する（別 interpreter で実測）。"""
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi が import できる Python が見つかりません")
    data_dir = tmp_path / "data"
    extra_media = tmp_path / "videos"
    extra_projects = tmp_path / "extra-scripts"
    code = r"""
import importlib.util, json, sys
from pathlib import Path
server = Path(sys.argv[1])
sys.path.insert(0, str(server))
spec = importlib.util.spec_from_file_location("cutline_server_app_probe", server / "app.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
print(json.dumps({
    "data_dir": str(mod.DATA_DIR),
    "scripts_dir": str(mod.SCRIPTS_DIR),
    "projects_dir": str(mod.PROJECTS_DIR),
    "media_roots": [str(p) for p in mod.MEDIA_ROOTS],
    "project_roots": [str(p) for p in mod.PROJECT_ROOTS],
    "output_roots": [str(p) for p in mod.OUTPUT_ROOTS],
    "render_py": mod.RENDER_PY,
    "make_longform": str(mod.MAKE_LONGFORM),
    "static": str(mod.STATIC),
    "server_dirs_created": [Path(mod.SCRIPTS_DIR).is_dir(), Path(mod.PROJECTS_DIR).is_dir()],
}))
"""
    env = os.environ.copy()
    env["CUTLINE_DATA_DIR"] = str(data_dir)
    env["CUTLINE_PROJECTS_DIR"] = str(tmp_path / "out-projects")
    env["CUTLINE_MEDIA_ROOTS"] = f"{extra_media}{os.pathsep}{tmp_path / 'media2'}"
    env["CUTLINE_PROJECT_ROOTS"] = str(extra_projects)
    env.pop("CUTLINE_RENDER_PYTHON", None)
    r = subprocess.run([py, "-c", code, str(PKG / "server")], capture_output=True, text=True, timeout=60, env=env)
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout.strip().splitlines()[-1])
    assert out["data_dir"] == str(data_dir)
    assert out["scripts_dir"] == str(data_dir / "scripts")
    assert out["projects_dir"] == str(tmp_path / "out-projects")
    assert out["media_roots"][0] == str(data_dir) and str(extra_media) in out["media_roots"]
    assert str(extra_projects) in out["project_roots"]
    assert out["server_dirs_created"] == [True, True]
    assert out["render_py"] == py
    assert Path(out["make_longform"]) == PKG / "server" / "make_longform.py"
    assert Path(out["static"]) == PKG / "server" / "static"
    # データ根が自動作成するのは scripts/ と projects/（要求どおり）
    assert (data_dir / "scripts").is_dir() and (tmp_path / "out-projects").is_dir()


def test_plugin_api_autostart_probe():
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + uvicorn が import できる Python が見つかりません")
    r = subprocess.run([py, str(PROBE)], capture_output=True, text=True, timeout=180, cwd=str(ROOT))
    assert r.returncode == 0, f"autostart probe failed\nstdout={r.stdout}\nstderr={r.stderr}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data["ok"] is True, data
    assert data["total"] >= 15 and data["passed"] == data["total"], data
