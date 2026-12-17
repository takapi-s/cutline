"""Cutline 同時編集（revision / 楽観ロック / 行ロック / 履歴 / MCP ツール）の probe。

fastapi + httpx が要るので editor-venv の python で実行する（pytest からは subprocess で呼ぶ）:
    editor-venv/bin/python tests/helpers/collab_probe.py
成功時は最終行に {"ok": true, ...} を出す。
"""
from __future__ import annotations

import importlib
import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT  # public 構成（リポジトリルート = プラグインパッケージ）

PKG = _PKG
SERVER_DIR = PKG / "server"
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))
# モジュール import 時に ~/.hermes/cutline を作らないよう、先に一時データ根を指す
os.environ["CUTLINE_DATA_DIR"] = tempfile.mkdtemp(prefix="cutline-data-")

from fastapi.testclient import TestClient  # noqa: E402

# server/ が sys.path 先頭にあるので同梱 app.py が読まれる（repo 直下の app.py ではない）
appmod = importlib.import_module("app")

tmp = Path(tempfile.mkdtemp(prefix="cutline-collab-"))
(tmp / "scripts").mkdir()
(tmp / "media").mkdir()
(tmp / "proj").mkdir()
appmod.ROOT = tmp  # 旧来の許可ルート attr（互換）
appmod.OUTPUT_ROOTS = [tmp]  # _safe(project_dir, OUTPUT_ROOTS) の許可ルート
appmod.PROJECT_ROOTS = [tmp / "scripts"]
appmod.MEDIA_ROOTS = [tmp / "media"]
appmod.AUDIO_ROOTS = [tmp / "audio"]
appmod._probe_size = lambda path: {"width": 1920, "height": 1080, "duration": 12.0}

script_file = tmp / "scripts" / "sample-script.json"
video_file = tmp / "media" / "v.mp4"
video_file.write_bytes(b"x")
project_dir = tmp / "proj"

# 旧台本（revision 無し・id 無し・locked 無し）
script_file.write_text(
    json.dumps(
        {
            "meta": {"voice": "Ono_Anna", "subtitle": {"size": 46, "color": "#FFFFFF"}},
            "lines": [
                {"at": 1.0, "text": "最初の行", "dur": 2.0},
                {"at": 4.0, "text": "二番目の行", "dur": 2.0, "pos": {"x": 10, "y": 20}},
            ],
        },
        ensure_ascii=False,
    ),
    encoding="utf-8",
)

client = TestClient(appmod.app)
Q = {"script_path": str(script_file), "project_dir": str(project_dir), "source_video": str(video_file)}


def payload(lines, base=None, by=None, meta=None):
    body = {"script_path": Q["script_path"], "project_dir": Q["project_dir"], "source_video": Q["source_video"],
            "meta": meta if meta is not None else {"voice": "Ono_Anna", "subtitle": {"size": 46, "color": "#FFFFFF"}},
            "lines": lines}
    if base is not None:
        body["base_revision"] = base
    if by is not None:
        body["by"] = by
    return body


# ---- 1. 旧台本の後方互換（revision 0・id 自動付与） ----
r = client.get("/api/project", params=Q)
assert r.status_code == 200, r.text
proj = r.json()
assert proj["revision"] == 0, proj.get("revision")
assert proj.get("schema") == 1, proj.get("schema")
lines = proj["script"]["lines"]
assert [l["id"] for l in lines] == ["L0001", "L0002"], [l.get("id") for l in lines]
assert all(l["locked"] is False for l in lines)
assert client.get("/api/revision", params={"script_path": Q["script_path"]}).json()["revision"] == 0

# ---- 2. 人（UI）の保存: rev 0 -> 1、id/origin/locked が保存され履歴に残る ----
edit = [dict(l) for l in lines]
edit[0] = {**edit[0], "text": "最初の行（直した）"}
r = client.post("/api/save", json=payload(edit, base=0, by="human"))
assert r.status_code == 200, r.text
out = r.json()
assert out["ok"] is True and out["revision"] == 1 and out["changed"] >= 1, out
saved = json.loads(script_file.read_text(encoding="utf-8"))
assert saved["schema"] == 1, saved.get("schema")
assert saved["revision"] == 1
assert saved["lines"][0]["id"] == "L0001"
assert saved["lines"][0]["origin"]["by"] == "human" and saved["lines"][0]["origin"]["revision"] == 1
assert saved["lines"][0]["origin"]["at"].endswith("Z")
assert saved["lines"][1]["text"] == "二番目の行" and "origin" not in saved["lines"][1]

hist = client.get("/api/history", params={"script_path": Q["script_path"]}).json()
assert hist["revision"] == 1 and len(hist["entries"]) == 1, hist
e0 = hist["entries"][0]
assert e0["revision"] == 1 and e0["base_revision"] == 0 and e0["by"] == "human"
assert e0["changes"][0]["id"] == "L0001" and e0["changes"][0]["fields"]["text"]["to"] == "最初の行（直した）"

# ---- 3. 楽観ロック: 古い base_revision は 409 revision_conflict + 差分 ----
stale = [dict(l) for l in saved["lines"]]
stale[1] = {**stale[1], "text": "古い前提で書いた"}
r = client.post("/api/save", json=payload(stale, base=0, by="human"))
assert r.status_code == 409, (r.status_code, r.text)
conf = r.json()
assert conf["error"] == "revision_conflict", conf
assert conf["current_revision"] == 1 and conf["base_revision"] == 0, conf
assert any(c.get("id") == "L0001" and "text" in (c.get("fields") or {}) for c in conf["changed"]), conf
assert "hint" in conf
assert json.loads(script_file.read_text(encoding="utf-8"))["revision"] == 1, "409 must not write"

# ---- 4. 変更が無い保存は revision を増やさない ----
r = client.post("/api/save", json=payload(saved["lines"], base=1, by="human"))
assert r.status_code == 200 and r.json().get("unchanged") is True and r.json()["revision"] == 1, r.text

# ---- 5. 行ロック: 人はロックでき、ツールは locked 行を変更できない ----
locked_lines = [dict(l) for l in saved["lines"]]
locked_lines[0] = {**locked_lines[0], "locked": True}
r = client.post("/api/save", json=payload(locked_lines, base=1, by="human"))
assert r.status_code == 200 and r.json()["revision"] == 2, r.text
assert json.loads(script_file.read_text(encoding="utf-8"))["lines"][0]["locked"] is True

# サーバ側でも tool の locked 行変更を 409 locked で拒否する
bad = [dict(l) for l in locked_lines]
bad[0] = {**bad[0], "text": "ツールが書き換えた"}
r = client.post("/api/save", json=payload(bad, base=2, by="tool:cutline_update_line"))
assert r.status_code == 409 and r.json()["error"] == "locked", (r.status_code, r.text)
assert r.json()["locked_ids"] == ["L0001"], r.json()

# ---- 6. MCP サーバー / cutline_* ツールの流れ ----
spec = importlib.util.spec_from_file_location("cutline_mcp_probe", SERVER_DIR / "mcp_server.py")
mcp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mcp)


def fake_http_json(path, payload_body=None, method="GET", timeout=300):
    if method == "POST":
        resp = client.request(method, path, json=payload_body)
    else:
        resp = client.request(method, path)
    content_type = resp.headers.get("content-type", "")
    data = resp.json() if "json" in content_type else {"detail": resp.text[:300]}
    if resp.status_code >= 400:
        raise mcp.HttpError(resp.status_code, data)
    return data


mcp.http_json = fake_http_json  # urllib の代わりに TestClient を通す


def call(name, args=None):
    return json.loads(mcp.call_tool(name, args or {}))


# ツールは開く → list_lines に id/locked/revision、locked 行への update/move を拒否
res = call("open_project", {"script_path": Q["script_path"], "project_dir": Q["project_dir"], "source_video": Q["source_video"]})
assert res["ok"] is True and res["revision"] == 2, res
lst = call("list_lines")
assert lst["revision"] == 2
assert [r["id"] for r in lst["lines"]] == ["L0001", "L0002"]
assert lst["lines"][0]["locked"] is True
res = call("update_line", {"index": 0, "text": "AI が触った"})
assert res["ok"] is False and res["error"] == "locked" and res["code"] == "locked", res
res = call("move_line", {"index": 0, "x": 99, "y": 99})
assert res["ok"] is False and res["error"] == "locked", res
# 触っていないので save しても revision は増えない
res = call("save_project")
assert res["ok"] is True and res["revision"] == 2, res

# ロック解除は人（UI の保存経由）だけ
r = client.post("/api/save", json=payload(locked_lines[:0] + [{**locked_lines[0], "locked": False}, locked_lines[1]], base=2, by="human"))
assert r.status_code == 200 and r.json()["revision"] == 3, r.text

# ツール: 開き直して更新 → 保存（origin は tool:cutline_update_line、base_revision で rev+1）
assert call("list_lines")["revision"] == 3
res = call("update_line", {"index": 1, "text": "AI が直した行"})
assert res["ok"] is True and res["id"] == "L0002", res
res = call("save_project")
assert res["ok"] is True and res["revision"] == 4 and res["by"] == "tool:cutline_update_line", res
saved4 = json.loads(script_file.read_text(encoding="utf-8"))
assert saved4["revision"] == 4
assert saved4["lines"][1]["origin"]["by"] == "tool:cutline_update_line"
assert saved4["lines"][1]["origin"]["revision"] == 4
assert saved4["lines"][0]["locked"] is False

# ---- 7. ツールが古い revision のままなら conflict（読み直しを促す） ----
assert call("save_project")["revision"] == 4
res = call("update_line", {"index": 1, "text": "AI の未保存編集"})
assert res["ok"] is True
# 人が先に保存（rev 5）
saved5_lines = [dict(l) for l in saved4["lines"]]
saved5_lines[1] = {**saved5_lines[1], "text": "人が先に直した"}
r = client.post("/api/save", json=payload(saved5_lines, base=4, by="human"))
assert r.status_code == 200 and r.json()["revision"] == 5, r.text
# ツールの次の更新は stale を検知して conflict
res = call("update_line", {"index": 1, "text": "AI が続けて直す"})
assert res["ok"] is False and res["error"] == "revision_conflict", res
assert res["current_revision"] == 5 and res["base_revision"] == 4, res
res = call("save_project")
assert res["ok"] is False and res["error"] == "revision_conflict", res
# list_lines で読み直すとサーバの最新（人の編集）が返る
lst = call("list_lines")
assert lst["revision"] == 5 and lst["lines"][1]["text"] == "人が先に直した", lst
# 読み直し後は再実行できる
res = call("update_line", {"index": 1, "text": "読み直し後に直す"})
assert res["ok"] is True, res
res = call("save_project")
assert res["ok"] is True and res["revision"] == 6, res

# ---- 8. 旧クライアント（id 無し・base_revision 無し）の保存も互換で通る ----
legacy_lines = [{"at": 1.0, "text": "旧クライアント更新", "dur": 2.0}, {"at": 4.0, "text": "二番目の行", "dur": 2.0, "pos": {"x": 10, "y": 20}}]
r = client.post("/api/save", json=payload(legacy_lines))  # base 無し
assert r.status_code == 200 and r.json()["revision"] == 7, r.text
saved7 = json.loads(script_file.read_text(encoding="utf-8"))
assert [l["id"] for l in saved7["lines"]] == ["L0001", "L0002"], "legacy payload keeps ids by index"
assert saved7["lines"][0]["text"] == "旧クライアント更新"

# ---- 9. 同時保存の排他（同じ base_revision の同時 2 save → ちょうど一方 200・他方 409） ----
import threading  # noqa: E402
import time  # noqa: E402

race_file = tmp / "scripts" / "race-script.json"
orig_load = appmod._load


def slow_load(path):
    # 読み込みに 50ms かかる状況を注入（ロックが無ければ両方が rev0 を読んで lost update になる）
    time.sleep(0.05)
    return orig_load(path)


appmod._load = slow_load
race_results = []
try:
    for rnd in range(5):
        race_file.write_text(
            json.dumps({"meta": {"voice": "x"}, "lines": [{"at": 1, "text": "base"}]}, ensure_ascii=False),
            encoding="utf-8",
        )
        hp_race = appmod.collab.history_path(race_file)
        if hp_race.exists():
            hp_race.unlink()
        barrier = threading.Barrier(2)
        out = {}

        def worker(tag):
            body = {
                "script_path": str(race_file),
                "project_dir": str(project_dir),
                "source_video": str(video_file),
                "meta": {"voice": "x"},
                "lines": [{"id": "L0001", "at": 1, "text": "edited by " + tag}],
                "base_revision": 0,
                "by": "human",
            }
            barrier.wait()
            res = appmod.save(appmod.SavePayload(**body))
            if isinstance(res, dict):
                out[tag] = (200, res)
            else:
                out[tag] = (res.status_code, json.loads(res.body.decode("utf-8")))

        ta = threading.Thread(target=worker, args=("A",))
        tb = threading.Thread(target=worker, args=("B",))
        ta.start()
        tb.start()
        ta.join()
        tb.join()
        statuses = sorted(out[k][0] for k in ("A", "B"))
        assert statuses == [200, 409], (rnd, out)
        winner = "A" if out["A"][0] == 200 else "B"
        loser = "B" if winner == "A" else "A"
        assert out[loser][1].get("error") == "revision_conflict", out[loser]
        assert out[loser][1].get("current_revision") == 1 and out[loser][1].get("base_revision") == 0, out[loser]
        final = json.loads(race_file.read_text(encoding="utf-8"))
        assert final["revision"] == 1, (rnd, final.get("revision"))
        assert final["lines"][0]["text"] == "edited by " + winner, (rnd, final["lines"][0])
        hist_race = appmod.collab.read_history(hp_race, limit=50)
        assert len(hist_race) == 1, (rnd, len(hist_race))
        race_results.append(f"{winner}:200/{loser}:409 rev={final['revision']}")
finally:
    appmod._load = orig_load

# ---- 10. schema: 1 の保存経路（schema 無し旧台本への save/add_lines/replace_block） ----
unchanged_script = tmp / "scripts" / "schema-unchanged-script.json"
unchanged_script.write_text(json.dumps({
    "meta": {"voice": "Ono_Anna"},
    "lines": [{"at": 1.0, "text": "same", "dur": 2.0}],
}, ensure_ascii=False), encoding="utf-8")
r = client.post("/api/save", json={
    "script_path": str(unchanged_script), "project_dir": str(project_dir), "source_video": str(video_file),
    "meta": {"voice": "Ono_Anna"}, "lines": [{"at": 1.0, "text": "same", "dur": 2.0}],
    "base_revision": 0, "by": "human",
})
assert r.status_code == 200, r.text
disk_u = json.loads(unchanged_script.read_text(encoding="utf-8"))
assert disk_u.get("schema") == 1 and disk_u["revision"] == 0, (r.json(), disk_u)

add_script = tmp / "scripts" / "schema-add-script.json"
add_script.write_text(json.dumps({
    "meta": {"voice": "Ono_Anna"},
    "lines": [{"at": 1.0, "text": "base"}],
}, ensure_ascii=False), encoding="utf-8")
r = client.post("/api/add_lines", json={
    "script_path": str(add_script), "project_dir": str(project_dir), "source_video": str(video_file),
    "lines": [{"at": 2.0, "text": "added"}], "base_revision": 0,
})
assert r.status_code == 200, r.text
assert json.loads(add_script.read_text(encoding="utf-8")).get("schema") == 1

rep_script = tmp / "scripts" / "schema-replace-script.json"
rep_script.write_text(json.dumps({
    "meta": {"voice": "Ono_Anna"},
    "lines": [{"at": 1.0, "text": "old"}, {"at": 3.0, "text": "keep"}],
}, ensure_ascii=False), encoding="utf-8")
r = client.post("/api/replace_block", json={
    "script_path": str(rep_script), "project_dir": str(project_dir), "source_video": str(video_file),
    "start": 0.0, "end": 2.0, "lines": [{"at": 1.5, "text": "new"}], "base_revision": 0,
})
assert r.status_code == 200, r.text
assert json.loads(rep_script.read_text(encoding="utf-8")).get("schema") == 1

# ---- 11. 未知 schema=99 は読み込み・保存の全 API 経路で 422 + schema 値を含む ----
bad_script = tmp / "scripts" / "schema99-script.json"
bad_script.write_text(json.dumps({"schema": 99, "meta": {"voice": "x"}, "lines": [{"at": 1.0, "text": "x"}], "revision": 1}),
                      encoding="utf-8")
checks_99 = [
    ("project", client.get("/api/project", params={
        "script_path": str(bad_script), "project_dir": str(project_dir), "source_video": str(video_file)})),
    ("revision", client.get("/api/revision", params={"script_path": str(bad_script)})),
    ("history", client.get("/api/history", params={"script_path": str(bad_script)})),
    ("line_audio", client.get("/api/line_audio", params={
        "project_dir": str(project_dir), "index": 0, "script_path": str(bad_script)})),
    ("save", client.post("/api/save", json={
        "script_path": str(bad_script), "project_dir": str(project_dir), "source_video": str(video_file),
        "meta": {"voice": "x"}, "lines": [], "base_revision": 1})),
    ("add_lines", client.post("/api/add_lines", json={
        "script_path": str(bad_script), "project_dir": str(project_dir), "source_video": str(video_file),
        "lines": [{"at": 2.0, "text": "x"}], "base_revision": 1})),
    ("replace_block", client.post("/api/replace_block", json={
        "script_path": str(bad_script), "project_dir": str(project_dir), "source_video": str(video_file),
        "start": 0.0, "end": 2.0, "lines": [{"at": 1.5, "text": "y"}], "base_revision": 1})),
    ("render", client.post("/api/render", json={
        "script_path": str(bad_script), "project_dir": str(project_dir), "source_video": str(video_file)})),
    ("projects", client.get("/api/projects")),
]
for name, resp in checks_99:
    assert resp.status_code == 422, (name, resp.status_code, resp.text[:300])
    assert "99" in resp.text and "schema" in resp.text, (name, resp.text[:300])
# 保存 payload 自体に schema: 99 を載せても拒否（既存 schema1 台本に対して）
r_payload99 = client.post("/api/save", json={
    "schema": 99, "script_path": Q["script_path"], "project_dir": Q["project_dir"], "source_video": Q["source_video"],
    "meta": {"voice": "Ono_Anna"}, "lines": [], "base_revision": 7, "by": "human",
})
assert r_payload99.status_code == 422 and "99" in r_payload99.text, r_payload99.text[:300]
r_new99 = client.post("/api/new_script", json={"name": "schema99-new", "source_video": str(video_file), "schema": 99})
assert r_new99.status_code == 422 and "99" in r_new99.text and not (tmp / "scripts" / "schema99-new-script.json").exists(), r_new99.text[:300]

print(json.dumps({"ok": True, "revision": 7, "schema": 1, "schema_errors": len(checks_99) + 2,
                  "history": len(client.get('/api/history', params={'script_path': Q['script_path'], 'limit': 50}).json()["entries"]), "race": race_results}))
