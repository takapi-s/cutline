"""README / docs の相対リンク切れと CHANGELOG・plugin.yaml のバージョン整合を検証する。"""
from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]
PLUGIN_ROOT = (
    ROOT / "hermes-plugin" / "cutline"
    if (ROOT / "hermes-plugin" / "cutline" / "server" / "app.py").is_file()
    else ROOT
)

DOC_FILES = ["README.md", "CHANGELOG.md", "CONTRIBUTING.md"]
INLINE_LINK_RE = re.compile(r"!?\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
REF_LINK_RE = re.compile(r"(?m)^\s*\[[^\]]+\]:\s*(\S+)")


def _iter_docs() -> list[Path]:
    files = [PLUGIN_ROOT / name for name in DOC_FILES]
    docs_dir = PLUGIN_ROOT / "docs"
    if docs_dir.is_dir():
        files.extend(sorted(docs_dir.glob("*.md")))
    return [p for p in files if p.is_file()]


def _links_in_text(text: str):
    in_fence = False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        for m in INLINE_LINK_RE.finditer(line):
            yield m.group(1)
        m = REF_LINK_RE.match(line)
        if m:
            yield m.group(1)


def test_relative_links_in_readme_and_docs_exist():
    broken: list[str] = []
    checked = 0
    for md in _iter_docs():
        text = md.read_text(encoding="utf-8")
        for raw in _links_in_text(text):
            target = raw.strip().strip("<>")
            if not target or target.startswith("#"):
                continue
            if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target):
                continue  # http:, https:, mailto: 等の外部リンクは除外
            target = target.split("#", 1)[0].split("?", 1)[0]
            if not target:
                continue
            resolved = (md.parent / unquote(target)).resolve()
            checked += 1
            try:
                resolved.relative_to(PLUGIN_ROOT.resolve())
            except ValueError:
                broken.append(f"{md.relative_to(PLUGIN_ROOT)}: {raw} (outside repo)")
                continue
            if not resolved.exists():
                broken.append(f"{md.relative_to(PLUGIN_ROOT)}: {raw} -> {resolved}")
    assert checked >= 10, f"checked only {checked} relative links"
    assert not broken, "broken relative links:\n" + "\n".join(broken)


def test_changelog_and_plugin_version_are_aligned():
    plugin_yaml = (PLUGIN_ROOT / "plugin.yaml").read_text(encoding="utf-8")
    m = re.search(r'(?m)^version:\s*["\']?([^"\'\s]+)["\']?\s*$', plugin_yaml)
    assert m, "plugin.yaml に version がありません"
    version = m.group(1)
    assert version == "0.1.0", version
    changelog = (PLUGIN_ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
    assert "## [Unreleased]" in changelog
    assert f"## [{version}] - 2026-12-18" in changelog, "CHANGELOG に plugin.yaml と一致する 0.1.0 エントリが必要です"
    assert "Keep a Changelog" in changelog
    assert (PLUGIN_ROOT / "LICENSE").is_file()
    assert "MIT License" in (PLUGIN_ROOT / "LICENSE").read_text(encoding="utf-8")
