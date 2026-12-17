"""Cutline プラグインパッケージの「導入だけで動く」検証。

- パッケージ構成（plugin.yaml / dashboard / desktop / server / skills）
- 個人環境依存の既定値が残っていないこと（grep）
- エージェント側 register(ctx): 9 ツール + 同梱スキル cutline:script-generation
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
    candidates = [ROOT / "editor-venv" / "bin" / "python", sys.executable, shutil.which("python3"), "/usr/bin/python3", "/usr/local/bin/python3"]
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
        "server/line_audio_cache.py",
        "server/synth_worker.py",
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
    forbidden = [
        "/home/" + "taka" + "pi",
        "insight" + "-capture",
        ".".join(["100", "77", "14", "110"]),
        "kain" + "30",
        "CUTLINE_EDITOR_REPO",
        "D:" + "\\\\" + "agents",
    ]
    hits: list[str] = []
    skip_dirs = {
        ".git", ".hg", ".svn", ".venv", "editor-venv", "tests", "docs", "node_modules",
        "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nox", "dist", "build",
    }

    def skipped(path: Path) -> bool:
        rel = path.relative_to(PKG)
        if any(part in skip_dirs for part in rel.parts):
            return True
        # .venv312 のような任意名の venv は pyvenv.cfg を持つディレクトリを丸ごと除外
        for parent in path.parents:
            if parent == PKG or PKG not in parent.parents:
                break
            if (parent / "pyvenv.cfg").is_file():
                return True
        return False

    for path in PKG.rglob("*"):
        if not path.is_file() or path.suffix.lower() in (".pyc", ".pyo", ".png", ".jpg", ".ico"):
            continue
        if skipped(path):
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
        # チェックアウト先フォルダ名に依存しない（任意名ディレクトリでも import できるようパス指定ロード）
        spec = importlib.util.spec_from_file_location(
            "cutline", PKG / "__init__.py", submodule_search_locations=[str(PKG)]
        )
        assert spec is not None and spec.loader is not None
        pkg = importlib.util.module_from_spec(spec)
        sys.modules["cutline"] = pkg
        spec.loader.exec_module(pkg)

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
        assert len(names) == 9 and all(n.startswith("cutline_") for n in names)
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
            "cutline_add_lines", "cutline_replace_block",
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
    # データ根が自動作成するのは scripts/ と projects/（要求どおり）
    assert (data_dir / "scripts").is_dir() and (tmp_path / "out-projects").is_dir()


def test_editor_bind_defaults_to_loopback_and_only_explicit_host_overrides(tmp_path):
    """editor 単体起動の既定は 127.0.0.1:8770、EDITOR_HOST 明示時のみ他 IF を bind する。

    __main__ の uvicorn.run 呼び出しだけを fake uvicorn で捕捉し、実ポートは開かない。
    """
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi が import できる Python が見つかりません")
    fake = tmp_path / "fake_uvicorn"
    fake.mkdir()
    (fake / "uvicorn.py").write_text(
        "import json\n"
        "def run(app, host=None, port=None, **kw):\n"
        "    print(json.dumps({'host': host, 'port': port, 'title': getattr(app, 'title', '')}))\n",
        encoding="utf-8",
    )
    data_dir = tmp_path / "data"
    code = r"""
import json, runpy, sys
from pathlib import Path
server = Path(sys.argv[1])
sys.path.insert(0, str(server))
runpy.run_path(str(server / "app.py"), run_name="__main__")
"""
    base_env = os.environ.copy()
    for k in (
        "EDITOR_HOST", "EDITOR_PORT", "CUTLINE_PROJECTS_DIR", "CUTLINE_PROJECT_ROOTS",
        "CUTLINE_MEDIA_ROOTS", "CUTLINE_AUDIO_ROOTS", "CUTLINE_MEDIA_BASE",
    ):
        base_env.pop(k, None)
    base_env["CUTLINE_DATA_DIR"] = str(data_dir)
    base_env["PYTHONPATH"] = str(fake)

    r1 = subprocess.run([py, "-c", code, str(PKG / "server")], capture_output=True, text=True,
                        timeout=60, env=base_env)
    assert r1.returncode == 0, r1.stderr
    out1 = json.loads(r1.stdout.strip().splitlines()[-1])
    assert out1["host"] == "127.0.0.1" and out1["port"] == 8770, out1
    assert out1["title"] == "Commentary Editor", out1

    env2 = dict(base_env)
    env2["EDITOR_HOST"] = "0.0.0.0"
    env2["EDITOR_PORT"] = "18770"
    r2 = subprocess.run([py, "-c", code, str(PKG / "server")], capture_output=True, text=True,
                        timeout=60, env=env2)
    assert r2.returncode == 0, r2.stderr
    out2 = json.loads(r2.stdout.strip().splitlines()[-1])
    assert out2["host"] == "0.0.0.0" and out2["port"] == 18770, out2


def test_plugin_api_default_editor_and_media_base_are_loopback(tmp_path):
    """自動起動 env の既定も loopback: EDITOR_HOST=127.0.0.1 / CUTLINE_MEDIA_BASE=http://127.0.0.1:8770。"""
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + httpx が import できる Python が見つかりません")
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    code = r"""
import importlib.util, json, sys
from pathlib import Path
plugin_root = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("cutline_plugin_api_defaults_probe", plugin_root / "dashboard" / "plugin_api.py")
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)
env = mod._editor_env()
print(json.dumps({
    "editor_base": mod.EDITOR_BASE,
    "data_dir": str(mod.DATA_DIR),
    "projects_dir": env.get("CUTLINE_PROJECTS_DIR"),
    "project_roots": env.get("CUTLINE_PROJECT_ROOTS"),
    "media_roots": env.get("CUTLINE_MEDIA_ROOTS"),
    "audio_roots": env.get("CUTLINE_AUDIO_ROOTS"),
    "media_base": env.get("CUTLINE_MEDIA_BASE"),
    "editor_host": env.get("EDITOR_HOST"),
    "editor_port": env.get("EDITOR_PORT"),
}))
"""
    env = os.environ.copy()
    for k in (
        "CUTLINE_EDITOR_BASE", "CUTLINE_PROJECTS_DIR", "CUTLINE_PROJECT_ROOTS",
        "CUTLINE_MEDIA_ROOTS", "CUTLINE_AUDIO_ROOTS", "CUTLINE_MEDIA_BASE",
        "EDITOR_HOST", "EDITOR_PORT",
    ):
        env.pop(k, None)
    env["CUTLINE_DATA_DIR"] = str(data_dir)
    r = subprocess.run([py, "-c", code, str(PKG)], capture_output=True, text=True, timeout=60, env=env)
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout.strip().splitlines()[-1])
    assert out["editor_base"] == "http://127.0.0.1:8770", out
    assert out["editor_host"] == "127.0.0.1" and out["editor_port"] == "8770", out
    assert out["media_base"] == "http://127.0.0.1:8770", out
    assert out["projects_dir"] == str(data_dir / "projects"), out
    for field in ("project_roots", "media_roots", "audio_roots"):
        paths = [p for p in str(out[field]).split(os.pathsep) if p]
        assert paths and all(Path(p).resolve().is_relative_to(data_dir.resolve()) for p in paths), (field, paths)


def test_editor_default_allowlist_is_data_dir_and_unknown_paths_are_403(tmp_path):
    """env 未指定のパス allowlist は DATA_DIR 配下（scripts/projects/media）のみ。外は 403。"""
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + httpx が import できる Python が見つかりません")
    data_dir = tmp_path / "data"
    scripts = data_dir / "scripts"
    projects = data_dir / "projects" / "demo-render"
    scripts.mkdir(parents=True)
    projects.mkdir(parents=True)
    sp = scripts / "demo-script.json"
    sp.write_text(json.dumps({"meta": {}, "lines": []}), encoding="utf-8")
    video = data_dir / "demo.mp4"
    video.write_bytes(b"fake-video")
    outside_dir = tmp_path / "outside"
    outside_dir.mkdir()
    outside_script = outside_dir / "evil-script.json"
    outside_script.write_text(json.dumps({"meta": {}, "lines": []}), encoding="utf-8")
    outside_video = outside_dir / "evil.mp4"
    outside_video.write_bytes(b"x")

    code = r"""
import importlib.util, json, sys
from pathlib import Path
server = Path(sys.argv[1])
data_dir, sp, project_dir, video, outside_dir, outside_script, outside_video = map(Path, sys.argv[2:9])
sys.path.insert(0, str(server))
spec = importlib.util.spec_from_file_location("cutline_server_app_allowlist_probe", server / "app.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
from fastapi.testclient import TestClient
client = TestClient(mod.app)
def code_of(r):
    return r.status_code
def is_under(p, root):
    try:
        Path(p).resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False
out = {
    "data_dir": str(mod.DATA_DIR),
    "scripts_dir": str(mod.SCRIPTS_DIR),
    "projects_dir": str(mod.PROJECTS_DIR),
    "media_roots": [str(p) for p in mod.MEDIA_ROOTS],
    "project_roots": [str(p) for p in mod.PROJECT_ROOTS],
    "output_roots": [str(p) for p in mod.OUTPUT_ROOTS],
    "all_under_data": all(is_under(p, data_dir) for p in
        [mod.DATA_DIR, mod.SCRIPTS_DIR, mod.PROJECTS_DIR, *mod.MEDIA_ROOTS, *mod.PROJECT_ROOTS, *mod.OUTPUT_ROOTS]),
    "revision_ok": code_of(client.get("/api/revision", params={"script_path": str(sp)})),
    "revision_outside": code_of(client.get("/api/revision", params={"script_path": str(outside_script)})),
    "project_ok": code_of(client.get("/api/project", params={"script_path": str(sp), "project_dir": str(project_dir), "source_video": str(video)})),
    "project_outside_script": code_of(client.get("/api/project", params={"script_path": str(outside_script), "project_dir": str(project_dir), "source_video": str(video)})),
    "project_outside_dir": code_of(client.get("/api/project", params={"script_path": str(sp), "project_dir": str(outside_dir), "source_video": str(video)})),
    "project_outside_video": code_of(client.get("/api/project", params={"script_path": str(sp), "project_dir": str(project_dir), "source_video": str(outside_video)})),
    "line_audio_ok_allowed": code_of(client.get("/api/line_audio", params={"project_dir": str(project_dir), "index": 0})),
    "line_audio_outside": code_of(client.get("/api/line_audio", params={"project_dir": str(outside_dir), "index": 0})),
    "media_outside": code_of(client.get("/media", params={"path": str(outside_video)})),
}
print(json.dumps(out))
"""
    env = os.environ.copy()
    for k in (
        "CUTLINE_PROJECTS_DIR", "CUTLINE_PROJECT_ROOTS", "CUTLINE_MEDIA_ROOTS",
        "CUTLINE_AUDIO_ROOTS", "CUTLINE_MEDIA_BASE", "EDITOR_HOST", "EDITOR_PORT",
    ):
        env.pop(k, None)
    env["CUTLINE_DATA_DIR"] = str(data_dir)
    r = subprocess.run(
        [py, "-c", code, str(PKG / "server"), str(data_dir), str(sp), str(projects),
         str(video), str(outside_dir), str(outside_script), str(outside_video)],
        capture_output=True, text=True, timeout=60, env=env,
    )
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout.strip().splitlines()[-1])
    assert out["data_dir"] == str(data_dir) and out["scripts_dir"] == str(scripts)
    assert out["projects_dir"] == str(data_dir / "projects")
    assert out["all_under_data"] is True, out
    assert out["revision_ok"] == 200 and out["revision_outside"] == 403, out
    assert out["project_ok"] == 200, out
    assert out["project_outside_script"] == 403 and out["project_outside_dir"] == 403 and out["project_outside_video"] == 403, out
    assert out["line_audio_ok_allowed"] in (200, 404) and out["line_audio_ok_allowed"] != 403, out
    assert out["line_audio_outside"] == 403 and out["media_outside"] == 403, out


def test_plugin_api_autostart_probe():
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + uvicorn が import できる Python が見つかりません")
    r = subprocess.run([py, str(PROBE)], capture_output=True, text=True, timeout=180, cwd=str(ROOT))
    assert r.returncode == 0, f"autostart probe failed\nstdout={r.stdout}\nstderr={r.stderr}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data["ok"] is True, data
    assert data["total"] >= 25 and data["passed"] == data["total"], data


def test_tts_probe():
    """TTSプロバイダ登録簿・接続テスト/試聴・meta.tts・レンダーのキャッシュ/mix-only を実サーバー＋ダミーHTTPで検証。"""
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + uvicorn が import できる Python が見つかりません")
    probe = ROOT / "tests" / "helpers" / "tts_probe.py"
    r = subprocess.run([py, str(probe)], capture_output=True, text=True, timeout=240, cwd=str(ROOT))
    assert r.returncode == 0, f"tts probe failed\nstdout={r.stdout[-3000:]}\nstderr={r.stderr[-2000:]}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data["ok"] is True, data
    assert data["total"] >= 100 and data["passed"] == data["total"], data


def test_synth_probe():
    """行音声の text照合・自動順次生成（/api/save→ワーカー）・再保存・失敗・無効化を実サーバー＋ダミーTTSで検証。"""
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi が import できる Python が見つかりません")
    probe = ROOT / "tests" / "helpers" / "synth_probe.py"
    r = subprocess.run([py, str(probe)], capture_output=True, text=True, timeout=240, cwd=str(ROOT))
    assert r.returncode == 0, f"synth probe failed\nstdout={r.stdout[-3000:]}\nstderr={r.stderr[-2000:]}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data["ok"] is True, data
    assert data["total"] >= 15 and data["passed"] == data["total"], data


def test_thumb_probe():
    """/api/thumb（サムネイル・キャッシュ・黒フレーム時 25% リトライ・範囲検証・中継）を実エディタで検証。"""
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + uvicorn が import できる Python が見つかりません")
    probe = ROOT / "tests" / "helpers" / "thumb_probe.py"
    r = subprocess.run([py, str(probe)], capture_output=True, text=True, timeout=180, cwd=str(ROOT))
    assert r.returncode == 0, f"thumb probe failed\nstdout={r.stdout}\nstderr={r.stderr}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data["ok"] is True, data
    assert len(data["results"]) >= 10, data


def test_save_persists_project_meta_and_projects_lists_it(tmp_path):
    """/api/save は meta.source_video / meta.project_dir を必ず台本 JSON に書き込み、
    /api/projects は台本要素にその 2 値を含める（無ければ None、壊れた JSON も一覧には残す）。"""
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + httpx が使える Python が見つかりません")
    data_dir = tmp_path / "data"
    projects_dir = tmp_path / "out-projects"
    scripts_dir = data_dir / "scripts"
    scripts_dir.mkdir(parents=True)
    video1 = data_dir / "demo.mp4"
    video2 = data_dir / "demo2.mp4"
    video1.write_bytes(b"v1")
    video2.write_bytes(b"v2")
    script_file = scripts_dir / "demo-script.json"
    script_file.write_text(
        json.dumps({"meta": {"voice": "x"}, "lines": [{"at": 1.0, "text": "a"}]}),
        encoding="utf-8",
    )
    broken = scripts_dir / "broken-script.json"
    broken.write_text("{broken", encoding="utf-8")
    other = scripts_dir / "other-script.json"
    other.write_text(json.dumps({"meta": {}, "lines": []}), encoding="utf-8")

    code = r"""
import importlib.util, json, sys
from pathlib import Path
server = Path(sys.argv[1])
sys.path.insert(0, str(server))
from fastapi.testclient import TestClient
spec = importlib.util.spec_from_file_location("cutline_server_app_meta_probe", server / "app.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
client = TestClient(mod.app)
out = {}
def scripts():
    r = client.get("/api/projects")
    assert r.status_code == 200, r.text
    return {s["name"]: s for s in r.json()["scripts"]}
s0 = scripts()
out["before"] = {k: [v.get("source_video"), v.get("project_dir")] for k, v in s0.items()}
out["broken_listed"] = "broken-script.json" in s0
body = {
    "script_path": str(Path(sys.argv[2])),
    "project_dir": str(Path(sys.argv[3])),
    "source_video": str(Path(sys.argv[4])),
    "meta": {"voice": "x2"},
    "lines": [{"at": 1.0, "text": "b"}],
    "base_revision": 0,
    "by": "human",
}
r = client.post("/api/save", json=body)
out["save1_status"] = r.status_code
out["save1"] = r.json()
disk = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
out["disk_after_save1"] = {"meta": disk.get("meta"), "revision": disk.get("revision"), "line0": disk["lines"][0]["text"]}
s1 = scripts()
out["list_after_save1"] = [s1["demo-script.json"].get("source_video"), s1["demo-script.json"].get("project_dir")]
# meta だけの変更（行は同じ）→ revision は増やさず meta は書き込む
body2 = dict(body)
body2.update({"meta": {"voice": "x3"}, "source_video": str(Path(sys.argv[5])), "lines": disk["lines"], "base_revision": 1})
r2 = client.post("/api/save", json=body2)
out["save2_status"] = r2.status_code
out["save2"] = r2.json()
disk2 = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
out["disk_after_save2"] = {"meta": disk2.get("meta"), "revision": disk2.get("revision"), "nlines": len(disk2["lines"])}
# 完全に同じ内容なら書き込みなし（meta_updated なし）
body3 = dict(body2)
body3["base_revision"] = 1
r3 = client.post("/api/save", json=body3)
out["save3"] = r3.json()
print(json.dumps(out))
"""
    env = os.environ.copy()
    env.update({
        "CUTLINE_DATA_DIR": str(data_dir),
        "CUTLINE_PROJECTS_DIR": str(projects_dir),
        "CUTLINE_PROJECT_ROOTS": "",
        "CUTLINE_MEDIA_ROOTS": "",
        "CUTLINE_AUDIO_ROOTS": "",
    })
    for k in ("CUTLINE_RENDER_PYTHON",):
        env.pop(k, None)
    r = subprocess.run(
        [py, "-c", code, str(PKG / "server"), str(script_file), str(projects_dir / "demo-render"),
         str(video1), str(video2)],
        capture_output=True, text=True, timeout=90, env=env,
    )
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout.strip().splitlines()[-1])
    assert out["broken_listed"] is True
    assert out["before"]["demo-script.json"] == [None, None]
    assert out["before"]["broken-script.json"] == [None, None]
    assert out["save1_status"] == 200 and out["save1"]["revision"] == 1, out["save1"]
    meta = out["disk_after_save1"]["meta"]
    assert meta["voice"] == "x2", meta  # 既存 meta の他キーは保持
    assert meta["source_video"] == str(video1), meta
    assert meta["project_dir"] == str(projects_dir / "demo-render"), meta
    assert out["disk_after_save1"]["line0"] == "b"
    assert out["list_after_save1"] == [str(video1), str(projects_dir / "demo-render")], out["list_after_save1"]
    # meta だけの保存: revision 据え置き・meta 書き込み
    assert out["save2_status"] == 200 and out["save2"].get("unchanged") is True, out["save2"]
    assert out["save2"].get("meta_updated") is True and out["save2"]["revision"] == 1, out["save2"]
    meta2 = out["disk_after_save2"]["meta"]
    assert meta2["voice"] == "x3" and meta2["source_video"] == str(video2), meta2
    assert meta2["project_dir"] == str(projects_dir / "demo-render")
    assert out["disk_after_save2"]["revision"] == 1 and out["disk_after_save2"]["nlines"] == 1
    # 同一内容: unchanged・meta_updated 無し
    assert out["save3"].get("unchanged") is True and "meta_updated" not in out["save3"], out["save3"]


def test_new_script_endpoint_creates_validates_and_records_meta(tmp_path):
    """/api/new_script: 新規台本 JSON の作成（lines:[], revision:0, meta.source_video/project_dir 記録・既定 audio）、
    名前検証・409 exists・/api/projects 一覧反映。"""
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + httpx が使える Python が見つかりません")
    data_dir = tmp_path / "data"
    projects_dir = tmp_path / "out-projects"
    (data_dir / "scripts").mkdir(parents=True)
    (data_dir / "projects").mkdir(parents=True)
    video = data_dir / "demo.mp4"
    video.write_bytes(b"v")
    custom_proj = data_dir / "projects" / "custom"

    code = r"""
import importlib.util, json, sys
from pathlib import Path
server = Path(sys.argv[1])
sys.path.insert(0, str(server))
from fastapi.testclient import TestClient
spec = importlib.util.spec_from_file_location("cutline_server_app_newscript_probe", server / "app.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
client = TestClient(mod.app)
out = {}
video = sys.argv[2]
custom = sys.argv[3]

# 1) 名前から <slug>-script.json、project_dir 未指定なら <PROJECTS_DIR>/<slug>-render
r = client.post("/api/new_script", json={"name": "demo 1", "source_video": video})
out["create_status"] = r.status_code
res = r.json()
out["create"] = res
disk = json.loads(Path(res["script_path"]).read_text(encoding="utf-8"))
out["disk"] = disk
lst = client.get("/api/projects").json()["scripts"]
entry = [s for s in lst if s["path"] == res["script_path"]]
out["listed"] = entry

# 2) 既存 meta を渡すと保持・explicit project_dir は検証して採用
r2 = client.post("/api/new_script", json={"name": "with meta", "source_video": video, "project_dir": custom, "meta": {"voice": "Ono_Anna"}})
out["create2"] = r2.json()
out["disk2_meta"] = json.loads(Path(r2.json()["script_path"]).read_text(encoding="utf-8"))["meta"]

# 3) 同名は 409 exists、ファイルは変わらない
before = Path(res["script_path"]).stat().st_mtime_ns
r3 = client.post("/api/new_script", json={"name": "demo 1", "source_video": video})
out["dup_status"] = r3.status_code
out["dup"] = r3.json()
out["dup_unchanged"] = Path(res["script_path"]).stat().st_mtime_ns == before

# 4) 不正名は 400
bad = {}
for nm in ["", "   ", "a/b", "a\\b", "..", "x\u0001y", "/", "..\\evil"]:
    rr = client.post("/api/new_script", json={"name": nm})
    bad[nm] = rr.status_code
out["bad"] = bad

# 5) 名前 "foo-script" は二重にならず foo-script.json
r5 = client.post("/api/new_script", json={"name": "foo-script"})
out["name5_status"] = r5.status_code
out["name5_path"] = r5.json().get("script_path")
print(json.dumps(out, ensure_ascii=False))
"""
    env = os.environ.copy()
    env.update({
        "CUTLINE_DATA_DIR": str(data_dir),
        "CUTLINE_PROJECTS_DIR": str(projects_dir),
        "CUTLINE_PROJECT_ROOTS": "",
        "CUTLINE_MEDIA_ROOTS": "",
        "CUTLINE_AUDIO_ROOTS": "",
    })
    r = subprocess.run([py, "-c", code, str(PKG / "server"), str(video), str(custom_proj)],
                       capture_output=True, text=True, timeout=90, env=env)
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout.strip().splitlines()[-1])
    res = out["create"]
    assert out["create_status"] == 200 and res["ok"] is True, res
    assert res["script_path"] == str(data_dir / "scripts" / "demo-1-script.json"), res
    assert res["project_dir"] == str(projects_dir / "demo-1-render"), res
    assert res["source_video"] == str(video) and res["revision"] == 0 and res["lines"] == 0, res
    disk = out["disk"]
    assert disk["lines"] == [] and disk["revision"] == 0, disk
    assert disk["meta"]["source_video"] == str(video), disk["meta"]
    assert disk["meta"]["project_dir"] == str(projects_dir / "demo-1-render"), disk["meta"]
    audio = disk["meta"]["audio"]
    assert audio["voice_db"] == 0.0 and audio["game_volume"] == 0.3 and audio["ducking"] is True and audio["bgm"]["path"] is None, audio
    # 一覧に meta 由来の source_video / project_dir が出る
    assert len(out["listed"]) == 1, out["listed"]
    assert out["listed"][0]["source_video"] == str(video) and out["listed"][0]["project_dir"] == str(projects_dir / "demo-1-render"), out["listed"]
    # meta 渡し + 明示 project_dir
    assert out["create2"]["project_dir"] == str(custom_proj), out["create2"]
    assert out["disk2_meta"]["voice"] == "Ono_Anna" and out["disk2_meta"]["source_video"] == str(video)
    assert out["disk2_meta"]["project_dir"] == str(custom_proj)
    # 409 exists
    assert out["dup_status"] == 409 and out["dup"]["error"] == "exists", out["dup"]
    assert out["dup"]["script_path"] == str(data_dir / "scripts" / "demo-1-script.json")
    assert out["dup_unchanged"] is True
    # 不正名 400
    assert all(v == 400 for v in out["bad"].values()), out["bad"]
    # -script の二重回避
    assert out["name5_status"] == 200 and out["name5_path"] == str(data_dir / "scripts" / "foo-script.json"), out
