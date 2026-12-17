"""desktop/plugin.js（Hermes Desktop プラグイン）の静的点検と純粋関数テスト。

- node --check（ESM 構文）
- SDK の決まり: import は 3 種のみ / JSX 構文なし / ハードコード色なし / ResizeObserver / ctx.rest
- 登録面: フルページ・サイドバー nav・⌘K パレット
- 純粋関数（px↔秒・スナップ・レーン・音声設定・payload）は node probe で実行検証
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT  # public 構成（リポジトリルート = プラグインパッケージ）

PLUGIN = _PKG / "desktop" / "plugin.js"
PLUGIN_SOURCE = _PKG / "desktop" / "src" / "plugin.ts"
PROBE = ROOT / "tests" / "helpers" / "plugin_probe.mjs"
RENDER_PROBE = ROOT / "tests" / "helpers" / "plugin_render_probe.mjs"
NODE = shutil.which("node")

ALLOWED_IMPORTS = {"@hermes/plugin-sdk", "react", "react/jsx-runtime"}


def _pnpm_store() -> str | None:
    """CE_PNPM_DIR 優先、未設定なら隣接 hermes-agent や ~/Projects/hermes-agent を自動探索。"""
    env = os.environ.get("CE_PNPM_DIR")
    if env and Path(env).is_dir():
        return env
    hermes_candidates = []
    hd = os.environ.get("CE_HERMES_AGENT_DIR")
    if hd:
        hermes_candidates.append(Path(hd))
    hermes_candidates.append(ROOT.parent / "hermes-agent")
    hermes_candidates.append(Path.home() / "Projects" / "hermes-agent")
    for h in hermes_candidates:
        store = h / "node_modules" / ".pnpm"
        if store.is_dir():
            return str(store)
    return None


def _src() -> str:
    """ソース契約（SDK 利用・CSS・ID 等）は TS ソースを検査する（無ければ生成物へフォールバック）。"""
    return (PLUGIN_SOURCE if PLUGIN_SOURCE.is_file() else PLUGIN).read_text(encoding="utf-8")


def _built() -> str:
    return PLUGIN.read_text(encoding="utf-8")


def _css(src: str) -> str:
    m = re.search(r"const CSS = `([\s\S]*?)`", src)
    assert m, "CSS template literal not found"
    return m.group(1)


def _strip_comments_and_strings(src: str) -> str:
    no_block = re.sub(r"/\*[\s\S]*?\*/", "", src)
    no_line = re.sub(r"(?m)^\s*//.*$", "", no_block)
    no_tpl = re.sub(r"`[\s\S]*?`", "``", no_line)
    no_str = re.sub(r"'(?:\\.|[^'\\])*'", "''", no_tpl)
    return re.sub(r'"(?:\\.|[^"\\])*"', '""', no_str)


def test_plugin_js_parses_as_esm(tmp_path):
    node = NODE
    if node is None:
        pytest.skip("node が見つかりません")
    mjs = tmp_path / "plugin.mjs"
    shutil.copy(PLUGIN, mjs)
    r = subprocess.run([node, "--check", str(mjs)], capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr


def test_only_sdk_react_imports():
    # 生成物（desktop/plugin.js）が許可された 3 モジュールだけを外部 import すること
    built = _built()
    specs = re.findall(r"""from\s+['"]([^'"]+)['"]""", built)
    specs += re.findall(r"""(?m)^\s*import\s+['"]([^'"]+)['"]""", built)
    assert specs, "no imports found in generated plugin.js"
    assert set(specs) <= ALLOWED_IMPORTS, specs
    assert set(specs) == ALLOWED_IMPORTS
    assert "import(" not in built
    assert "require(" not in built
    # TS ソース側の実行時 import も同じ 3 モジュールのみ（M9: `import type ... from './api-types'` は
    # 型のみで esbuild が消すため、ローカル生成型への type-only import だけ許可する）
    src = _src()
    type_specs = re.findall(r"""(?m)^\s*import\s+type\s+[^;\n]*?from\s+['"]([^'"]+)['"]""", src)
    assert type_specs and set(type_specs) <= {"./api-types"}, type_specs
    src_runtime = re.sub(r"""(?m)^\s*import\s+type\s+[^;\n]*?from\s+['"][^'"]+['"]\s*;?\s*$""", "", src)
    src_specs = re.findall(r"""from\s+['"]([^'"]+)['"]""", src_runtime)
    assert src_specs and set(src_specs) == ALLOWED_IMPORTS, src_specs
    assert "import(" not in src
    assert "require(" not in src


def test_no_jsx_syntax():
    # 生成物（desktop/plugin.js）が JSX 構文ではなく jsx()/jsxs() 呼び出しのみであること
    code = _strip_comments_and_strings(_built())
    assert not re.search(r"</[a-zA-Z]", code), "JSX closing tag found"
    assert not re.search(r"<[A-Za-z][\w-]*[\s/>]", code), "JSX tag found"
    assert "jsx(" in code and "jsxs(" in code


def test_css_uses_theme_variables_only():
    css = _css(_src())
    assert not re.search(r"#[0-9a-fA-F]{3,8}\b", css), "hex color in CSS"
    assert not re.search(r"\b(rgba?|hsla?|oklch)\(", css), "color function in CSS"
    # 濃いスクリム・影のための color-mix(in srgb, black NN%, transparent) だけは黒の名前を許す
    stripped = re.sub(r"color-mix\(in srgb, black \d+%, transparent\)", "", css)
    stripped = re.sub(r"var\(--[a-z0-9-]+(?:,[^)]+)?\)", "", stripped)
    named = re.findall(
        r"(?<![-\w])(white|black|red|blue|green|gray|grey|yellow|orange|purple|pink|silver|navy|teal)(?![-\w])",
        stripped,
    )
    assert not named, named
    # テーマ変数を使っている
    assert "var(--ui-accent)" in css and "var(--ui-text-secondary)" in css
    # ホストに存在しない --card / 半透明前提の --ui-bg-primary・--ui-chat-bubble-background を面に使わない
    assert not re.search(r"var\(--card(?:\s*[,)])", css), "host has no --card token"
    assert "--ui-bg-primary" not in css
    assert "var(--ui-chat-bubble-background" not in css
    for sel in (".ce-modal{", ".ce-picker-dialog{", ".ce-picker-dialog-body{", ".ce-tts-overlay{", ".ce-tts{"):
        idx = css.find(sel)
        assert idx >= 0, sel
        rule = css[idx:css.find("}", idx)]
        assert "var(--ui-bg-" not in rule, sel + " surface must not use translucent --ui-bg-*"
    assert "var(--ui-chat-bubble-opaque-background" in css and "var(--dt-card" in css


def test_no_hardcoded_colors_outside_css():
    src = _src()
    no_css = re.sub(r"const CSS = `[\s\S]*?`", "", src)
    code = _strip_comments_and_strings(no_css)
    hits = re.findall(r"#[0-9a-fA-F]{3,8}\b", code)
    # 許すのは字幕の色データ既定値（テーマ色ではない）を定義する定数のみ
    allowed = [ln for ln in no_css.splitlines() if "DEFAULT_SUBTITLE_COLOR = " in ln]
    assert len(allowed) == 1
    assert len(hits) <= 1, hits
    assert "DEFAULT_SUBTITLE_COLOR" in no_css


def test_sdk_contract_usage():
    src = _src()
    assert "new ResizeObserver" in src, "layout must track container size with ResizeObserver"
    assert "ctx.rest(" in src
    assert "useQuery(" in src and "useMutation(" in src
    assert "refetchInterval" in src, "render progress must poll"
    assert "window.hermesDesktop" not in src, "plugins must not call the raw desktop bridge"
    assert "localStorage" not in src
    # フルページ + サイドバー nav + ⌘K パレット
    assert "area: ROUTES_AREA" in src
    assert "area: SIDEBAR_NAV_AREA" in src
    assert "area: PALETTE_AREA" in src
    # 右パネルのペインは host.openWorkspace(surface: 'tool-panel') で登録する。
    # プラグインの panes contribution にすると source が plugin:cutline になり、✕ で閉じたときに
    # closeTreePane の「唯一のペインを閉じる → setPluginEnabled(false)」でプラグイン全体が消える。
    assert "host.openWorkspace" in src
    assert "host.openWorkspace(WORKSPACE_KEY, {" in src
    assert "surface: 'tool-panel'" in src, "pane opens in the right-hand tool panel beside Overview"
    assert "WORKSPACE_KEY = ID" in src
    assert "const PANE_FULL_ID = 'plugin-workspace:' + WORKSPACE_KEY" in src
    assert "area: PANES_AREA" not in src and "PANES_AREA" not in src, "no plugin-sourced panes contribution"
    assert "uncloseable: true" not in src, "pane must be closable: the tab shows its ✕"
    i = src.index("host.openWorkspace(WORKSPACE_KEY, {")
    block = src[i : i + 600]
    assert "title: 'Cutline'" in block
    assert "minWidth: PANE_MIN_WIDTH" in block
    assert "render: () => jsx(EditorPage, { ctx })" in block
    assert "onClose:" in block
    assert "dock:" not in block, "dock is left to openWorkspace (Overview tab group / placement right)"
    assert "PANE_WIDTH" not in src
    assert "PANE_CLOSED_STORE_KEY = 'paneClosed'" in src and "ctx.storage" in src
    # 再オープン経路: ステータスバー項目 + ⌘K コマンド（+ メニューは開いている間だけ出る）
    assert "STATUSBAR_AREAS.right" in src
    assert "area: STATUSBAR_AREAS.right" in src
    assert "Cutline を右パネルで開く" in src
    assert "host.revealPane" in src and "host.paneVisibility" in src
    assert "openEditorPane(ctx, { background: true })" in src, "boot always auto-opens the pane (+ menu lists Cutline)"
    assert "if (!readPaneClosed(ctx)) openEditorPane" not in src, "boot auto-open is not gated by previous close"
    # 常設 + メニュー行（opener）と起動直後の配置修復（isPortalShell / ensureEditorPane）
    assert "registerPanelOpener" in src and "paneId: PANE_FULL_ID" in src
    assert "isPortalShell" in src and "paneOpenedInPortal" in src
    assert "function ensureEditorPane(ctx)" in src and "ensureEditorPane(ctx)" in src
    assert "usePortalShell" in src
    # 狭幅は 2 段階（narrow <900 / ultra <520）で、ultra は 4 倍ズームで開く
    assert "const ULTRA_W = 520" in src
    assert "const ULTRA_ZOOM = 4" in src
    assert "function defaultZoom(mode)" in src
    assert "is-ultra" in src
    assert "host.navigate('/cutline')" in src
    assert "path: '/cutline'" in src
    assert "ctx.onDispose(" in src


def test_bare_globals_are_not_left_untracked():
    """タイマーは ctx.setTimeout、イベントは ctx.addEventListener を使う（ホットリロードで二重登録しない）。"""
    src = _src()
    # タイマーは共有コーディネータが ctx.setTimeout で張り、インスタンスはそこへ自分の ctx を渡す
    assert "c.setTimeout(" in src
    assert "sharedAutosave.schedule(ctx, AUTOSAVE_MS)" in src
    assert "ctx.addEventListener(" in src
    assert "setInterval(" not in src
    assert "window.addEventListener" not in src
    assert "document.addEventListener" not in src


def test_plugin_id_matches_folder_and_manifest():
    src = _src()
    pkg = PLUGIN.parent.parent
    yaml_text = (pkg / "plugin.yaml").read_text(encoding="utf-8")
    m = re.search(r"^name:\s*['\"]?([^'\"\s]+)", yaml_text, re.M)
    assert m, "plugin.yaml に name がありません"
    plugin_id = m.group(1)
    assert f"const ID = '{plugin_id}'" in src, "desktop/plugin.js の ID が plugin.yaml の name と一致しません"
    manifest = json.loads((pkg / "dashboard" / "manifest.json").read_text(encoding="utf-8"))
    assert manifest.get("name") == plugin_id, "manifest.json の name が plugin.yaml の name と一致しません"
    # フォルダ名は任意（git archive の展開先など）でよい


def test_ui_browser_probe():
    """Playwright Chromium で実 CSS の計算値・レイアウトを検証（モーダル不透明/スクリム、Dialog 2カラム、0件表示、狭幅 320px）。"""
    node = NODE
    if node is None:
        pytest.skip("node が見つかりません")
    probe = ROOT / "tests" / "helpers" / "ui_browser_probe.mjs"
    r = subprocess.run([node, str(probe)], capture_output=True, text=True, timeout=240, cwd=str(ROOT))
    assert r.returncode == 0, f"ui browser probe failed\nstdout={r.stdout[-3000:]}\nstderr={r.stderr[-2000:]}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data.get("ok") is True, data
    if not data.get("skipped"):
        assert data.get("total", 0) >= 153 and data.get("passed") == data.get("total"), data


def test_pure_functions_and_metadata_via_node_probe():
    node = NODE
    if node is None:
        pytest.skip("node が見つかりません")
    r = subprocess.run([node, str(PROBE), str(PLUGIN)], capture_output=True, text=True, timeout=60, cwd=str(ROOT))
    assert r.returncode == 0, f"stdout={r.stdout}\nstderr={r.stderr}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data["ok"] is True
    assert data["lines"] > 500


def test_desktop_page_renders_and_basic_interactions():
    """jsdom + 実 React で EditorPage を描画し、選択・←→・保存・スライダーを確認する。"""
    node = NODE
    if node is None:
        pytest.skip("node が見つかりません")
    import os

    pnpm = _pnpm_store()
    if not pnpm:
        pytest.skip("react/react-dom/jsdom を含む pnpm ストアが見つかりません（CE_PNPM_DIR か CE_HERMES_AGENT_DIR を設定してください）")
    env = dict(os.environ)
    env["CE_PNPM_DIR"] = pnpm
    r = subprocess.run([node, str(RENDER_PROBE), str(PLUGIN)], capture_output=True, text=True, timeout=180, cwd=str(ROOT), env=env)
    if r.returncode == 3:
        pytest.skip("react/react-dom/jsdom が見つかりません: " + r.stdout[:200])
    assert r.returncode == 0, f"stdout={r.stdout}\nstderr={r.stderr}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data.get("ok") is True, data
    assert data["clips"] == 2


def _render_probe(extra_env: dict | None = None) -> dict:
    node = NODE
    if node is None:
        pytest.skip("node が見つかりません")
    import os

    pnpm = _pnpm_store()
    if not pnpm:
        pytest.skip("react/react-dom/jsdom を含む pnpm ストアが見つかりません（CE_PNPM_DIR か CE_HERMES_AGENT_DIR を設定してください）")
    env = dict(os.environ)
    env["CE_PNPM_DIR"] = pnpm
    if extra_env:
        env.update(extra_env)
    r = subprocess.run([node, str(RENDER_PROBE), str(PLUGIN)], capture_output=True, text=True, timeout=180, cwd=str(ROOT), env=env)
    if r.returncode == 3:
        pytest.skip("react/react-dom/jsdom が見つかりません: " + r.stdout[:200])
    assert r.returncode == 0, f"stdout={r.stdout}\nstderr={r.stderr}"
    return json.loads(r.stdout.strip().splitlines()[-1])


def test_narrow_pane_layout_stacks_inspector_and_keeps_timeline():
    """ペイン 560px 相当の狭い幅では、ヘッダー折り返し・インスペクタ縦積み・タイムライン下段のまま。"""
    data = _render_probe({"CE_FAKE_SIZE": "560x700"})
    assert data.get("ok") is True, data
    assert data["mode"] == "narrow"
    assert data["width"] == 560
    assert data["clips"] == 2


def test_ultra_narrow_pane_layout_compacts_fields_and_zooms_in():
    """320px 相当（右カラム幅）では ultra クラス・2 列グリッド・4 倍ズーム・インスペクタ 154px。"""
    data = _render_probe({"CE_FAKE_SIZE": "320x700"})
    assert data.get("ok") is True, data
    assert data["mode"] == "ultra"
    assert data["width"] == 320
    assert data["clips"] == 2
