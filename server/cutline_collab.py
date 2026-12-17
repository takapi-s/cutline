"""Cutline の同時編集支援（revision・楽観ロック・行ロック・履歴）。

stdlib のみ（editor/app.py から使う。テストでも単体 import できる）。

データ形式（台本 JSON）::

    {
      "meta": {...},
      "revision": 12,                 # プロジェクト revision（整数、無い旧台本は 0）
      "lines": [
        { "id": "L0007", "at": 14.0, "text": "...", ...,
          "locked": false,
          "origin": {"by": "human", "at": "2026-12-16T10:00:00Z", "revision": 11} }
      ]
    }

- ``id`` は行の安定 id。旧台本（id 無し）には読み込み時に ``L0001``… を決定的に補う。
- ``locked`` が true の行は人（UI）だけが解除できる。ツール（by が ``tool:`` で始まる）は
  その行の変更・削除を 409 ``locked`` で拒否される。
- 保存は ``base_revision`` による楽観ロック。現行と不一致なら 409 ``revision_conflict``。
- 履歴は台本の隣の ``<stem>.history.jsonl`` に追記する（1 行 1 エントリ）。
"""
from __future__ import annotations

import json
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_ID_RE = re.compile(r"^L(\d+)$")
_TRACKED = ("at", "text", "pos", "size", "color", "locked")
SCHEMA_VERSION = 1


class UnsupportedSchemaError(ValueError):
    """未知の台本 schema バージョン（対応しているのは SCHEMA_VERSION のみ）。"""

    def __init__(self, schema: Any):
        self.schema = schema
        super().__init__(
            f"未対応の台本 schema です: schema={schema}（対応している schema は {SCHEMA_VERSION} です）"
        )


def validate_schema_value(value: Any) -> int:
    """schema 値を検証する。未指定（None）は旧台本として 1 を返す。未知の値は UnsupportedSchemaError。"""
    if value is None:
        return SCHEMA_VERSION
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise UnsupportedSchemaError(value)
    if isinstance(value, float) and not value.is_integer():
        raise UnsupportedSchemaError(value)
    iv = int(value)
    if iv != SCHEMA_VERSION:
        raise UnsupportedSchemaError(iv if iv > 0 else value)
    return SCHEMA_VERSION


def validate_script_schema(script: dict | None) -> int:
    """台本 dict の top-level schema を検証する（欠落・None は 1 として後方互換）。"""
    raw = script.get("schema") if isinstance(script, dict) else None
    return validate_schema_value(raw)


class RevisionConflict(Exception):
    """base_revision が現行 revision と一致しない（409）。"""

    def __init__(self, current_revision: int, base_revision: int):
        self.current_revision = current_revision
        self.base_revision = base_revision
        super().__init__(f"revision conflict: base={base_revision} current={current_revision}")


class LockedError(Exception):
    """ロック中の行をツールが変更しようとした（409）。"""

    def __init__(self, locked_ids: list[str]):
        self.locked_ids = locked_ids
        super().__init__("locked lines: " + ", ".join(locked_ids))


def now_iso(ts: float | None = None) -> str:
    return datetime.fromtimestamp(ts if ts is not None else time.time(), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def revision_of(script: dict | None) -> int:
    try:
        return max(0, int((script or {}).get("revision") or 0))
    except (TypeError, ValueError):
        return 0


def is_tool_editor(by: str | None) -> bool:
    """ツール／モデル由来の書き込みか（行ロックを尊重する側）。"""
    b = str(by or "human")
    return b.startswith("tool:") or b.startswith("model:") or b == "tool"


def _next_id(used: set[str]) -> str:
    n = 1
    for i in used:
        m = _ID_RE.match(i)
        if m:
            n = max(n, int(m.group(1)) + 1)
    while True:
        cand = f"L{n:04d}"
        if cand not in used:
            used.add(cand)
            return cand
        n += 1


def ensure_ids(lines: list[dict]) -> list[dict]:
    """id の無い行に安定 id（L0001…）を補った新しいリストを返す。"""
    out = [dict(line) for line in (lines or []) if isinstance(line, dict)]
    used = {str(line["id"]) for line in out if line.get("id")}
    for line in out:
        if not line.get("id"):
            line["id"] = _next_id(used)
        else:
            line["id"] = str(line["id"])
    return out


def normalize_script(script: dict | None) -> dict:
    """旧台本も読める形に正規化したコピーを返す（保存はしない）。

    schema 欠落は 1 として扱い、正規形には必ず top-level ``schema: 1`` を含める。
    未知の schema（> 1 や非整数）は UnsupportedSchemaError を送出する。
    """
    raw = script if isinstance(script, dict) else {}
    schema = validate_script_schema(raw)
    lines = ensure_ids(raw.get("lines") or [])
    for line in lines:
        line["locked"] = bool(line.get("locked", False))
        origin = line.get("origin")
        if origin is not None and not isinstance(origin, dict):
            line.pop("origin", None)
    return {
        "schema": schema,
        "meta": raw.get("meta") if isinstance(raw.get("meta"), dict) else {},
        "revision": revision_of(raw),
        "lines": lines,
    }


def _same(a: Any, b: Any) -> bool:
    if isinstance(a, dict) and isinstance(b, dict):
        return a == b
    return a == b


def diff_lines(old_lines: list[dict], new_lines: list[dict]) -> list[dict]:
    """id ベースの差分。``[{id, index, fields?, added?, removed?}]``（変更が無ければ空）。"""
    old_by_id = {str(l.get("id")): (i, l) for i, l in enumerate(old_lines) if l.get("id")}
    new_by_id = {str(l.get("id")): (i, l) for i, l in enumerate(new_lines) if l.get("id")}
    changes: list[dict] = []
    for nid, (nidx, nline) in new_by_id.items():
        if nid not in old_by_id:
            fields = {k: {"from": None, "to": nline.get(k)} for k in _TRACKED if nline.get(k) not in (None, "", False)}
            changes.append({"id": nid, "index": nidx, "added": True, "fields": fields})
            continue
        _oidx, oline = old_by_id[nid]
        fields = {}
        for k in _TRACKED:
            before = oline.get(k, False if k == "locked" else None)
            after = nline.get(k, False if k == "locked" else None)
            if not _same(before, after):
                fields[k] = {"from": before, "to": after}
        if fields:
            changes.append({"id": nid, "index": nidx, "fields": fields})
    for oid, (oidx, _oline) in old_by_id.items():
        if oid not in new_by_id:
            changes.append({"id": oid, "index": oidx, "removed": True})
    changes.sort(key=lambda c: (c.get("index", 0), c.get("id", "")))
    return changes


def history_path(script_path: str | Path) -> Path:
    p = Path(script_path)
    name = p.name[:-5] if p.name.endswith(".json") else p.name
    return p.with_name(name + ".history.jsonl")


def read_history(path: str | Path, limit: int = 20) -> list[dict]:
    hp = Path(path)
    if not hp.is_file():
        return []
    rows: list[dict] = []
    try:
        for raw in hp.read_text(encoding="utf-8").splitlines():
            raw = raw.strip()
            if not raw:
                continue
            try:
                entry = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if isinstance(entry, dict):
                rows.append(entry)
    except OSError:
        return []
    limit = max(1, min(int(limit or 20), 200))
    return list(reversed(rows[-limit:]))


def append_history(path: str | Path, entry: dict) -> None:
    hp = Path(path)
    hp.parent.mkdir(parents=True, exist_ok=True)
    with hp.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry, ensure_ascii=False) + "\n")


def _payload_lines(lines: list[dict], old_lines: list[dict], *, keep_locked_from_old: bool) -> list[dict]:
    """保存 payload の行を正規化する。

    - id が無い行（旧クライアント）は、同じ index の既存行の id を引き継ぐ（並び替えが無い通常編集を救う）。
      ただしその id が payload の別行で明示使用済み・割当済みなら引き継がず新規採番する。
    - 新規採番は「payload 内の明示 id ∪ 既存台本の全 id ∪ 割当済み」の最大値+1（空き番）で、必ず一意。
    - payload 内で明示 id が重複した場合は、2 回目以降を新規採番に回して一意性を保つ。
    - ツール由来の保存では locked を payload から変更させない（既存の値を維持）。
    """
    out = [dict(line) for line in (lines or []) if isinstance(line, dict)]
    old_by_index = {i: str(line["id"]) for i, line in enumerate(old_lines or []) if isinstance(line, dict) and line.get("id")}
    old_ids = {str(line["id"]) for line in (old_lines or []) if isinstance(line, dict) and line.get("id")}

    # 1) payload の明示 id を集計。重複は 2 回目以降を新規採番へ回す
    used_all = set(old_ids)
    explicit: set[str] = set()
    dup_indices: list[int] = []
    for i, line in enumerate(out):
        lid = line.get("id")
        if lid is None or lid == "":
            continue
        lid = str(lid)
        line["id"] = lid
        if lid in explicit:
            dup_indices.append(i)
        else:
            explicit.add(lid)
    used_all |= explicit
    for i in dup_indices:
        out[i]["id"] = _next_id(used_all)

    # 2) id の無い行: 安全なら同じ index の既存 id を引き継ぎ、そうでなければ新規採番
    assigned = {str(line["id"]) for line in out if line.get("id")}
    for i, line in enumerate(out):
        if line.get("id"):
            continue
        cand = old_by_index.get(i)
        if cand and cand not in assigned:
            line["id"] = cand
            assigned.add(cand)
            used_all.add(cand)
        else:
            line["id"] = _next_id(used_all)
            assigned.add(line["id"])

    old_by_id = {str(l.get("id")): l for l in (old_lines or []) if isinstance(l, dict) and l.get("id")}
    for line in out:
        prev = old_by_id.get(str(line["id"]), {})
        if keep_locked_from_old:
            line["locked"] = bool(prev.get("locked", False))
        else:
            line["locked"] = bool(line.get("locked", prev.get("locked", False)))
        if "origin" not in line and isinstance(prev.get("origin"), dict):
            line["origin"] = prev["origin"]
    return out


def used_ids(lines: list[dict] | None) -> set[str]:
    """行リストが使用している id の集合。"""
    return {str(l["id"]) for l in (lines or []) if isinstance(l, dict) and l.get("id")}


def prepare_new_lines(raw_lines: list[dict] | None, used: set[str]) -> list[dict]:
    """新規行（at / text 必須、size/color/pos 任意）を正規化して id を採番する。

    id は ``used`` に無いものを最大値+1 から割り当て、``used`` に追加する。locked は持たせない。
    不正な入力は ValueError。
    """
    out: list[dict] = []
    for raw in raw_lines or []:
        if not isinstance(raw, dict):
            raise ValueError("each line must be an object")
        at = raw.get("at")
        if isinstance(at, bool) or not isinstance(at, (int, float)):
            raise ValueError("line.at must be a number")
        text = raw.get("text")
        if not isinstance(text, str):
            raise ValueError("line.text must be a string")
        line: dict[str, Any] = {"id": _next_id(used), "at": float(at), "text": text, "locked": False}
        size = raw.get("size")
        if isinstance(size, (int, float)) and not isinstance(size, bool):
            line["size"] = int(size)
        color = raw.get("color")
        if isinstance(color, str) and color:
            line["color"] = color
        pos = raw.get("pos")
        if isinstance(pos, dict) and "x" in pos and "y" in pos:
            try:
                line["pos"] = {"x": int(pos["x"]), "y": int(pos["y"])}
            except (TypeError, ValueError):
                raise ValueError("line.pos.x/y must be integers") from None
        out.append(line)
    return out


def insert_lines_by_at(existing: list[dict], new_lines: list[dict]) -> list[dict]:
    """at 昇順の位置へ新しい行を挿入した新しいリストを返す（既存行の相対順は変えない）。"""
    out = [dict(l) for l in (existing or []) if isinstance(l, dict)]
    for nl in sorted(new_lines, key=lambda l: float(l.get("at", 0) or 0)):
        at = float(nl.get("at", 0) or 0)
        idx = len(out)
        for i, line in enumerate(out):
            try:
                cur = float(line.get("at", 0) or 0)
            except (TypeError, ValueError):
                cur = 0.0
            if cur > at:
                idx = i
                break
        out.insert(idx, dict(nl))
    return out


def add_new_lines(existing: list[dict], raw_new: list[dict] | None) -> tuple[list[dict], list[dict]]:
    """既存行に新規行を追加する。戻り値 ``(merged_lines, added_lines)``（added は id 採番済み）。"""
    used = used_ids(existing)
    added = prepare_new_lines(raw_new, used)
    merged = insert_lines_by_at(existing, added)
    return merged, added


def replace_block_lines(
    existing: list[dict], start: float, end: float, raw_new: list[dict] | None
) -> tuple[list[dict], list[dict], list[str], list[str]]:
    """``start <= at < end`` の未ロック行を削除して新規行を挿入する。

    戻り値 ``(merged_lines, added_lines, removed_ids, skipped_locked_ids)``。
    locked の行は範囲内でも残し、skipped_locked_ids で返す。
    """
    lo, hi = float(start), float(end)
    kept: list[dict] = []
    removed: list[str] = []
    skipped: list[str] = []
    for line in existing or []:
        if not isinstance(line, dict):
            continue
        try:
            at = float(line.get("at", 0) or 0)
        except (TypeError, ValueError):
            at = 0.0
        if lo <= at < hi:
            if line.get("locked"):
                skipped.append(str(line.get("id")))
                kept.append(dict(line))
            else:
                removed.append(str(line.get("id")))
        else:
            kept.append(dict(line))
    # 削除した id も含めて全既存 id を使用済み扱い（新規行が削除行の id を再利用して差分を壊さない）
    used = used_ids(existing)
    added = prepare_new_lines(raw_new, used)
    merged = insert_lines_by_at(kept, added)
    return merged, added, removed, skipped


def apply_save(
    current_script: dict | None,
    payload: dict,
    *,
    by: str | None = "human",
    base_revision: int | None = None,
    ts: float | None = None,
) -> tuple[dict, dict | None]:
    """保存を検証して新しい台本を返す。

    戻り値 ``(new_script, history_entry | None)``。変更が無ければ revision は変えず entry は None。
    例外: ``RevisionConflict``（409）/ ``LockedError``（409）。
    """
    if isinstance(payload, dict) and "schema" in payload:
        validate_schema_value(payload.get("schema"))
    cur = normalize_script(current_script)
    cur_rev = cur["revision"]
    if base_revision is not None and int(base_revision) != cur_rev:
        raise RevisionConflict(cur_rev, int(base_revision))

    editor = str(by or "human")
    tool = is_tool_editor(editor)
    old_lines = cur["lines"]
    new_lines = _payload_lines(payload.get("lines") or [], old_lines, keep_locked_from_old=tool)

    changes = diff_lines(old_lines, new_lines)
    if tool:
        old_locked = {str(l["id"]) for l in old_lines if l.get("locked")}
        touched = set()
        for ch in changes:
            if ch.get("id") in old_locked and ("removed" in ch or ch.get("fields")):
                touched.add(str(ch["id"]))
        if touched:
            raise LockedError(sorted(touched))

    meta = payload.get("meta")
    new_meta = meta if isinstance(meta, dict) else cur["meta"]
    if not changes:
        return {"schema": SCHEMA_VERSION, "meta": new_meta, "revision": cur_rev, "lines": new_lines}, None

    new_rev = cur_rev + 1
    stamp = ts if ts is not None else time.time()
    at_iso = now_iso(stamp)
    changed_ids = {str(ch["id"]) for ch in changes if "removed" not in ch}
    old_by_id = {str(l["id"]): l for l in old_lines if l.get("id")}
    for line in new_lines:
        lid = str(line["id"])
        if lid in changed_ids:
            origin = dict(old_by_id.get(lid, {}).get("origin") or {})
            origin.update({"by": editor, "at": at_iso, "revision": new_rev})
            line["origin"] = origin
        elif lid in old_by_id and isinstance(old_by_id[lid].get("origin"), dict):
            line["origin"] = old_by_id[lid]["origin"]
        if line.get("origin") is None:
            line.pop("origin", None)

    new_script = {"schema": SCHEMA_VERSION, "meta": new_meta, "revision": new_rev, "lines": new_lines}
    entry = {
        "revision": new_rev,
        "base_revision": cur_rev,
        "by": editor,
        "at": at_iso,
        "ts": round(stamp, 3),
        "op": "save",
        "changes": changes,
    }
    return new_script, entry


def changes_since(entries: list[dict], base_revision: int) -> list[dict]:
    """履歴から base_revision より後の変更を平坦化して返す（409 の差分情報）。"""
    out: list[dict] = []
    for e in sorted(entries, key=lambda x: int(x.get("revision") or 0)):
        try:
            rev = int(e.get("revision") or 0)
        except (TypeError, ValueError):
            continue
        if rev <= int(base_revision):
            continue
        for ch in e.get("changes") or []:
            item = {"revision": rev, "by": e.get("by"), "id": ch.get("id"), "index": ch.get("index")}
            if "fields" in ch:
                item["fields"] = ch["fields"]
            if ch.get("added"):
                item["added"] = True
            if ch.get("removed"):
                item["removed"] = True
            out.append(item)
    return out[-50:]


def conflict_body(
    script_path: str | Path,
    current_script: dict | None,
    current_revision: int,
    base_revision: int,
    entries: list[dict] | None = None,
) -> dict:
    """409 revision_conflict のレスポンス本文（現行 revision と最小限の差分）。"""
    cur = normalize_script(current_script)
    changed = changes_since(entries or read_history(history_path(script_path)), base_revision)
    body: dict[str, Any] = {
        "ok": False,
        "error": "revision_conflict",
        "script_path": str(script_path),
        "current_revision": current_revision,
        "base_revision": base_revision,
        "changed": changed,
        "hint": "最新を読み直してから再実行してください（GET /api/project / cutline_list_lines）",
    }
    if not changed:
        # 履歴が無い（旧台本・履歴削除など）場合は現行行の要約を返す
        body["current_lines"] = [
            {"id": l.get("id"), "at": l.get("at"), "text": l.get("text"), "locked": bool(l.get("locked")), "origin": l.get("origin")}
            for l in cur["lines"]
        ]
    return body
