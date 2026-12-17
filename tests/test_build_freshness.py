"""フロントエンド（desktop/src/plugin.ts → desktop/plugin.js）のビルド鮮度と生成物契約。

- コミット済みの desktop/plugin.js が desktop/src/plugin.ts から再ビルドした結果と一致する
  （古ければ失敗）。node / esbuild が無いテスト環境では理由を明示して skip する。
- 生成物の import が許可された 3 モジュール（@hermes/plugin-sdk / react / react/jsx-runtime）
  のみで、__internals 等のエクスポートが保持されていること。
- package.json / tsconfig.json / scripts/build.mjs の設定が M4 の契約どおりであること。
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT  # public 構成

PKG = _PKG
PLUGIN = PKG / "desktop" / "plugin.js"
SOURCE = PKG / "desktop" / "src" / "plugin.ts"
BUILD = PKG / "scripts" / "build.mjs"
PACKAGE_JSON = PKG / "package.json"
TSCONFIG = PKG / "tsconfig.json"
PACKAGE_LOCK = PKG / "package-lock.json"
ALLOWED_IMPORTS = {"@hermes/plugin-sdk", "react", "react/jsx-runtime"}
BANNER = "// GENERATED from desktop/src/plugin.ts — do not edit"


def test_frontend_sources_and_build_config_exist():
    assert SOURCE.is_file(), "desktop/src/plugin.ts がありません"
    assert BUILD.is_file(), "scripts/build.mjs がありません"
    assert PACKAGE_JSON.is_file() and PACKAGE_LOCK.is_file() and TSCONFIG.is_file()
    pkg = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))
    assert pkg["private"] is True and pkg["type"] == "module"
    assert pkg["scripts"]["build"] == "node scripts/build.mjs"
    assert pkg["scripts"]["typecheck"] == "tsc --noEmit"
    dev = pkg.get("devDependencies", {})
    for name in ("esbuild", "typescript", "playwright", "react", "react-dom", "jsdom"):
        assert name in dev, f"devDependencies に {name} がありません"
    tsconfig = json.loads(TSCONFIG.read_text(encoding="utf-8"))
    co = tsconfig["compilerOptions"]
    assert co["target"] == "ES2022"
    assert co["module"] == "ESNext"
    assert co["moduleResolution"] == "bundler"
    assert co["noEmit"] is True
    assert set(co["lib"]) >= {"ES2022", "DOM", "DOM.Iterable"}
    assert co["strict"] is False
    build_src = BUILD.read_text(encoding="utf-8")
    for needle in (
        "format: 'esm'", "platform: 'browser'", "target: 'chrome120'",
        "minify: false", "treeShaking: true", "jsx: 'automatic'", "jsxImportSource: 'react'",
        "'@hermes/plugin-sdk'", "'react/jsx-runtime'",
    ):
        assert needle in build_src, f"build.mjs に {needle} がありません"


def test_generated_plugin_imports_and_contract():
    src = PLUGIN.read_text(encoding="utf-8")
    assert src.splitlines()[0] == BANNER, "生成物先頭の GENERATED コメントがありません"
    assert not src.startswith("#!"), "shebang が混入しています"
    assert "sourceMappingURL" not in src, "sourceMappingURL が混入しています"
    specs = re.findall(r"""from\s+['"]([^'"]+)['"]""", src)
    specs += re.findall(r"""(?m)^\s*import\s+['"]([^'"]+)['"]""", src)
    assert specs, "import が見つかりません"
    assert set(specs) == ALLOWED_IMPORTS, f"許可外 import: {sorted(set(specs) - ALLOWED_IMPORTS)}"
    assert "import(" not in src, "dynamic import が含まれています"
    assert "require(" not in src, "require が含まれています"
    exports = re.search(r"(?ms)^export\s*\{(.*?)\};?", src)
    assert exports and "__internals" in exports.group(1), "__internals が生成物に export されていません"
    assert "default" in exports.group(1), "default export が生成物にありません"
    # ソースは JSX 構文ではなく jsx()/jsxs() 呼び出しを維持している
    ts = SOURCE.read_text(encoding="utf-8")
    assert "jsx(" in ts and "jsxs(" in ts


def test_build_matches_committed_plugin_js(tmp_path):
    node = shutil.which("node")
    if not node:
        pytest.skip("node が無いため build freshness を検証できません（Node 22 + npm ci が必要）")
    if not (PKG / "node_modules" / "esbuild").exists():
        pytest.skip(
            "esbuild が未インストールのため build freshness をスキップ: "
            f"cd {PKG} && npm ci 後に再実行してください"
        )
    out = tmp_path / "plugin.js"
    proc = subprocess.run(
        [node, str(BUILD), "--out", str(out)],
        cwd=str(PKG), capture_output=True, text=True, timeout=120,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "")[-1200:]
        if "Cannot find package 'esbuild'" in detail or "ERR_MODULE_NOT_FOUND" in detail:
            pytest.skip(f"esbuild を解決できないため build freshness をスキップ（npm ci 後に実行）: {detail}")
        pytest.fail(f"scripts/build.mjs の実行に失敗（exit {proc.returncode}）:\n{detail}")
    expected = PLUGIN.read_text(encoding="utf-8")
    actual = out.read_text(encoding="utf-8")
    if actual != expected:
        import difflib
        diff = "".join(list(difflib.unified_diff(
            expected.splitlines(True), actual.splitlines(True),
            fromfile="committed desktop/plugin.js", tofile="rebuilt desktop/plugin.js", n=2,
        ))[:40])
        pytest.fail(
            "desktop/plugin.js が desktop/src/plugin.ts のビルド結果と一致しません。"
            f"`npm run build` を実行して再コミットしてください。\n{diff[:2000]}"
        )
