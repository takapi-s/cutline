# 技術スタックと選定理由

決定の経緯・採用理由・捨てた案・再検討トリガーの詳細は
[ARCHITECTURE.md](./ARCHITECTURE.md) にまとめています。ここでは全体像と各技術の役割を一覧します。

## プロダクトの概要

Hermes 内で字幕の生成・修正・音声合成・書き出しまでを完結させる、動画編集プラグイン **Cutline** です。

## 技術スタック一覧

| 技術 | 役割・選定理由 |
| --- | --- |
| TypeScript + esbuild | Hermes Desktop が直接読み込む単一 ESM `desktop/plugin.js` を生成。型検査 (`tsc --noEmit`) と決定的ビルド |
| React (`jsx()` / `jsxs()`) | Hermes Desktop から注入される React で右パネル UI を構築。実行時 import は 3 モジュールのみ |
| Python 3.12+ / FastAPI / Uvicorn | ローカルエディタ API（`server/app.py`）。Hermes gateway と同じ Python 実行環境で動く |
| Pydantic | API 入出力の型契約と検証。OpenAPI の生成元にもなる |
| openapi-typescript | `api/openapi.json` からフロントの型 `desktop/src/api-types.ts` を生成し契約を一致させる |
| JSON + revision | 台本の正本（`schema: 1`）。AI・人・Git のすべてから読み書きしやすい |
| ffmpeg / ffprobe | filtergraph で映像・音声・字幕を合成し `render.mp4` を生成、尺の実測 |
| TTS HTTP アダプタ + 内蔵 CPU TTS | 任意の TTS サーバー（OpenAI 互換・Qwen3 互換・VOICEVOX 等）をオンデマンド起動／自動停止で利用。`irodori-cpu`（Apache-2.0 バイナリ + MIT モデル）を `server/tts_cpu.py` が配置・起動・停止まで管理（同梱せず初回取得） |
| Web Audio + requestAnimationFrame | プレビュー再生時の行音声ミックス・ダッキングとタイムライン同期 |
| pytest + Node probes | 単体テスト、実ブラウザ probe（Playwright）、クリーンインストール E2E |
| uv / npm / GitHub Actions | 依存固定（`uv.lock`・`package-lock.json`）と 3 ジョブ CI（python / frontend / browser） |

## 各層の要点

### フロントエンド（TypeScript + esbuild）

- ソース: [`desktop/src/plugin.ts`](../desktop/src/plugin.ts)、生成物: [`desktop/plugin.js`](../desktop/plugin.js)
- Hermes Desktop は `plugin.js` をビルド無しで読み込むため、**生成物をリポジトリにコミット**する（`npm run build` は決定的で、CI が再生成 diff 0 を検証）
- Vite などの dev server は使わない（プラグインは単一ファイルロードのため）
- 生成 API 型は [`desktop/src/api-types.ts`](../desktop/src/api-types.ts)（`npm run gen:api`、`openapi-typescript`）

### バックエンド（Python / FastAPI / Pydantic）

- API: [`server/app.py`](../server/app.py)、協調編集・正規化: [`server/cutline_collab.py`](../server/cutline_collab.py)
- 台本読み込みは `_load` を共通経路にし、`schema: 1` 以外は HTTP 422 で拒否
- パスは `CUTLINE_DATA_DIR` 配下を allowlist 既定とし、未知パスは 403
- editor の bind 既定は `127.0.0.1`（外部公開時のみ `EDITOR_HOST` を明示）

### データ形式（JSON）

- 台本: [`docs/FORMATS.md`](./FORMATS.md)（`schema: 1`、`lines[].at/text`、`meta.audio`、`meta.tts`）
- 保存は一時ファイル＋原子的置換、revision による楽観ロック、履歴・バックアップ
- 検索・多人数利用が増えた場合は SQLite への移行を検討（[ARCHITECTURE.md](./ARCHITECTURE.md) のトリガー参照）

### 音声・映像処理

- レンダー: [`server/make_longform.py`](../server/make_longform.py)（ffmpeg filtergraph）
- TTS: [`server/tts.py`](../server/tts.py)（プロバイダ定義・検証）、[`server/tts_cpu.py`](../server/tts_cpu.py)（内蔵 irodori-cpu のバイナリ/モデル/声/serve 管理）、[`server/synth_worker.py`](../server/synth_worker.py)（行音声の順次生成）
- 内蔵 CPU TTS（`irodori-cpu`）: `nyosegawa/irodori-cpu` v0.2.0 を利用。バイナリは同梱せず初回のみ GitHub Releases から `SHA256SUMS` 照合付きで取得し、モデル（`irodori-tts-v5-mf`、約 1.7GB、MIT）は `~/.cache/speech.cpp/models` を再利用する。声は `<DATA_DIR>/tts/irodori-cpu/voices/*.wav` から `.voice.gguf` を生成し、loopback の空きポートで serve を 1 本だけ起動して health 待ち・アイドル停止する。CPU 実測 14.34 倍速（18 行 114.4 秒を 8.0 秒、Ryzen 5 7640HS）で、GPU サーバーを用意できない環境の選択肢になる。初回取得にはネットワークと約 1.7GB の容量が必要で、登録済み声 ID のみ対応（`voice_caption` / `ref_wav` 非対応）。
- 行音声キャッシュ: [`server/line_audio_cache.py`](../server/line_audio_cache.py)（テキスト＋TTS 設定の hash 一致のみ有効）

### Hermes 統合

- プラグイン定義: [`plugin.yaml`](../plugin.yaml)（version 0.1.0）
- gateway 側登録: [`dashboard/plugin_api.py`](../dashboard/plugin_api.py)（未起動なら editor を自動起動）
- エージェントツール: [`tools.py`](../tools.py)、MCP: [`server/mcp_server.py`](../server/mcp_server.py)

## 依存定義

- Python: [`pyproject.toml`](../pyproject.toml) / [`uv.lock`](../uv.lock)
- Node: [`package.json`](../package.json) / [`package-lock.json`](../package-lock.json)
- 実行時に任意で取得する第三者ソフト（非同梱）: `nyosegawa/irodori-cpu` v0.2.0（Apache-2.0）、モデル `irodori-tts-v5-mf`（MIT）。

## 比較に使った公式資料

- [fastapi.tiangolo.com — body](https://fastapi.tiangolo.com/tutorial/body/)
- [ffmpeg.org — ffmpeg.html](https://ffmpeg.org/ffmpeg.html)
- [docs.python.org — sqlite3.html](https://docs.python.org/3/library/sqlite3.html)
- [esbuild.github.io](https://esbuild.github.io/)
- [openapi-ts.dev](https://openapi-ts.dev/)
