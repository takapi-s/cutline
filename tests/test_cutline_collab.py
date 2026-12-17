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
EDIT_TOOLS_PROBE = ROOT / "tests" / "helpers" / "edit_tools_probe.py"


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


def test_script_schema_defaults_to_1_and_is_emitted_on_normalize_and_save():
    # schema なし旧台本は 1 として読める
    legacy = {"meta": {"voice": "Ono_Anna"}, "lines": [{"at": 1, "text": "a"}]}
    norm = C.normalize_script(legacy)
    assert norm["schema"] == 1
    assert legacy.get("schema") is None, "normalize_script は元 dict を変更しない"
    # 既存 schema:1 もそのまま
    assert C.normalize_script({"schema": 1, "meta": {}, "lines": []})["schema"] == 1
    # 保存（変更あり・変更なし）の戻り値に schema:1 が付く
    cur = _script([{"id": "L0001", "at": 1, "text": "a"}], rev=2)
    changed, entry = C.apply_save(cur, {"meta": cur["meta"], "lines": [{"id": "L0001", "at": 1, "text": "b"}]},
                                  by="human", base_revision=2)
    assert changed["schema"] == 1 and entry is not None
    noop, no_entry = C.apply_save(cur, {"meta": cur["meta"], "lines": cur["lines"]}, by="human", base_revision=2)
    assert noop["schema"] == 1 and no_entry is None
    # payload 自体の schema も検証する
    with pytest.raises(C.UnsupportedSchemaError) as ei:
        C.apply_save(cur, {"schema": 99, "meta": cur["meta"], "lines": cur["lines"]}, by="human", base_revision=2)
    assert "99" in str(ei.value) and ei.value.schema == 99


def test_unknown_schema_is_rejected_on_normalize_and_save():
    legacy_ok = C.normalize_script({"meta": {}, "lines": []})
    assert legacy_ok["schema"] == 1
    with pytest.raises(C.UnsupportedSchemaError) as ei:
        C.normalize_script({"schema": 99, "meta": {}, "lines": []})
    assert "99" in str(ei.value) and ei.value.schema == 99
    with pytest.raises(C.UnsupportedSchemaError) as ei2:
        C.apply_save({"schema": 99, "meta": {}, "lines": []}, {"meta": {}, "lines": []})
    assert "99" in str(ei2.value)
    for bad in (2, 99, "99", 1.5, True):
        with pytest.raises(C.UnsupportedSchemaError) as ei3:
            C.validate_schema_value(bad)
        assert str(bad) in str(ei3.value) or "schema=" in str(ei3.value)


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
    sp = tmp_path / "sample-script.json"
    hp = C.history_path(sp)
    assert hp == tmp_path / "sample-script.history.jsonl"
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
    candidates = [ROOT / "editor-venv" / "bin" / "python", Path(sys.executable), Path(shutil.which("python3") or ""), Path("/usr/bin/python3"), Path("/usr/local/bin/python3")]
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


def test_edit_tools_probe_add_lines_replace_block_and_ids():
    """cutline_add_lines / cutline_replace_block（保存・履歴・ロック・409・混合 payload の ID 一意性）を実測。"""
    py = _fastapi_python()
    if py is None:
        pytest.skip("fastapi + httpx が使える Python が見つかりません")
    r = subprocess.run([py, str(EDIT_TOOLS_PROBE)], capture_output=True, text=True, timeout=240, cwd=str(ROOT))
    assert r.returncode == 0, f"stdout={r.stdout}\nstderr={r.stderr}"
    data = json.loads(r.stdout.strip().splitlines()[-1])
    assert data["ok"] is True, data
    assert data["total"] >= 40 and data["passed"] == data["total"], data


# ---- desktop UI の静的契約 ----


def test_plugin_polls_revision_with_ctx_setTimeout_and_has_ui_for_collab():
    src = PLUGIN.read_text(encoding="utf-8")
    assert "REV_POLL_MS" in src and "/revision?script_path=" in src
    assert "setInterval(" not in src, "polling must be recursive ctx.setTimeout, not setInterval"
    assert "ctx.setTimeout(tick, REV_POLL_MS)" in src
    assert "mergeExternalDoc" in src and "applyExternalDoc" in src
    assert "ce-extbar" in src and "マージして保存" in src and "再読込（自分の変更を破棄）" in src
    # 生成物は esbuild が文字列を double quote に正規化するため両表記を許容する
    assert "base_revision" in src and ("by: 'human'" in src or 'by: "human"' in src)
    assert "revision_conflict" in src
    assert ("tabButton('hist', '履歴')" in src or 'tabButton("hist", "履歴")' in src) and "/history?script_path=" in src
    assert "ce-lockrow" in src and "is-locked" in src
    assert "ce-rev" in src and ("'rev ' + Number(st.revision || 0)" in src or '"rev " + Number(st.revision || 0)' in src)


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
    i = src.index("def _commit_script(")
    j = src.index('@app.post("/api/save")')
    block = src[i:j]
    # add_lines / replace_block も同じ _commit_script（排他・履歴・バックアップ）を通る
    assert '@app.post("/api/add_lines")' in src and '@app.post("/api/replace_block")' in src
    assert src.count("return _commit_script(") >= 3
    # load → apply_save → 書き込み → 履歴追記 がすべて同じ with ブロック内（インデントが深い）
    for needle in ("current = _load(sp)", "collab.apply_save(", "_atomic_write(sp,", "collab.append_history(hp, entry)"):
        assert needle in block, needle
    assert block.index("with _save_critical_section(sp):") < block.index("current = _load(sp)")


# ---- 行 ID の自動採番（混合 payload での重複バグ修正） ----


def test_mixed_payload_assigns_unique_ids_and_keeps_existing_ids():
    """既存 id 付き行 + id 無しの新規行を混ぜた payload でも id が重複せず、既存 id は変わらない。"""
    old = [
        {"id": f"L{i:04d}", "at": float(i), "text": f"old{i}", "locked": False}
        for i in range(1, 6)
    ]
    cur = _script(old, rev=2)
    # 再現パターン: 既存行（L0001〜L0005）に、id 無しの新規行を挟む（12 行）
    payload_lines = [
        {"id": "L0001", "at": 0.5, "text": "old1"},
        {"at": 1.5, "text": "new-a"},
        {"id": "L0002", "at": 2.0, "text": "old2"},
        {"at": 2.5, "text": "new-b"},
        {"id": "L0003", "at": 3.0, "text": "old3"},
        {"at": 3.5, "text": "new-c"},
        {"id": "L0004", "at": 4.0, "text": "old4"},
        {"at": 4.5, "text": "new-d"},
        {"id": "L0005", "at": 5.0, "text": "old5"},
        {"at": 5.5, "text": "new-e"},
        {"at": 6.0, "text": "new-f"},
        {"at": 6.5, "text": "new-g"},
    ]
    new, entry = C.apply_save(cur, {"meta": cur["meta"], "lines": payload_lines}, by="human", base_revision=2, ts=1000.0)
    ids = [l["id"] for l in new["lines"]]
    assert len(ids) == 12
    assert len(set(ids)) == 12, f"duplicate ids: {ids}"
    # 既存行の id は変わらない（text で引く）
    by_text = {l["text"]: l["id"] for l in new["lines"]}
    for i in range(1, 6):
        assert by_text[f"old{i}"] == f"L{i:04d}"
    # 新規行は既存 id・payload 内の全 id と重複しない新番号（最大+1 以降）
    new_ids = [by_text[t] for t in ("new-a", "new-b", "new-c", "new-d", "new-e", "new-f", "new-g")]
    assert all(n > "L0005" for n in new_ids), new_ids
    assert entry is not None and len(entry["changes"]) > 0


def test_legacy_full_payload_without_any_ids_keeps_index_inherited_ids_and_appends_fresh():
    old = [{"id": f"L{i:04d}", "at": float(i), "text": f"row{i}"} for i in range(1, 4)]
    cur = _script(old, rev=1)
    # 旧クライアント: 全行 id 無し（既存 3 行の文言変更 + 4 行目を追加）
    payload_lines = [
        {"at": 1.0, "text": "row1-edited"},
        {"at": 2.0, "text": "row2"},
        {"at": 3.0, "text": "row3"},
        {"at": 4.0, "text": "row4-new"},
    ]
    new, _ = C.apply_save(cur, {"meta": cur["meta"], "lines": payload_lines}, by="human", base_revision=1, ts=2000.0)
    assert [l["id"] for l in new["lines"]] == ["L0001", "L0002", "L0003", "L0004"]
    assert new["lines"][0]["text"] == "row1-edited" and new["lines"][3]["text"] == "row4-new"


def test_duplicate_explicit_ids_in_payload_are_reassigned_unique():
    old = [{"id": "L0001", "at": 1.0, "text": "a"}, {"id": "L0002", "at": 2.0, "text": "b"}]
    cur = _script(old, rev=1)
    payload_lines = [
        {"id": "L0001", "at": 1.0, "text": "a"},
        {"id": "L0001", "at": 2.0, "text": "dup"},
        {"id": "L0002", "at": 3.0, "text": "b"},
    ]
    new, _ = C.apply_save(cur, {"meta": cur["meta"], "lines": payload_lines}, by="human", base_revision=1, ts=3000.0)
    ids = [l["id"] for l in new["lines"]]
    assert len(set(ids)) == 3, ids
    assert ids[0] == "L0001" and ids[2] == "L0002"
    assert ids[1] not in ("L0001", "L0002") and ids[1] > "L0002"


def test_add_new_lines_allocates_unique_ids_and_inserts_by_at():
    existing = [
        {"id": "L0001", "at": 1.0, "text": "a", "locked": True},
        {"id": "L0002", "at": 5.0, "text": "b", "locked": False},
    ]
    merged, added = C.add_new_lines(existing, [
        {"at": 3.0, "text": "mid", "color": "#FFFFFF"},
        {"at": 0.5, "text": "head", "size": 50, "pos": {"x": 10, "y": 20}},
    ])
    assert [l["text"] for l in merged] == ["head", "a", "mid", "b"]  # at 昇順の位置に挿入
    assert [l["id"] for l in added] == ["L0003", "L0004"]  # 渡した順に採番（mid → head）
    assert [l["id"] for l in merged] == ["L0004", "L0001", "L0003", "L0002"]
    assert all(l["locked"] is False for l in added)
    assert merged[1]["locked"] is True  # 既存 locked はそのまま
    assert added[0]["color"] == "#FFFFFF" and added[1]["size"] == 50 and added[1]["pos"] == {"x": 10, "y": 20}


def test_replace_block_removes_only_unlocked_in_range_and_reports_skipped():
    existing = [
        {"id": "L0001", "at": 1.0, "text": "keep-head", "locked": False},
        {"id": "L0002", "at": 2.0, "text": "rm1", "locked": False},
        {"id": "L0003", "at": 2.5, "text": "locked-inside", "locked": True},
        {"id": "L0004", "at": 3.5, "text": "rm2", "locked": False},
        {"id": "L0005", "at": 5.0, "text": "keep-tail", "locked": False},
    ]
    merged, added, removed, skipped = C.replace_block_lines(existing, 2.0, 4.0, [
        {"at": 2.2, "text": "new1"},
        {"at": 3.0, "text": "new2"},
        {"at": 3.9, "text": "new3"},
    ])
    assert removed == ["L0002", "L0004"]
    assert skipped == ["L0003"]
    assert [l["text"] for l in merged] == ["keep-head", "new1", "locked-inside", "new2", "new3", "keep-tail"]
    ids = [l["id"] for l in merged]
    assert len(set(ids)) == len(ids) == 6
    assert "L0003" in ids and all(i > "L0005" for i in [a["id"] for a in added])


def test_invalid_new_lines_raise_value_error():
    import pytest

    with pytest.raises(ValueError):
        C.add_new_lines([], [{"text": "no at"}])
    with pytest.raises(ValueError):
        C.add_new_lines([], [{"at": "x", "text": "bad at"}])
    with pytest.raises(ValueError):
        C.add_new_lines([], [{"at": 1, "text": 3}])
    with pytest.raises(ValueError):
        C.add_new_lines([], ["not a dict"])
