# Cutline データ形式（フォーマット仕様）

Cutline が読み書きする台本 JSON・TTS 設定・プロジェクトディレクトリの正規形をまとめる。現行の台本スキーマは **`schema: 1`**。

## 1. 台本 JSON（`<CUTLINE_DATA_DIR>/scripts/<slug>-script.json`）

UTF-8 の JSON。トップレベルは次の形を正規形とする（`cutline_collab.normalize_script` の出力）。

```json
{
  "schema": 1,
  "meta": {
    "source_video": "/path/to/source.mp4",
    "project_dir": "/path/to/data/projects/demo-render",
    "audio": {
      "voice_db": 0.0,
      "game_volume": 0.3,
      "ducking": true,
      "bgm": {
        "path": null,
        "volume": 0.15,
        "loop": true,
        "fade_in": 1.5,
        "fade_out": 1.5
      }
    },
    "tts": {
      "providerId": "irodori-openai",
      "model": "irodori-tts",
      "voice_mode": "id",
      "voice": "none",
      "speed": 1.0
    }
  },
  "revision": 3,
  "lines": [
    {
      "id": "L0001",
      "at": 0.0,
      "text": "字幕テキスト",
      "locked": false,
      "origin": {
        "by": "human",
        "at": "2026-12-18T00:00:00Z",
        "revision": 3
      },
      "pos": { "x": 960, "y": 900 },
      "size": 46,
      "color": "#FFFFFF"
    }
  ]
}
```

### トップレベル

| フィールド | 型 | 説明 |
|---|---|---|
| `schema` | integer | 台本スキーマ版。現行は `1`。保存・正規化時は常に `schema: 1` を出力する。 |
| `meta` | object | プロジェクト紐付け・音声設定・TTS 設定など（下記）。未知のキーは保存時に保持される。 |
| `revision` | integer | 楽観ロック用のプロジェクト revision（欠落・不正値は `0` とみなす）。 |
| `lines` | array | 字幕行の配列（下記）。 |

#### 後方互換と未知スキーマ

- `schema` が無い旧台本は **`schema: 1` として読める**（正規化結果には `schema: 1` が付く）。
- `schema` が `1` 以外（例: `99`、非整数、真偽値など）の台本は **未対応** として扱う。
  - 読み込み・保存のすべての API 経路（`/api/project`・`/api/revision`・`/api/history`・`/api/projects`・`/api/line_audio`・`/api/save`・`/api/new_script`・`/api/add_lines`・`/api/replace_block`・`/api/render`）で HTTP **422** を返し、本文に schema 値とエラー理由を含める。
  - エラー本文の形:

```json
{
  "ok": false,
  "error": "unsupported_schema",
  "schema": 99,
  "supported_schema": 1,
  "message": "未対応の台本 schema です: schema=99（対応している schema は 1 です）"
}
```

- 保存 payload（`POST /api/save` / `/api/new_script` / `/api/add_lines` / `/api/replace_block`）に `schema: 99` を明示した場合も同じ 422 で拒否する。
- 旧台本を保存すると、**変更の有無にかかわらず** 書き込み時に `schema: 1` の正規形へ更新される（行の変更が無い場合は revision を増やさない）。

### `lines[]`

| フィールド | 型 | 説明 |
|---|---|---|
| `id` | string | 行の安定 ID（`L0001` 形式）。id の無い旧台本には決定的に補完される。 |
| `at` | number | 開始秒（0 以上）。 |
| `text` | string | 字幕・ナレーション文言。 |
| `locked` | boolean | `true` の行はツール（`tool:` / `model:` 由来）から変更・削除できない。人は変更できる。 |
| `origin` | object | 最終変更者。`by`（`human` / `tool:...` / `model:...`）、`at`（UTC ISO8601）、`revision`。 |
| `dur` | number（任意） | 行音声の実尺（参考値）。再計算・表示用で、保存の同一判定では無視される。 |
| `pos` | object（任意） | 字幕位置 `{ "x": int, "y": int }`（動画ピクセル座標）。 |
| `size` | integer（任意） | 字幕サイズ（px）。 |
| `color` | string（任意） | 字幕色（`#RRGGBB`）。 |

- 行の順序は `lines` 配列順。`add_lines` / `replace_block` は `at` 昇順の位置へ挿入する。
- `add_lines` / `replace_block` の新規行は `id` を自動採番（既存・削除行の最大値+1）し、`locked: false` で追加する。
- `origin` は変更された行にのみ更新・付与される。

### `meta`

| フィールド | 説明 |
|---|---|
| `source_video` | 元動画の絶対パス（許可ルート `CUTLINE_MEDIA_ROOTS` 配下）。 |
| `project_dir` | 作業ディレクトリの絶対パス（既定 `<CUTLINE_DATA_DIR>/projects/<slug>-render`）。 |
| `audio` | ミックス設定。`voice_db`（-24〜12 dB）、`game_volume`（0〜2）、`ducking`（bool）、`bgm`（`path` / `volume` 0〜2 / `loop` / `fade_in` / `fade_out`）。 |
| `tts` | 台本で使う TTS 設定。`providerId`、`model`、`voice_mode`（`id` / `caption` / `ref`）、`voice`、`voice_caption`、`style_caption`、`ref_wav`、`speed`。`ref_wav` は絶対パスで、`CUTLINE_TTS_REF_ROOTS` が設定されている場合はその配下のみ許可。 |
| `subtitle` | 旧形式の既定字幕設定（`size` / `color`）。行に値が無い場合のフォールバック。 |
| `voice` / `instruct` | 旧 Qwen 互換の声・指示。`meta.tts` が無い旧台本で使う。 |

### revision・履歴・バックアップ

- `POST /api/save` は `base_revision` による楽観ロックを行う。現行 revision と不一致なら 409 `revision_conflict` を返し、ファイルは書き換えない。
- 変更が反映された保存は revision を +1 し、`origin` 更新と履歴を記録する。
- 台本と同じディレクトリに次の付随ファイルを置く:
  - `<stem>.history.jsonl` — 1 行 1 エントリの JSONL 履歴（`revision`, `base_revision`, `by`, `at`, `changes` 等）
  - `<stem>.bak-YYYYMMDD-HHMMSS.json` — 書き込み前のバックアップ
  - `<stem>.json.save.lock` — 保存排他用ロックファイル（削除しない）
- 保存は同一ディレクトリの一時ファイルに書いて `os.replace` する原子的書き込み。

## 2. TTS 設定（`<CUTLINE_DATA_DIR>/tts.json`）

プロバイダ登録簿。UTF-8 の JSON で、正規形は次の形。

```json
{
  "schema": 1,
  "revision": 2,
  "providers": {
    "irodori-openai": {
      "id": "irodori-openai",
      "kind": "irodori-openai",
      "name": "Irodori-TTS",
      "base_url": "http://127.0.0.1:8088",
      "model": "irodori-tts",
      "api_key_env": "IRODORI_API_KEY",
      "enabled": true,
      "supports_speed": true,
      "start_command": [],
      "stop_command": [],
      "start_timeout_seconds": 300,
      "idle_stop_seconds": 600,
      "updated_at": "2026-12-18T00:00:00Z"
    }
  }
}
```

- `schema`: 現行 `1`。`revision`: プロバイダ設定の更新番号（保存ごとに +1）。
- `providers`: プロバイダ ID をキーにしたオブジェクト（`irodori-openai` / `qwen3tts` / `openai` / `irodori-cpu` / `voicevox`）。旧形式の配列も読み込み時は ID キーのオブジェクトへ正規化される。
- `irodori-cpu`（Irodori CPU（内蔵））は `kind: "irodori-openai"` と同じ `/v1/audio/speech` 互換で、`model` 既定 `irodori-tts-v5-mf`、`base_url` は保存値 `""`（内部管理）に固定、`api_key_env` と `start_command` / `stop_command` は空に正規化される。`start_timeout_seconds` / `idle_stop_seconds` は通常プロバイダと同じく保存できる。テンプレートは未設定状態で一覧に現れ、保存すると `providers["irodori-cpu"]` に `configured: true` として現れる。旧プロバイダの保存形・設定順・デフォルト選択は変えない。
- `meta.tts` で `providerId: "irodori-cpu"` を使う場合、`voice_mode` は `id` のみ、`voice` は登録済み声名（例: `qwen-ref`、または `none`）を必須とする（`voice_caption` / `ref_wav` は拒否）。
- `base_url`: `http://` または `https://` のみ。userinfo（`user:pass@`）・制御文字・クラウドメタデータ IP/ホストは拒否。
- `api_key_env`: API キーを **保存するのではなく**、キーを格納した環境変数名だけを記録する（値は保存しない）。API 応答では `api_key_env` と `api_key_env_set`（環境変数が設定済みかの真偽値）だけを返し、キー本体や値は返さない。
- `start_command` / `stop_command`: argv の配列（または argv 文字列をパースしたもの）。先頭トークンは許可されたもの（`ssh` / `powershell` / `pwsh` / `cmd` / `bash` 等）のみ、`shell=True` は使用しない。コマンド内容はログやエラー応答に含めない。`start_command` 失敗時の応答は終了コード等の要約のみ。
- API の `GET /api/tts/providers` / `POST /api/tts/providers` は `{"ok": true, "schema": 1, "revision": N, "providers": [...]}` を返す。

### 2.1 内蔵 irodori-cpu のデータ（`<CUTLINE_DATA_DIR>/tts/irodori-cpu/`）

```text
<CUTLINE_DATA_DIR>/tts/irodori-cpu/
├── bin/irodori-cpu             # 取得したバイナリ（無ければ ~/.local/bin を利用、初回に Releases から取得）
├── voices/<name>.wav           # 参照音声（利用者が置く）
├── voices/<name>.voice.gguf    # 上記 wav から生成した登録用ボイスファイル
└── serve.log                   # 内蔵 serve の stdout/stderr（追記）
```

- モデルキャッシュは `~/.cache/speech.cpp/models`（`CUTLINE_IRODORI_CPU_CACHE_DIR` で上書き可）。初回は `irodori-cpu pull irodori-tts-v5-mf`（約 1.7GB）を実行する。
- serve は loopback の空きポートで起動し、`GET /health` が `{"status":"ok"}` を返すまで待つ。プロセスは 1 データディレクトリに 1 本で detach され、`idle_stop_seconds` 経過で `tts_cpu` が停止する。
- `tts.json` の `base_url` には動的ポートを保存しない（実行時に `http://127.0.0.1:<port>` を解決）。

## 3. プロジェクトディレクトリ構成

`meta.project_dir`（既定 `<CUTLINE_DATA_DIR>/projects/<slug>-render`）は再レンダー成果物と音声キャッシュを保持する。

```text
<project_dir>/
├── lines/
│   └── NNN-<hash>.wav      # 行音声（1始まりの行番号 + 現在のテキスト/TTS設定のハッシュ）
├── voice.wav               # 全行を並べたナレーショントラック（24kHz mono PCM16）
├── voice.meta.json         # voice.wav のキャッシュ検証情報（signature/config_digest/providerId 等）
├── commentary.srt          # 字幕（SRT）
├── commentary.ass          # 字幕位置・サイズ・色を反映した ASS（字幕焼き込み用）
├── render.mp4              # 完成動画（映像 + ミックス音声）
└── render-<job_id>.log     # レンダージョブのログ（stdout/stderr）
```

- `lines/NNN-<hash>.wav`:
  - `NNN` は 1 始まりの行番号、`<hash>` は現在の行テキストと TTS 設定（プロバイダ・設定 revision・モデル・声・速度等）から決まる 16 hex 文字。
  - 台本の文章や TTS 設定を変えると期待 hash が変わる。`/api/line_audio`・`/api/project` は **現在の台本テキスト/TTS 設定に一致する hash の WAV だけ**を参照し、古い hash の WAV は参照しない（未生成扱い）。生成・再レンダー時に同じ index の古い WAV は整理される。
  - 自動生成ワーカー（`/api/save` 後の自動 synth または `POST /api/synth_lines`）が未生成行を順次生成し、原子的に書き込む。
- `voice.wav` / `voice.meta.json`: `make_longform.py` が全行から合成したナレーショントラックとキャッシュ検証メタ。台本・音声設定が一致すれば再利用し、変わっていれば再生成する。
- `commentary.srt` / `commentary.ass`: 保存済み台本の行時刻・文言・字幕スタイルから生成。ASS は `--burn` 時に ffmpeg の subtitles フィルタで映像へ焼き込む。
- `render.mp4`: `POST /api/render` の出力（既定名 `render.mp4`、`length` で部分書き出し可）。
- `render-<job_id>.log`: `GET /api/job/{job_id}` の `tail` が参照するログ。ジョブ ID は 12 hex 文字。
- `source_video`（元動画）はプロジェクトディレクトリ外（通常は `CUTLINE_MEDIA_ROOTS` 配下）にあってもよく、レンダーは読み取りのみ行う。

## 4. スキーマ変更のルール

- `schema: 1` の範囲内では、未知のメタキー・行の追加フィールドを保持する互換的な拡張を許容する。
- 破壊的な形式変更を行う場合は `schema` を増やし、旧バージョンは明示的なエラー（未対応 schema）で拒否する。移行ツールを用意するまで `schema > 1` を保存・読み込みしない。
