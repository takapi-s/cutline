"""公開リポジトリの衛生ガード: 追跡対象ファイルに個人環境の文字列が無いことを検証する。

禁止パターンはテスト自身が grep に引っかからないよう、リテラルを連結して組み立てる。
"""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FALLBACK_SKIP_DIRS = {
    ".git", ".hg", ".svn", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
    ".tox", ".nox", "node_modules", "dist", "build", ".venv", "editor-venv",
}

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


def _iter_fallback_files(root: Path):
    """git が無い環境用: 作業ツリーを走査し、venv（pyvenv.cfg を持つディレクトリ）等を丸ごと除外する。"""
    for dirpath, dirnames, filenames in os.walk(root):
        d = Path(dirpath)
        dirnames[:] = [
            name for name in sorted(dirnames)
            if name not in FALLBACK_SKIP_DIRS and not (d / name / "pyvenv.cfg").is_file()
        ]
        for name in sorted(filenames):
            yield (d / name).relative_to(root)


def _tracked_files() -> list[str]:
    try:
        out = subprocess.check_output(
            ["git", "-C", str(ROOT), "ls-files", "-z"], stderr=subprocess.DEVNULL
        )
        return [p for p in out.decode("utf-8").split("\0") if p]
    except Exception:  # noqa: BLE001 — git が無い環境では作業ツリー全体を走査
        return [str(p) for p in _iter_fallback_files(ROOT)]


def _scan(root: Path, files) -> list[str]:
    hits: list[str] = []
    for rel in files:
        path = root / rel
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        for label, needle in PATTERNS:
            if needle in text:
                hits.append(f"{rel}: {label}")
    return hits


def test_tracked_files_have_no_personal_strings():
    hits = _scan(ROOT, _tracked_files())
    assert not hits, "personal strings found in tracked files: " + ", ".join(hits[:40])


def test_fallback_skips_named_venv_but_still_detects_source_pattern(tmp_path):
    # .venv312 のような任意名 venv は pyvenv.cfg の存在で丸ごと除外される
    venv = tmp_path / ".venv312"
    venv.mkdir()
    (venv / "pyvenv.cfg").write_text("home=" + PATTERNS[0][1] + "/bin\n", encoding="utf-8")
    (venv / "bin").mkdir()
    (venv / "bin" / "pytest").write_text("#!" + PATTERNS[3][1] + "/.venv312/bin/python\n", encoding="utf-8")
    # 通常のソースに個人文字列があれば引き続き検出する
    (tmp_path / "src.py").write_text("value = " + repr(PATTERNS[0][1]) + "\n", encoding="utf-8")
    files = [str(p) for p in _iter_fallback_files(tmp_path)]
    assert "src.py" in files
    assert not any("venv312" in f for f in files)
    hits = _scan(tmp_path, files)
    assert any(h.startswith("src.py: ") for h in hits), hits
    assert not any("venv312" in h for h in hits), hits
