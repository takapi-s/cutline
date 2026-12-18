# Cutline — Hermes プラグインパッケージ（動画編集プラグイン）

動画編集プラグイン **Cutline**（旧「字幕エディタ」）の unified package（agent + desktop）。
YouTube ハイライト向けの字幕タイムライン編集・音声/BGM ミックス・TTS による行音声生成・ffmpeg レンダーを、
Hermes Desktop のフルページ／右パネルとエージェントツール（9 個）から扱う。
このリポジトリのルートがそのまま Hermes のプラグインパッケージで、サーバー・スキル・デスクトップ UI を同梱する。

## 主な機能

- **字幕タイムライン編集**: ドラッグ・キーボード・行一覧・字幕タブで行の時刻/文言/位置/サイズ/色を編集（Space 再生、Undo/Redo、自動保存）
- **プレビュー**: 動画に同期した行音声の再生、波形ピーク表示、Web Audio + rAF 同期
- **TTS**: Irodori-TTS / Qwen3-TTS / OpenAI / VOICEVOX のプロバイダ切替、オンデマンド起動・自動停止、行音声キャッシュ、試聴
- **内蔵 CPU TTS（`irodori-cpu`）**: Irodori CPU（内蔵）を Cutline が配置・起動・停止まで管理。初回のみ公式バイナリと 1.7GB モデルを取得し、CPU 実測 14.3 倍速（18 行 114.4 秒を 8.0 秒）。バイナリは同梱しません（irodori-cpu: Apache-2.0 / モデル: MIT）
- **音声ミックス & レンダー**: ゲーム音声/BGM/ダッキングの設定、ffmpeg filtergraph で `render.mp4` を生成
- **同時編集**: revision による楽観ロック、行ロック、履歴、3-way マージ、エージェントツールとの協調
- **Hermes 統合**: 右パネル（`openWorkspace`）／フルページ／`⌘K`／ステータスバー、`cutline_*` 9 ツール、同梱スキル `cutline:script-generation`
- **型・契約・安全性**: FastAPI/Pydantic の OpenAPI から TS 型を生成、`schema: 1` 版付け、loopback 既定、パス allowlist、秘密値の非保存・非ログ

## インストール

### 前提

- Hermes Agent / Hermes Desktop（プラグインの gateway とデスクトップ UI が動作する環境）
- Python 3.12 以上（CI は 3.12 / 3.13。ゲートウェイと同じ Python で同梱エディタが動く）
- `ffmpeg` / `ffprobe`（レンダーと尺の実測に使用）
- TTS の音声（`voice.wav` / 行音声）を使う場合のみ、TTS サーバー環境（任意）

### インストール手順

```bash
hermes plugins install <owner>/cutline --enable
```

1. パッケージは `<HERMES_HOME>/plugins/cutline/` に入り、`--enable` で有効化される。
2. デスクトップ側（`desktop/plugin.js`）はホストの仕組みが `<root>/desktop-plugins/cutline/` へ複製する。
   届かない場合は `desktop/plugin.js` を手で配置し、`⌘K` → **Reload desktop plugins**。
3. ゲートウェイ（または次の再起動）でプラグインが有効になる。
4. Hermes Desktop を開くと右パネルに **Cutline** タブが開く。`+` メニュー・サイドバー・`⌘K`・ステータスバーの「Cutline」からも開ける。
5. バックエンド（`dashboard/plugin_api.py`）はリクエスト時に同梱エディタ（`server/app.py`）の `/api/health` を確認し、未起動なら
   **自動起動**する（既定 `http://127.0.0.1:8770`、loopback のみ listen）。データ根は既定で `<HERMES_HOME>/cutline/`。

手動配置・旧 `commentary-editor` からの移行・既存 systemd 構成との併用・hermes-agent 側の `+` メニュー対応状況は
[`docs/USAGE.md`](docs/USAGE.md) を参照。TTS 環境を別 Python にする場合は `CUTLINE_EDITOR_PYTHON` / `CUTLINE_RENDER_PYTHON` で指定する。

## クイックスタート

1. Cutline ペインを開き、**台本**（`<DATA_DIR>/scripts/<slug>-script.json`）と**元動画**を選ぶ。
2. タイムライン／行一覧で字幕行を編集する（時刻・文言・字幕スタイル・ロック）。
3. 音声タブで BGM・ゲーム音量・ダッキング、TTS タブでプロバイダと声を設定する。
4. 保存（`⌘S` または自動保存）すると行音声の未生成分はバックグラウンドで順次合成される。
5. プレビューで確認し、**レンダー**で `render.mp4` を出力する（出力・ログはプロジェクトディレクトリ内）。

## 使い方（概要）

詳細は [`docs/USAGE.md`](docs/USAGE.md) に、画面・TTS・同時編集・環境変数・エージェントツールまでまとめている。

- **データの流れ**: デスクトップは `ctx.rest('/…')` → `/api/plugins/cutline/…` → 同梱エディタ（JSON プロキシ）。動画・音声などのバイナリは `/info` の `media_base` 経由で配信する。
- **台本とプロジェクト**: `meta.source_video` / `meta.project_dir` が編集対象を決める。作業先の既定は `<DATA_DIR>/projects/<slug>-render`。
- **同時編集**: `base_revision` 不一致は 409 `revision_conflict`。`locked` 行はツールから変更されず、変更履歴は `<script>.history.jsonl` に残る。
- **TTS**: プロバイダは `tts.json` に登録し、API キーは環境変数名（`api_key_env`）のみ保存。起動/停止コマンドは許可された argv のみ。内蔵 `irodori-cpu` は接続先・起動・停止を内部管理する（詳細は [docs/USAGE.md](docs/USAGE.md)）。
- **環境変数**: すべて任意（`CUTLINE_DATA_DIR`, `CUTLINE_EDITOR_BASE`, `EDITOR_HOST`, `CUTLINE_MEDIA_BASE`, TTS 用など）。既定は個人パス・固定 IP に依存しない。

## データ形式

台本 JSON は top-level `"schema": 1` を持ち、`schema` の無い旧台本は 1 として後方互換で読み込む。
保存（`/api/save`・`/api/add_lines`・`/api/replace_block`・`/api/new_script`）で `schema: 1` を付与し、
未知の `schema > 1` は読み込み・保存の全経路で HTTP 422 として拒否する（メッセージに schema 値を含む）。

台本 JSON・`tts.json`・プロジェクトディレクトリ（`lines/NNN-<hash>.wav` / `voice.wav` / `voice.meta.json` /
`commentary.srt` / `commentary.ass` / `render.mp4` / `render-<job_id>.log`）の詳細は
[`docs/FORMATS.md`](docs/FORMATS.md) を参照。

## 開発者向け

開発環境の構築（`uv` / `npm ci`）、TypeScript + esbuild ビルド、OpenAPI → TS 型生成、テスト・probe・クリーンインストール E2E、
GitHub Actions CI、private → public 同期の手順は [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) に集約している。

- 設計判断（制約 → 候補 → 採用 → 捨てた理由 → 再検討トリガー）: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- 技術スタックと選定理由: [`docs/tech-stack.md`](docs/tech-stack.md)
- 開発・検証コマンド: [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)
- データ形式: [`docs/FORMATS.md`](docs/FORMATS.md)
- 変更履歴: [`CHANGELOG.md`](CHANGELOG.md)
- コントリビューション: [`CONTRIBUTING.md`](CONTRIBUTING.md)

## リポジトリ構成

```text
<repo root>/
├── plugin.yaml / __init__.py / schemas.py / tools.py   # エージェント側: 宣言・登録・ツール定義（9 ツール）
├── dashboard/plugin_api.py                             # /api/plugins/cutline/* … 同梱エディタの自動起動と中継
├── desktop/
│   ├── plugin.js                                       # 生成物（単一 ESM、Hermes Desktop が直接読む）
│   └── src/plugin.ts, api-types.ts, plugin-globals.d.ts
├── server/                                             # 同梱エディタ（FastAPI）・TTS・ffmpeg レンダー・MCP サーバー
├── api/openapi.json                                    # FastAPI から生成した OpenAPI（コミット対象）
├── skills/script-generation/                           # 同梱スキル cutline:script-generation
├── docs/                                               # USAGE / DEVELOPMENT / ARCHITECTURE / FORMATS
├── scripts/                                            # build.mjs / export_openapi.py / gen-api.mjs
├── tests/                                              # pytest・node probes・clean_install E2E
├── package.json / package-lock.json / tsconfig.json    # フロントエンド開発・型生成
├── pyproject.toml / uv.lock                             # Python 依存
└── README.md / CHANGELOG.md / CONTRIBUTING.md / LICENSE
```

## ライセンス

MIT（[`LICENSE`](LICENSE)）。変更履歴は [`CHANGELOG.md`](CHANGELOG.md) を参照。

内蔵 TTS は第三者ソフトを同梱せず、初回利用時に `nyosegawa/irodori-cpu` v0.2.0 のバイナリ（Apache-2.0）と
モデル `irodori-tts-v5-mf`（MIT）を取得します。詳細は [`docs/USAGE.md`](docs/USAGE.md) の TTS 節を参照してください。
