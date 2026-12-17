"""公開リポジトリの衛生ガード: 追跡対象ファイルに個人環境の文字列が無いことを検証する。

禁止パターンはテスト自身が grep に引っかからないよう、リテラルを連結して組み立てる。
"""
from __future__ import annotations

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

PATTERNS = [
    ("personal-user", "pock" + "y"),
    ("personal-net-a", "100" + "." + "117"),
    ("personal-net-b", "100" + "." + "77"),
    ("personal-home", "/home/" + "taka" + "pi-s"),
    ("personal-win-path", "E" + ":" + "\\" + "agents"),
    ("personal-win-path-slash", "E" + ":" + "/" + "agents"),
    ("personal-github-user", "taka" + "pi"),
    ("personal-workdir", "insight" + "-capture"),
    ("personal-script-name", "kain" + "30"),
]


def _tracked_files() -> list[str]:
    try:
        out = subprocess.check_output(
            ["git", "-C", str(ROOT), "ls-files", "-z"], stderr=subprocess.DEVNULL
        )
        return [p for p in out.decode("utf-8").split("\0") if p]
    except Exception:  # noqa: BLE001 — git が無い環境では作業ツリー全体を走査
        skip = {".git", ".venv", "editor-venv", "__pycache__", ".pytest_cache", "node_modules"}
        files: list[str] = []
        for p in ROOT.rglob("*"):
            if p.is_file() and not any(part in skip for part in p.relative_to(ROOT).parts):
                files.append(str(p.relative_to(ROOT)))
        return files


def test_tracked_files_have_no_personal_strings():
    hits: list[str] = []
    for rel in _tracked_files():
        path = ROOT / rel
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        for label, needle in PATTERNS:
            if needle in text:
                hits.append(f"{rel}: {label}")
    assert not hits, "personal strings found in tracked files: " + ", ".join(hits[:40])
