"""End-to-end probe for cutline_add_lines / cutline_replace_block / ID allocation.

Runs under an interpreter with fastapi + httpx (editor-venv python):
    editor-venv/bin/python tests/helpers/edit_tools_probe.py

Uses a temp data dir and TestClient only (no network, never touches ~/.hermes or 8770).
Covers:
  - add_lines(save=True): adds rows, unique ids, locked rows untouched, origin/history/backup like save
  - add_lines(save=False) + save_project
  - replace_block: removes only unlocked rows in [start,end), reports skipped_locked_ids, 1 save
  - replace_block(save=False) + save_project
  - 409 revision_conflict from stale state, bad request validation
  - mixed payload (existing explicit ids + id-less new rows) via /api/save -> all ids unique, existing kept
Prints a JSON summary on the last line; exit 0 only when all checks pass.
"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT  # public 構成（リポジトリルート = プラグインパッケージ）
SERVER_DIR = _PKG / "server"

tmp = Path(tempfile.mkdtemp(prefix="cutline-edit-tools-"))
os.environ["CUTLINE_DATA_DIR"] = str(tmp / "data")
os.environ["CUTLINE_PROJECTS_DIR"] = str(tmp / "data" / "projects")
for k in ("CUTLINE_MEDIA_ROOTS", "CUTLINE_PROJECT_ROOTS", "CUTLINE_AUDIO_ROOTS"):
    os.environ.pop(k, None)
data = tmp / "data"
(data / "scripts").mkdir(parents=True)
(data / "projects").mkdir(parents=True)
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(SERVER_DIR))

from fastapi.testclient import TestClient  # noqa: E402

spec = importlib.util.spec_from_file_location("cutline_edit_app_probe", SERVER_DIR / "app.py")
appmod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(appmod)
appmod._probe_size = lambda path: {"width": 1720, "height": 720, "duration": 30.0}
client = TestClient(appmod.app)

video = data / "v.mp4"
video.write_bytes(b"video")
project_dir = data / "projects" / "p1"
project_dir.mkdir(parents=True, exist_ok=True)
script_file = data / "scripts" / "edit-script.json"
initial = {
    "meta": {"voice": "x"},
    "revision": 0,
    "lines": [
        {"id": "L0001", "at": 1.0, "text": "l1", "locked": True},
        {"id": "L0002", "at": 3.0, "text": "l2", "locked": False},
        {"id": "L0003", "at": 5.0, "text": "l3", "locked": False},
    ],
}
script_file.write_text(json.dumps(initial, ensure_ascii=False), encoding="utf-8")

mspec = importlib.util.spec_from_file_location("cutline_edit_mcp_probe", SERVER_DIR / "mcp_server.py")
mcp = importlib.util.module_from_spec(mspec)
mspec.loader.exec_module(mcp)


def fake_http_json(path, payload_body=None, method="GET", timeout=300):
    if method == "POST":
        resp = client.request(method, path, json=payload_body)
    else:
        resp = client.request(method, path)
    ct = resp.headers.get("content-type", "")
    body = resp.json() if "json" in ct else {"detail": resp.text[:300]}
    if resp.status_code >= 400:
        raise mcp.HttpError(resp.status_code, body)
    return body


mcp.http_json = fake_http_json

results: list[tuple[str, bool, str]] = []


def check(name: str, cond, extra: str = "") -> None:
    results.append((name, bool(cond), extra))


def call(name: str, args: dict | None = None) -> dict:
    return json.loads(mcp.call_tool(name, args or {}))


def disk() -> dict:
    return json.loads(script_file.read_text(encoding="utf-8"))


Q = {"script_path": str(script_file), "project_dir": str(project_dir), "source_video": str(video)}
res = call("open_project", Q)
check("open_project", res["ok"] is True and res["revision"] == 0, str(res))

# ---- 1. add_lines(save=True) ----
add = call("add_lines", {"lines": [
    {"at": 4.0, "text": "mid"},
    {"at": 0.2, "text": "head", "size": 50, "color": "#FFFFFF", "pos": {"x": 10, "y": 20}},
]})
check("add_lines ok", add.get("ok") is True and add.get("added_count") == 2, str(add)[:300])
check("add_lines revision bumped", add.get("revision") == 1, str(add)[:300])
check("add_lines total lines", add.get("lines") == 5, str(add)[:300])
check("add_lines returns ids", len(add.get("added_ids") or []) == 2 and all(add.get("added_ids")), str(add))
d = disk()
ids = [l["id"] for l in d["lines"]]
check("disk ids unique", len(ids) == 5 and len(set(ids)) == 5, str(ids))
check("disk order by at (inserted)", [l["text"] for l in d["lines"]] == ["head", "l1", "l2", "mid", "l3"], str([l["text"] for l in d["lines"]]))
check("disk revision=1", d.get("revision") == 1)
by_text = {l["text"]: l for l in d["lines"]}
check("existing locked untouched", by_text["l1"].get("locked") is True and by_text["l1"]["id"] == "L0001", str(by_text["l1"]))
check("new lines unlocked + fields", by_text["head"].get("locked") is False and by_text["head"].get("size") == 50
      and by_text["head"].get("color") == "#FFFFFF" and by_text["head"].get("pos") == {"x": 10, "y": 20}, str(by_text["head"]))
check("new line ids fresh", all(by_text[t]["id"] not in ("L0001", "L0002", "L0003") for t in ("head", "mid")),
      str([by_text["head"]["id"], by_text["mid"]["id"]]))
check("new line origin by tool", by_text["head"].get("origin", {}).get("by") == "tool:cutline_add_lines"
      and by_text["head"].get("origin", {}).get("revision") == 1, str(by_text["head"].get("origin")))
check("added list matches disk", sorted(a["id"] for a in add["added"]) == sorted([by_text["head"]["id"], by_text["mid"]["id"]]), str(add.get("added")))
hist = [json.loads(line) for line in (data / "scripts" / "edit-script.history.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
check("history by tool:cutline_add_lines", hist and hist[-1].get("by") == "tool:cutline_add_lines" and hist[-1].get("revision") == 1, str(hist[-1:]))
check("backup created", any(p.name.startswith("edit-script.bak-") for p in (data / "scripts").iterdir()), str(list(p.name for p in (data / "scripts").iterdir())))

# ---- 2. add_lines(save=False) then save_project ----
local = call("add_lines", {"lines": [{"at": 9.0, "text": "later"}], "save": False})
check("add_lines save=False ok", local.get("ok") is True and local.get("saved") is False and local.get("revision") == 1, str(local))
check("save=False not written", all(l["text"] != "later" for l in disk()["lines"]) and disk()["revision"] == 1)
sv = call("save_project")
check("save_project persists local add", sv.get("ok") is True and sv.get("revision") == 2, str(sv))
d = disk()
by_text = {l["text"]: l for l in d["lines"]}
check("later row on disk after save_project", "later" in by_text and by_text["later"].get("origin", {}).get("by") == "tool:cutline_add_lines", str(by_text.get("later")))
check("save_project history by carries tool", [json.loads(x) for x in (data / "scripts" / "edit-script.history.jsonl").read_text(encoding="utf-8").splitlines()][-1].get("by") == "tool:cutline_add_lines")

# ---- 3. replace_block(save=True) ----
before_ids = [l["id"] for l in d["lines"]]
rep = call("replace_block", {"start": 0.0, "end": 6.0, "lines": [
    {"at": 0.5, "text": "r1"},
    {"at": 2.0, "text": "r2"},
    {"at": 4.5, "text": "r3"},
]})
check("replace_block ok", rep.get("ok") is True and rep.get("revision") == 3, str(rep)[:400])
check("replace_block removed_count", rep.get("removed_count") == 4, str(rep)[:400])
check("replace_block added_count", rep.get("added_count") == 3, str(rep)[:400])
check("replace_block skipped locked reported", rep.get("skipped_locked_ids") == ["L0001"] and rep.get("skipped_locked_count") == 1, str(rep)[:400])
d = disk()
by_text = {l["text"]: l for l in d["lines"]}
check("replace_block disk texts", [l["text"] for l in d["lines"]] == ["r1", "l1", "r2", "r3", "later"], str([l["text"] for l in d["lines"]]))
check("replace_block kept locked row", by_text["l1"]["id"] == "L0001" and by_text["l1"].get("locked") is True)
ids = [l["id"] for l in d["lines"]]
check("replace_block ids unique", len(ids) == len(set(ids)) == 5, str(ids))
check("replace_block new ids fresh", all(by_text[t]["id"] not in before_ids for t in ("r1", "r2", "r3")), str([by_text[t]["id"] for t in ("r1", "r2", "r3")]))
check("replace_block history", [json.loads(x) for x in (data / "scripts" / "edit-script.history.jsonl").read_text(encoding="utf-8").splitlines()][-1].get("by") == "tool:cutline_replace_block")
check("replace_block one save increment", d["revision"] == 3)

# ---- 4. replace_block(save=False) then save_project ----
local2 = call("replace_block", {"start": 8.0, "end": 10.0, "lines": [], "save": False})
check("replace_block save=False ok", local2.get("ok") is True and local2.get("saved") is False and local2.get("removed_count") == 1
      and local2.get("removed_ids") == [by_text["later"]["id"]] and local2.get("revision") == 3, str(local2)[:400])
check("save=False replace not written", any(l["text"] == "later" for l in disk()["lines"]))
sv2 = call("save_project")
d = disk()
check("save_project persists replace_block", sv2.get("ok") is True and sv2.get("revision") == 4 and all(l["text"] != "later" for l in d["lines"]), str(sv2))
check("save_project replace history by", [json.loads(x) for x in (data / "scripts" / "edit-script.history.jsonl").read_text(encoding="utf-8").splitlines()][-1].get("by") == "tool:cutline_replace_block")

# ---- 5. 409 conflict (stale state after external save) ----
local3 = call("add_lines", {"lines": [{"at": 12.0, "text": "pending"}], "save": False})
check("dirty edit staged", local3.get("ok") is True and local3.get("saved") is False, str(local3))
lines_now = [dict(l) for l in d["lines"]]
lines_now[-1] = {**lines_now[-1], "text": lines_now[-1]["text"] + "!"}
r = client.post("/api/save", json={**Q, "meta": d["meta"], "lines": lines_now, "base_revision": 4, "by": "human"})
check("external save bumps revision", r.status_code == 200 and r.json().get("revision") == 5, r.text[:300])
conf_add = call("add_lines", {"lines": [{"at": 13.0, "text": "conflicted"}]})
check("add_lines stale -> revision_conflict", conf_add.get("ok") is False and conf_add.get("error") == "revision_conflict" and "hint" in conf_add, str(conf_add)[:400])
check("conflict did not write", disk()["revision"] == 5 and all(l["text"] != "conflicted" for l in disk()["lines"]))
# fresh state, then replace_block against a stale HTTP base directly
r = client.post("/api/replace_block", json={**Q, "start": 0, "end": 1, "lines": [], "base_revision": 4, "by": "tool:cutline_replace_block"})
check("replace_block endpoint stale -> 409", r.status_code == 409 and r.json().get("error") == "revision_conflict", r.text[:300])
# stale state (dirty) also blocks replace_block at tool level
conf_rep = call("replace_block", {"start": 0, "end": 1, "lines": []})
check("replace_block stale -> revision_conflict", conf_rep.get("ok") is False and conf_rep.get("error") == "revision_conflict", str(conf_rep)[:300])

# 競合後は読み直して状態をリセット（dirty/stale を解消）
res = call("open_project", Q)
check("reopen after conflict", res["ok"] is True and res["revision"] == 5, str(res))

# ---- 6. validation ----
bad1 = call("add_lines", {"lines": []})
check("add_lines empty -> bad_request", bad1.get("ok") is False and bad1.get("error") == "bad_request", str(bad1))
bad2 = call("add_lines", {"lines": [{"text": "missing at"}]})
check("add_lines invalid line -> bad_request", bad2.get("ok") is False and bad2.get("error") == "bad_request", str(bad2))
bad3 = call("replace_block", {"start": 5, "end": 1, "lines": []})
check("replace_block end<start -> bad_request", bad3.get("ok") is False and bad3.get("error") == "bad_request", str(bad3))

# ---- 7. mixed payload via /api/save: unique ids, existing ids unchanged ----
sv = call("save_project")
d = disk()
check("clean state saved", sv.get("ok") is not False, str(sv))
base_lines = [dict(l) for l in d["lines"]]
mixed = []
for i, l in enumerate(base_lines):
    mixed.append({"id": l["id"], "at": l["at"], "text": l["text"], "locked": l.get("locked", False)})
    mixed.append({"at": float(l["at"]) + 0.1, "text": f"mix-{i}"})
r = client.post("/api/save", json={**Q, "meta": d["meta"], "lines": mixed, "base_revision": d["revision"], "by": "human"})
check("mixed payload save 200", r.status_code == 200, r.text[:400])
after = before_mixed = disk()
ids_after = [l["id"] for l in after["lines"]]
check("mixed payload unique ids", len(ids_after) == len(mixed) and len(set(ids_after)) == len(ids_after), str(ids_after))
by_text2 = {l["text"]: l for l in after["lines"]}
check("mixed payload keeps existing ids", all(by_text2[l["text"]]["id"] == l["id"] for l in base_lines), str([(l["text"], by_text2[l["text"]]["id"], l["id"]) for l in base_lines]))
mix_ids = [by_text2[f"mix-{i}"]["id"] for i in range(len(base_lines))]
check("mixed payload new ids unique & fresh", len(set(mix_ids)) == len(mix_ids) and all(m not in {l["id"] for l in base_lines} for m in mix_ids), str(mix_ids))

failed = [n for n, ok, _ in results if not ok]
print(json.dumps({
    "ok": not failed,
    "passed": len(results) - len(failed),
    "total": len(results),
    "failed": failed,
    "detail": [{"name": n, "extra": e} for n, ok, e in results if not ok],
}, ensure_ascii=False))
sys.exit(0 if not failed else 1)
