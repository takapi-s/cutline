"""cutline エージェントツールのスキーマ（LLM が読む定義）。

同梱の MCP サーバー（server/mcp_server.py）と同じ 9 操作を Hermes ツールとして出す。
名前はコアのツールと衝突しないよう cutline_ を前置する。
"""
from __future__ import annotations

OPEN_PROJECT = {
    "name": "cutline_open_project",
    "description": (
        "Cutline（字幕エディタ）で台本JSON・元動画・作業ディレクトリ（voice.wav/lines）を開く。"
        "以後の cutline_* ツールはこの対象を編集する。"
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "script_path": {"type": "string", "description": "台本JSONの絶対パス"},
            "project_dir": {"type": "string", "description": "voice.wav と lines/ がある作業ディレクトリ"},
            "source_video": {"type": "string", "description": "元動画の絶対パス"},
        },
        "required": ["script_path", "project_dir", "source_video"],
    },
}

LIST_LINES = {
    "name": "cutline_list_lines",
    "description": "開いている台本の行一覧（index, id, at, dur, text, pos, locked, origin）と revision を返す。",
    "parameters": {"type": "object", "properties": {}},
}

UPDATE_LINE = {
    "name": "cutline_update_line",
    "description": "1行の文言・開始秒・文字サイズ・色を変更する（保存は cutline_save_project）。locked の行は error=locked で拒否、台本が外部更新されていれば revision_conflict を返すので読み直す。",
    "parameters": {
        "type": "object",
        "properties": {
            "index": {"type": "integer", "description": "0始まりの行番号"},
            "text": {"type": "string"},
            "at": {"type": "number", "description": "開始秒"},
            "size": {"type": "integer", "description": "文字サイズ"},
            "color": {"type": "string", "description": "#RRGGBB"},
        },
        "required": ["index"],
    },
}

MOVE_LINE = {
    "name": "cutline_move_line",
    "description": "字幕の位置を動画ピクセル座標（左上原点）で指定する。locked の行は error=locked で拒否。",
    "parameters": {
        "type": "object",
        "properties": {
            "index": {"type": "integer"},
            "x": {"type": "integer"},
            "y": {"type": "integer"},
        },
        "required": ["index", "x", "y"],
    },
}

ADD_LINES = {
    "name": "cutline_add_lines",
    "description": (
        "台本に行を追加する（lines=[{at, text, size?, color?, pos?}] を複数まとめて可）。"
        "id は自動採番（一意）・at 昇順の位置に挿入・origin を記録し、既存の locked 行には影響しない。"
        "save=true（既定）なら保存まで行い base_revision の楽観ロックに従う（409 は error=revision_conflict なので"
        " cutline_list_lines で読み直してから再実行）。save=false は編集のみで後で cutline_save_project。"
        "返り値: added（id/at/text）, added_ids, added_count, revision, lines（総行数）, saved。"
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "lines": {
                "type": "array",
                "description": "追加する行（at=開始秒・text=文言は必須、size/color/pos は任意）",
                "items": {
                    "type": "object",
                    "properties": {
                        "at": {"type": "number", "description": "開始秒"},
                        "text": {"type": "string", "description": "字幕文言"},
                        "size": {"type": "integer", "description": "文字サイズ"},
                        "color": {"type": "string", "description": "#RRGGBB"},
                        "pos": {"type": "object", "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}}},
                    },
                    "required": ["at", "text"],
                },
            },
            "save": {"type": "boolean", "description": "true（既定）で即保存、false は編集のみ"},
        },
        "required": ["lines"],
    },
}

REPLACE_BLOCK = {
    "name": "cutline_replace_block",
    "description": (
        "start <= at < end の範囲の行を渡した lines に置き換える（範囲内の未ロック行を削除して新規追加。"
        "locked の行は範囲内でも残し skipped_locked_ids で返す）。1 リクエスト＝1 保存で原子的"
        "（base_revision 楽観ロック、409 は error=revision_conflict）。save=false は編集のみ。"
        "返り値: removed_ids, removed_count, added（id/at/text）, added_count, skipped_locked_ids,"
        " skipped_locked_count, revision, lines, saved。"
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "start": {"type": "number", "description": "置換範囲の開始秒（含む）"},
            "end": {"type": "number", "description": "置換範囲の終了秒（含まない）"},
            "lines": {
                "type": "array",
                "description": "範囲内に置く新しい行（空配列なら範囲内の未ロック行を削除）",
                "items": {
                    "type": "object",
                    "properties": {
                        "at": {"type": "number"},
                        "text": {"type": "string"},
                        "size": {"type": "integer"},
                        "color": {"type": "string"},
                        "pos": {"type": "object", "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}}},
                    },
                    "required": ["at", "text"],
                },
            },
            "save": {"type": "boolean", "description": "true（既定）で即保存、false は編集のみ"},
        },
        "required": ["start", "end", "lines"],
    },
}

SAVE_PROJECT = {
    "name": "cutline_save_project",
    "description": "編集内容を台本JSONへ保存する（base_revision による楽観ロック。409 revision_conflict なら読み直して再実行。バックアップ自動作成）。",
    "parameters": {"type": "object", "properties": {}},
}

RENDER = {
    "name": "cutline_render",
    "description": "保存済み内容で再レンダリングを開始し job_id を返す。音量・BGM は台本JSONの meta.audio に従う。",
    "parameters": {
        "type": "object",
        "properties": {
            "start": {"type": "number", "description": "切り出し開始秒（既定0）"},
            "length": {"type": "number", "description": "切り出し長さ秒"},
            "game_volume": {"type": "number", "description": "ゲーム音の音量（省略時は meta.audio / 0.30）"},
            "mix_only": {"type": "boolean", "description": "音声を再生成せずミックスだけやり直す"},
            "out_name": {"type": "string", "description": "出力ファイル名（既定 render.mp4）"},
        },
    },
}

JOB_STATUS = {
    "name": "cutline_job_status",
    "description": "レンダリングジョブの状態（status, elapsed, tail, out）を返す。",
    "parameters": {
        "type": "object",
        "properties": {"job_id": {"type": "string"}},
        "required": ["job_id"],
    },
}

ALL = [OPEN_PROJECT, LIST_LINES, UPDATE_LINE, MOVE_LINE, ADD_LINES, REPLACE_BLOCK, SAVE_PROJECT, RENDER, JOB_STATUS]
