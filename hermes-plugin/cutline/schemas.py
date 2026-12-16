"""cutline エージェントツールのスキーマ（LLM が読む定義）。

既存の MCP サーバー（editor/mcp_server.py）と同じ 7 操作を Hermes ツールとして出す。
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

ALL = [OPEN_PROJECT, LIST_LINES, UPDATE_LINE, MOVE_LINE, SAVE_PROJECT, RENDER, JOB_STATUS]
