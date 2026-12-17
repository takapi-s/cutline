"""OpenAPI JSON と生成 TypeScript 型の freshness を検証する。

- api/openapi.json は scripts/export_openapi.py の再実行結果と一致すること
- desktop/src/api-types.ts は scripts/gen-api.mjs（openapi-typescript）の再生成結果と一致すること
  （node / node_modules が無い環境では理由を明示して skip）
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PLUGIN_ROOT = (
    ROOT / "hermes-plugin" / "cutline"
    if (ROOT / "hermes-plugin" / "cutline" / "server" / "app.py").is_file()
    else ROOT
)
OPENAPI = PLUGIN_ROOT / "api" / "openapi.json"
API_TYPES = PLUGIN_ROOT / "desktop" / "src" / "api-types.ts"
EXPORT_SCRIPT = PLUGIN_ROOT / "scripts" / "export_openapi.py"
GEN_API_SCRIPT = PLUGIN_ROOT / "scripts" / "gen-api.mjs"

# public リポジトリの衛生ガード（テスト自身が禁止文字列にヒットしないよう連結で組み立てる）
FORBIDDEN = re.compile(
    "|".join(
        [
            "poc" + "ky",
            "100" + r"\.117",
            "100" + r"\.77",
            "/home/" + "ta" + "kapi-s",
            "ta" + "kapi",
            "E:" + r"[\\/]+agents",
            "E:" + "/agents",
            "insight" + "-capture",
            "kain" + "30",
            "OM" + "EN",
        ]
    )
)
REQUIRED_PATHS = (
    "/api/project",
    "/api/projects",
    "/api/save",
    "/api/add_lines",
    "/api/replace_block",
    "/api/render",
    "/api/job/{job_id}",
    "/api/line_audio",
    "/api/synth_status",
    "/api/synth_lines",
    "/api/tts/providers",
    "/api/tts/start",
    "/api/tts/test",
    "/api/tts/preview",
    "/api/new_script",
    "/api/thumb",
)


def _fastapi_python() -> str | None:
    """fastapi + pydantic が import できる interpreter を探す。"""
    candidates = [
        ROOT / "editor-venv" / "bin" / "python",
        PLUGIN_ROOT / ".venv" / "bin" / "python",
        sys.executable,
        shutil.which("python3"),
        "/usr/bin/python3",
        "/usr/local/bin/python3",
    ]
    seen: set[str] = set()
    for cand in candidates:
        if not cand or str(cand) in seen:
            continue
        seen.add(str(cand))
        try:
            r = subprocess.run(
                [str(cand), "-c", "import fastapi, pydantic; print('ok')"],
                capture_output=True, text=True, timeout=30,
            )
        except Exception:  # noqa: BLE001
            continue
        if r.returncode == 0:
            return str(cand)
    return None


def test_openapi_json_matches_export_and_covers_api(tmp_path):
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi/pydantic が import できる Python が見つからないため OpenAPI 再生成を確認できません")
    assert EXPORT_SCRIPT.is_file(), f"missing {EXPORT_SCRIPT}"
    assert OPENAPI.is_file(), f"missing {OPENAPI}"
    out = tmp_path / "openapi.json"
    r = subprocess.run(
        [py, str(EXPORT_SCRIPT), "--output", str(out)],
        capture_output=True, text=True, timeout=60,
    )
    assert r.returncode == 0, r.stderr[-2000:]
    committed = OPENAPI.read_text(encoding="utf-8")
    assert out.read_text(encoding="utf-8") == committed, (
        "api/openapi.json が古いです: `python scripts/export_openapi.py` を実行し、"
        "`npm run gen:api` と併せてコミットしてください"
    )
    assert committed.endswith("\n"), "api/openapi.json は末尾改行付きである必要があります"

    spec = json.loads(committed)
    assert spec.get("openapi", "").startswith("3.")
    paths = spec.get("paths") or {}
    for p in REQUIRED_PATHS:
        assert p in paths, f"OpenAPI に {p} がありません"
    for path, methods in paths.items():
        assert path.startswith("/api/") or path in ("/media", "/rendered"), path
        for method in methods:
            assert method in ("get", "post", "put", "delete", "patch", "options", "head", "trace", "parameters"), method
    schemas = spec.get("components", {}).get("schemas", {})
    for schema in ("SavePayload", "EditLinesPayload", "ReplaceBlockPayload", "NewScriptPayload", "RenderPayload", "SynthPayload"):
        assert schema in schemas, f"OpenAPI に schema {schema} がありません"
    # 個人パス・個人 IP・秘密・端末名が混入しないこと
    m = FORBIDDEN.search(committed)
    assert m is None, f"api/openapi.json に禁止パターンが混入: {m.group(0)!r}"


def test_api_types_ts_matches_openapi_typescript_generation(tmp_path):
    assert API_TYPES.is_file(), f"missing {API_TYPES}"
    assert GEN_API_SCRIPT.is_file(), f"missing {GEN_API_SCRIPT}"
    committed = API_TYPES.read_text(encoding="utf-8")
    assert committed.startswith("// GENERATED from api/openapi.json"), (
        "desktop/src/api-types.ts の先頭に GENERATED バナーが必要です"
    )
    assert "export interface components" in committed
    assert "SavePayload:" in committed and "EditLinesPayload:" in committed

    node = shutil.which("node")
    if not node:
        pytest.skip("node が見つからないため openapi-typescript 再生成との一致を確認できません")
    bin_name = "openapi-typescript.cmd" if os.name == "nt" else "openapi-typescript"
    cli_bin = PLUGIN_ROOT / "node_modules" / ".bin" / bin_name
    if not cli_bin.exists():
        pytest.skip("node_modules/.bin/openapi-typescript が未導入（npm ci 未実行）のため再生成との一致を確認できません")

    out = tmp_path / "api-types.ts"
    r = subprocess.run(
        [node, str(GEN_API_SCRIPT), "--output", str(out)],
        cwd=str(PLUGIN_ROOT), capture_output=True, text=True, timeout=120,
    )
    assert r.returncode == 0, r.stderr[-2000:] + r.stdout[-1000:]
    assert out.read_text(encoding="utf-8") == committed, (
        "desktop/src/api-types.ts が古いです: `npm run gen:api` を実行してコミットしてください"
    )
