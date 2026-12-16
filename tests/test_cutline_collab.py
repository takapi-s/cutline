"""Cutline 同時編集 MVP（revision・楽観ロック・行ロック・履歴・外部変更の UI 反映）のテスト。

- editor/cutline_collab.py の純ロジック（stdlib のみなので .venv で直接 import できる）
- editor/app.py + editor/mcp_server.py の HTTP/MCP シナリオ（fastapi が要るので editor-venv の python で probe 実行）
- desktop/plugin.js が poll に ctx.setTimeout（setInterval 不使用）と revision/バナー/ロック/履歴を持つこと
"""
from __future__ import annotations

import importlib.util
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
SERVER_DIR = PKG / "server"
COLLAB = SERVER_DIR / "cutline_collab.py"
PLUGIN = PKG / "desktop" / "plugin.js"
COLLAB_PROBE = ROOT / "tests" / "helpers" / "collab_probe.py"


def _load_collab():
    spec = importlib.util.spec_from_file_location("cutline_collab_under_test", COLLAB)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["cutline_collab_under_test"] = mod
    spec.loader.exec_module(mod)
    return mod


C = _load_collab()


def _script(lines, rev=None, meta=None):
    s = {"meta": meta if meta is not None else {"voice": "x"}, "lines": lines}
    if rev is not None:
        s["revision"] = rev
    return s


# ---- 正規化（旧台本の後方互換） ----


def test_legacy_script_without_revision_or_ids_reads_as_rev0_with_stable_ids():
    norm = C.normalize_script(_script([{"at": 1, "text": "a"}, {"at": 2, "text": "b"}]))
    assert norm["revision"] == 0
    assert [l["id"] for l in norm["lines"]] == ["L0001", "L0002"]
    assert all(l["locked"] is False for l in norm["lines"])
    # 決定的: 同じ入力は同じ id
    again = C.normalize_script(_script([{"at": 1, "text": "a"}, {"at": 2, "text": "b"}]))
    assert [l["id"] for l in again["lines"]] == ["L0001", "L0002"]
    # 既存 id と衝突しない
    mixed = C.normalize_script(_script([{"id": "L0001", "at": 1, "text": "x"}, {"at": 2, "text": "y"}]))
    assert [l["id"] for l in mixed["lines"]] == ["L0001", "L0002"]
    # 行の並び替えでは id が付いて回る（id は位置ではなく行に属する）
    swapped = C.normalize_script(_script(list(reversed(norm["lines"]))))
    assert [l["id"] for l in swapped["lines"]] == ["L0002", "L0001"]


# ---- 楽観ロック ----


def test_save_bumps_revision_and_records_origin_and_history():
    cur = _script([{"id": "L0001", "at": 1, "text": "a"}, {"id": "L0002", "at": 5, "text": "b"}], rev=3)
    new_lines = [{"id": "L0001", "at": 1, "text": "a2"}, {"id": "L0002", "at": 5, "text": "b"}]
    new, entry = C.apply_save(cur, {"meta": cur["meta"], "lines": new_lines}, by="human", base_revision=3, ts=1000.0)
    assert new["revision"] == 4
    assert new["lines"][0]["text"] == "a2"
    assert new["lines"][0]["origin"] == {"by": "human", "at": "1970-01-01T00:16:40Z", "revision": 4}
    assert "origin" not in new["lines"][1], "unchanged line keeps no new origin"
    assert entry["revision"] == 4 and entry["base_revision"] == 3 and entry["by"] == "human"
    ch = entry["changes"]
    assert len(ch) == 1 and ch[0]["id"] == "L0001" and ch[0]["fields"]["text"] == {"from": "a", "to": "a2"}


def test_stale_base_revision_is_rejected_with_conflict():
    cur = _script([{"id": "L0001", "at": 1, "text": "a"}], rev=7)
    with pytest.raises(C.RevisionConflict) as ei:
        C.apply_save(cur, {"meta": {}, "lines": [{"id": "L0001", "at": 1, "text": "b"}]}, by="human", base_revision=6)
    assert ei.value.current_revision == 7 and ei.value.base_revision == 6
    body = C.conflict_body(Path("/tmp/nonexistent-script.json"), cur, 7, 6, entries=[])
    assert body["error"] == "revision_conflict" and body["current_revision"] == 7 and body["base_revision"] == 6
    # 履歴が無くても現行行の要約（最小限の情報）を返す
    assert body["current_lines"][0]["id"] == "L0001" and body["current_lines"][0]["text"] == "a"


def test_noop_save_does_not_bump_revision():
    cur = _script([{"id": "L0001", "at": 1, "text": "a"}], rev=2)
    new, entry = C.apply_save(cur, {"meta": cur["meta"], "lines": [{"id": "L0001", "at": 1, "text": "a"}]}, by="human", base_revision=2)
    assert new["revision"] == 2 and entry is None


# ---- 行ロック ----


def test_tool_cannot_modify_locked_line_but_human_can_unlock():
    cur = _script([{"id": "L0001", "at": 1, "text": "a", "locked": True}, {"id": "L0002", "at": 5, "text": "b"}], rev=4)
    changed = [{"id": "L0001", "at": 1, "text": "tool edit"}, {"id": "L0002", "at": 5, "text": "b"}]
    with pytest.raises(C.LockedError) as ei:
        C.apply_save(cur, {"meta": cur["meta"], "lines": changed}, by="tool:cutline_update_line", base_revision=4)
    assert ei.value.locked_ids == ["L0001"]
    # ロックされていない行だけのツール編集は通る（locked はツールから変更されない）
    ok = [{"id": "L0001", "at": 1, "text": "a", "locked": False}, {"id": "L0002", "at": 5, "text": "tool edit b"}]
    new, entry = C.apply_save(cur, {"meta": cur["meta"], "lines": ok}, by="tool:cutline_update_line", base_revision=4)
    assert new["revision"] == 5
    assert new["lines"][0]["locked"] is True, "tool payload cannot unlock a locked line"
    assert new["lines"][1]["origin"]["by"] == "tool:cutline_update_line"
    # 人はロック解除できる
    unlocked = [{"id": "L0001", "at": 1, "text": "a", "locked": False}, {"id": "L0002", "at": 5, "text": "b"}]
    new2, entry2 = C.apply_save(cur, {"meta": cur["meta"], "lines": unlocked}, by="human", base_revision=4)
    assert new2["lines"][0]["locked"] is False and new2["revision"] == 5


# ---- 履歴の永続化 ----


def test_history_jsonl_append_and_read(tmp_path):
    sp = tmp_path / "kain30-script.json"
    hp = C.history_path(sp)
    assert hp == tmp_path / "kain30-script.history.jsonl"
    C.append_history(hp, {"revision": 1, "by": "human", "changes": [], "at": "t1"})
    C.append_history(hp, {"revision": 2, "by": "tool:cutline_update_line", "changes": [], "at": "t2"})
    rows = C.read_history(hp, limit=10)
    assert [r["revision"] for r in rows] == [2, 1], "newest first"
    assert len(C.read_history(hp, limit=1)) == 1
    # base 以降の変更を平坦化して 409 の差分に使う
    since = C.changes_since(
        [
            {"revision": 2, "by": "h", "changes": [{"id": "L1", "index": 0, "fields": {"text": {"from": "a", "to": "b"}}}]},
            {"revision": 3, "by": "tool:x", "changes": [{"id": "L2", "index": 1, "removed": True}]},
        ],
        1,
    )
    assert [s["revision"] for s in since] == [2, 3]
    assert since[1]["removed"] is True and since[1]["id"] == "L2"


# ---- HTTP + MCP の end-to-end（editor-venv python で probe 実行） ----


def _fastapi_python() -> str | None:
    candidates = [ROOT / "editor-venv" / "bin" / "python", Path(sys.executable), Path(shutil.which("python3") or "")]
    seen: set[str] = set()
    for cand in candidates:
        if not cand or str(cand) in seen or not Path(cand).exists():
            continue
        seen.add(str(cand))
        try:
            r = subprocess.run([str(cand), "-c", "import fastapi, httpx, starlette; print('ok')"], capture_output=True, text=True, timeout=30)
        except Exception:
            continue
        if r.returncode == 0:
            return str(cand)
    return None


def test_collab_probe_app_and_mcp_tools():
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + httpx が使える Python が見つかりません")
    r = subprocess.run([py, str(COLLAB_PROBE)], capture_output=True, text=True, timeout=240, cwd=str(ROOT))
    assert r.returncode == 0, f"stdout={r.stdout}\nstderr={r.stderr}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data["ok"] is True, data
    assert data["revision"] >= 7
    # 同じ base_revision の同時 2 保存 × 5 回: 毎回ちょうど一方 200・他方 409、revision は 1 だけ進む
    race = data.get("race")
    assert isinstance(race, list) and len(race) == 5, race
    for row in race:
        assert ":200/" in row and ":409" in row and "rev=1" in row, row


# ---- desktop UI の静的契約 ----


def test_plugin_polls_revision_with_ctx_setTimeout_and_has_ui_for_collab():
    src = PLUGIN.read_text(encoding="utf-8")
    assert "REV_POLL_MS" in src and "/revision?script_path=" in src
    assert "setInterval(" not in src, "polling must be recursive ctx.setTimeout, not setInterval"
    assert "ctx.setTimeout(tick, REV_POLL_MS)" in src
    assert "mergeExternalDoc" in src and "applyExternalDoc" in src
    assert "ce-extbar" in src and "マージして保存" in src and "再読込（自分の変更を破棄）" in src
    assert "base_revision" in src and "by: 'human'" in src
    assert "revision_conflict" in src
    assert "tabButton('hist', '履歴')" in src and "/history?script_path=" in src
    assert "ce-lockrow" in src and "is-locked" in src
    assert "ce-rev" in src and "'rev ' + Number(st.revision || 0)" in src


def test_gitignore_covers_history_backup_and_lock_files():
    gi = (ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
    assert "*.history.jsonl" in gi
    assert "*.bak-*.json" in gi
    assert "*.save.lock" in gi


def test_save_endpoint_serialises_read_modify_write_and_writes_atomically():
    src = (SERVER_DIR / "app.py").read_text(encoding="utf-8")
    assert "threading.Lock()" in src and "fcntl.flock" in src and "LOCK_EX" in src
    assert "with _save_critical_section(sp):" in src
    assert "os.replace(" in src
    i = src.index('@app.post("/api/save")')
    j = src.index('@app.post("/api/render")')
    block = src[i:j]
    # load → apply_save → 書き込み → 履歴追記 がすべて同じ with ブロック内（インデントが深い）
    for needle in ("current = _load(sp)", "collab.apply_save(", "_atomic_write(sp,", "collab.append_history(hp, entry)"):
        assert needle in block, needle
    assert block.index("with _save_critical_section(sp):") < block.index("current = _load(sp)")
