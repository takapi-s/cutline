# Changelog

All notable changes to Cutline are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

（次のリリースに向けた変更はここに追記する）

### Added

- 内蔵 TTS プロバイダ **`irodori-cpu`（Irodori CPU（内蔵））** を追加。`server/tts_cpu.py` が
  `nyosegawa/irodori-cpu` v0.2.0 バイナリ（Apache-2.0）とモデル（MIT）の配置・初回取得・声ファイル生成・
  loopback の空きポート serve 起動・health 待ち・アイドル自動停止・ログ（`<DATA_DIR>/tts/irodori-cpu/serve.log`）を管理する。
  初回のみ約 1.7GB のモデルを取得し、CPU 実測 14.3 倍速（18 行 114.4 秒を 8.0 秒、Ryzen 5 7640HS）。
  既存プロバイダ（irodori-openai / qwen3tts / openai）の挙動とデフォルト選択は不変。
- UI のプロバイダ一覧・テンプレート・声一覧に Irodori CPU（内蔵）を追加し、登録済み声名（例: `qwen-ref`）を選択可能に。
  詳細画面ではベース URL / モデルを内部管理として編集不可にした。
- `tests/helpers/tts_probe.py` にモック irodori-cpu バイナリ（ネットワーク・実モデル不使用）による
  一覧/声一覧/非同期起動/preview/synth/アイドル停止/未導入時エラーの probe を追加（124 checks）。
- ドキュメント（README / USAGE / DEVELOPMENT / ARCHITECTURE / FORMATS / tech-stack）に内蔵 CPU TTS の
  仕組み・初回ダウンロード・ライセンス（Apache-2.0 / MIT）・オフライン時の挙動を追記。

## [0.1.0] - 2026-12-18

初回リリース。字幕タイムライン編集・TTS・音声ミックス・ffmpeg レンダー・同時編集・Hermes Desktop 統合を同梱した
unified plugin package（agent + desktop）を公開可能な形に整備した。

### Added

- Hermes プラグインパッケージ（`plugin.yaml`, `__init__.py`, `schemas.py`, `tools.py`）と同梱エディタサーバー（FastAPI）
- Hermes Desktop プラグイン（フルページ／右パネル `openWorkspace`、`⌘K`、ステータスバー、9 エージェントツール `cutline_*`）
- 字幕タイムライン編集、ドラッグ・キーボード・Undo/Redo、自動保存、行一覧・履歴タブ、動画ピッカー
- 音声ミックス（ゲーム音量・ナレーション dB・BGM・ダッキング）と Web Audio + rAF 同期プレビュー
- TTS プロバイダ登録簿（Irodori-TTS / Qwen3-TTS / OpenAI 互換、VOICEVOX は表示のみ）、オンデマンド起動・自動停止、
  参照音声ルート制限、行音声キャッシュ（テキスト + TTS 設定 hash）と自動生成ワーカー
- ffmpeg filtergraph によるレンダー（`make_longform.py`）とジョブ進捗・ログ表示
- 人と AI の同時編集（revision 楽観ロック、行ロック、履歴 JSONL、バックアップ、3-way マージ）
- 台本 JSON のスキーマ版付け（`schema: 1`、旧台本の後方互換、未知 schema は 422）
- OpenAPI スキーマ出力（`scripts/export_openapi.py` → `api/openapi.json`）と TypeScript 型生成
  （`openapi-typescript` → `desktop/src/api-types.ts`、`npm run gen:api`）
- クリーンインストール E2E（`tests/e2e/clean_install.sh`）、実ブラウザ UI probe（153 checks）、
  OpenAPI/型/ビルド生成物の freshness テスト
- GitHub Actions CI（Python 3.12 / 3.13 matrix、Node 22 frontend、Playwright Chromium browser）
- ドキュメント整備（`README.md`、`docs/USAGE.md`、`docs/DEVELOPMENT.md`、`docs/ARCHITECTURE.md`、`docs/FORMATS.md`、
  `CONTRIBUTING.md`、`CHANGELOG.md`）
- 公開リポジトリ向け同期・衛生ガード（`scripts/sync_cutline_public.py`、`tests/test_public_hygiene.py`）

### Changed

- フロントエンドの実装正本を TypeScript（`desktop/src/plugin.ts`）へ移行し、esbuild で単一 ESM `desktop/plugin.js` を生成
  （minify なし、生成物をコミット、freshness テストと CI で検証）
- Python 依存管理を `pyproject.toml` + `uv.lock`（uv）へ移行し、旧 `requirements.txt` を廃止
- エディタ自動起動の env を自己完結化（`CUTLINE_DATA_DIR` から roots / `CUTLINE_MEDIA_BASE` / `EDITOR_HOST` を導出）し、
  多重起動・ポート競合・既存プロセス再利用を整理
- 既定の待ち受けを `127.0.0.1:8770` に統一し、LAN/Tailscale 公開は `EDITOR_HOST` 明示時のみに変更
- 個人環境の既定値・プレースホルダを排除（個人 IP・ホームパス・端末名を含まない一般化）
- 台本保存 API を `schema: 1` の正規形と統一 422 エラーに整理

### Fixed

- プラグイン自動起動で env 不足によりプロジェクト外パスが 403 になる問題を修正（DATA_DIR 基準の allowlist と env 導出）
- 既存 systemd プロセスと自動起動がポートを取り合う問題を修正（healthy 確認・listen 確認・lock/pid による一本化）
- TTS の API キー・起動/停止コマンドが応答やログに漏れないことを tests/helpers/tts_probe.py（110 checks）で固定
- パス allowlist の既定（DATA_DIR 配下）と未知パス 403 を回帰テストで固定

[Unreleased]: https://example.com/owner/cutline/compare/v0.1.0...HEAD
[0.1.0]: https://example.com/owner/cutline/releases/tag/v0.1.0
