# Cutline の開発・テスト

インストールと利用方法は [README.md](../README.md) / [USAGE.md](USAGE.md)、設計判断は [ARCHITECTURE.md](ARCHITECTURE.md)、データ形式は [FORMATS.md](FORMATS.md) を参照。

## 開発環境（Python は uv / フロントエンドは TypeScript + esbuild）

### Python 依存管理（uv）

Python 3.12 以上と [uv](https://docs.astral.sh/uv/) を使う。依存関係は `pyproject.toml`（PEP 621）と `uv.lock` で固定し、`requirements.txt` は廃止した（旧手順の `pip install -r requirements.txt` は使わない）。

```bash
uv sync --dev          # .venv に実行環境と dev 依存（pytest）を作成
uv run pytest tests -q # 全テスト
```

`[dependency-groups] dev = ["pytest"]` を使うため、CI でも同じく `uv sync --dev` → `uv run pytest tests -q` で検証できる。Python は `requires-python = ">=3.12"`（3.12 / 3.13 で検証）。

### フロントエンド（TypeScript + esbuild）

デスクトップ UI の実装正本は **`desktop/src/plugin.ts`**、配布物は **`desktop/plugin.js`**（単一 ESM バンドル）で、Hermes Desktop はビルド無しで `desktop/plugin.js` を直接読む。**`desktop/plugin.js` は生成物なので直接編集しない**（先頭に `// GENERATED from desktop/src/plugin.ts — do not edit` が入る）。生成物はリポジトリにコミットする。

```bash
npm ci                   # Node 22 + package-lock.json（esbuild / typescript / playwright / react / react-dom / jsdom / openapi-typescript）
npm run typecheck        # tsc --noEmit（0 エラー）
npm run build            # desktop/src/plugin.ts -> desktop/plugin.js
# OpenAPI スキーマと TypeScript 型の生成（サーバー起動・実データ不要）
uv run python scripts/export_openapi.py   # FastAPI app.openapi() -> api/openapi.json（決定的 JSON）
npm run gen:api                          # api/openapi.json -> desktop/src/api-types.ts（先頭に GENERATED バナー）
npm run gen:api -- --check               # 再生成結果とコミット済み api-types.ts の一致を検査
node --check desktop/plugin.js
node tests/helpers/plugin_probe.mjs
node tests/helpers/plugin_render_probe.mjs
node tests/helpers/ui_browser_probe.mjs
```

- 採用理由: **esbuild** は単一バイナリで数十 ms で決定的にバンドルでき、`desktop/plugin.js` を単一 ESM のままコミットする既存の配布形態を維持できる（minify せず、`__internals` 等のエクスポートを保持し、`@hermes/plugin-sdk` / `react` / `react/jsx-runtime` は external のまま）。**TypeScript** は `jsx()`/`jsxs()` 呼び出しを維持したまま主要データ型（doc/lines/meta.audio/tts/synth 等）と SDK 境界を型で文書化し、`tsconfig.json` は `strict: false`（既存 JS の挙動を変えない範囲で型を段階導入）・`noEmit: true` で `npm run typecheck` を実行する。React/SDK は実行時にホスト注入されるため、最小の ambient 宣言（`desktop/src/plugin-globals.d.ts`）で型付けしている。
- `desktop/src/plugin.ts` を変更したら必ず `npm run typecheck && npm run build` を実行して `desktop/plugin.js` も更新する。`tests/test_build_freshness.py` が再ビルド結果とコミット済み生成物の一致を検査する（node や `node_modules` が無い環境では理由を明示して skip。CI では `npm ci` 後に実行）。
- **OpenAPI → TS 型（M9）**: `scripts/export_openapi.py` が `server/app.py` の FastAPI アプリを一時 `CUTLINE_DATA_DIR` の隔離環境で import し、`api/openapi.json` を決定的（`sort_keys=True, ensure_ascii=False, indent=2` + 末尾改行）に出力する。`npm run gen:api` は固定バージョンの `openapi-typescript`（7.13.0）で `api/openapi.json` から `desktop/src/api-types.ts` を生成し、先頭に `// GENERATED from api/openapi.json ...` バナーを付ける。生成物は両方コミットする。`tests/test_api_types_freshness.py` が export 再実行結果と openapi.json、gen:api 再生成結果と api-types.ts の一致を検査する（node や `node_modules/.bin/openapi-typescript` が無い環境は理由を明示して skip）。`desktop/src/plugin.ts` は生成型の `components['schemas'][...]` をリクエスト契約（`SavePayload` / `NewScriptPayload` / `RenderPayload` / `EditLinesPayload` / `ReplaceBlockPayload`）に使い、応答が dict 戻り値で OpenAPI 上 `object` になるエンドポイント（`/api/project`・`/api/synth_status`・`/api/job/{job_id}`・`/api/tts/providers` 等）は既存の契約型を維持している。
- `openapi-typescript@7.13.0` の peerDependency は `typescript@^5.x` だが、この repo は TypeScript 6.0.3 を固定しているため、`package.json` の `overrides` で `openapi-typescript` の typescript を root の `$typescript` に揃えている（`npm ci` を `--legacy-peer-deps` 無しで通すため。生成 CLI は TypeScript 6 で動作確認済み）。
- `ui_browser_probe.mjs` / `plugin_render_probe.mjs` は `npm ci` 後のローカル `node_modules` を優先利用し、従来の `CE_PNPM_DIR` / `CE_HERMES_AGENT_DIR`（hermes-agent の pnpm ストア）経路にもフォールバックする。Chromium が未取得なら `npx playwright install chromium`（ユーザー領域のみ）を実行する。

### 内蔵 irodori-cpu のテスト（ネットワーク・実モデル不使用）

`tests/helpers/tts_probe.py` は一時 `CUTLINE_DATA_DIR` とモックの `irodori-cpu` バイナリ（Python スクリプト）で、
プロバイダ一覧・`GET /api/tts/voices`・`POST /api/tts/start`（非同期起動）・`preview`・保存済み設定からの `synthesize`
自動起動・`idle_stop_seconds` 停止・未導入時（`CUTLINE_IRODORI_CPU_BIN` 不在）の明示エラーを検証する（124 checks）。
モックは `CUTLINE_IRODORI_CPU_CACHE_DIR` 配下にダミー .gguf を書き、`serve` は localhost の HTTP スタブとして動作する。
実バイナリ・実モデル・GitHub Releases・実ネットワークには出ない。初回取得処理を変更した場合は、
一時ディレクトリで `CUTLINE_IRODORI_CPU_RELEASE` とモック HTTP を使う追加テストを行い、実データを触らないこと。

### クリーンインストール E2E

一時ディレクトリを HOME / `CUTLINE_DATA_DIR` にし、個人の `~/.hermes/cutline`・systemd・8770 を使わずに、public プラグインを一時 profile へ配置して一連の操作を検証する（空きポートを動的確保、ローカルモック TTS と `ffmpeg` のダミー動画のみ、ネットワーク・GPU 不要）。

```bash
bash tests/e2e/clean_install.sh                  # public リポジトリ内では自身を既定解決
bash tests/e2e/clean_install.sh ../cutline       # private から public を引数指定（private で引数なしなら隣接 ../cutline を優先）
```

`dashboard/plugin_api.py` の `ensure_editor()` で自動起動 → `GET /api/health` → `POST /api/tts/providers`（ローカルモック）→ `POST /api/new_script` → `POST /api/add_lines` → `POST /api/save`（自動 synth）→ `POST /api/render`（`length=1.0`）→ ジョブ完了待ち → `ffprobe` で映像＋音声を確認 → `/api/project`・`/api/line_audio` が 200 系（403 なし）を確認する。終了時に起動した一時 editor を停止し、一時ディレクトリを trap で片付ける（デバッグ時のみ `CUTLINE_E2E_KEEP=1`）。

### CI（GitHub Actions）

`.github/workflows/ci.yml` で public リポジトリの push / pull_request / workflow_dispatch に対して次を実行する（private にも同内容を置き、`scripts/sync_cutline_public.py` が `.github/` ごと同期する）。

- `python`: ubuntu-latest × Python 3.12 / 3.13。`ffmpeg` を apt で導入し、`astral-sh/setup-uv` → `uv sync --dev` → `uv run pytest tests -q`
- `frontend`: Node 22 + Python 3.12（uv）→ `npm ci` → `uv sync --dev` → `uv run python scripts/export_openapi.py` → `npm run gen:api` → `git diff --exit-code -- api/openapi.json desktop/src/api-types.ts`（OpenAPI/型 freshness）→ `npm run typecheck` → `npm run build` → `git diff --exit-code -- desktop/plugin.js`（生成物 freshness）→ `node --check` → `plugin_probe.mjs` → `plugin_render_probe.mjs`
- `browser`: Node 22 + `npm ci` → `npx playwright install --with-deps chromium` → `node tests/helpers/ui_browser_probe.mjs`（153 checks、skip 出力なら失敗）
- `hermes plugins validate` は hermes 本体の導入が重いため CI では実行しない。ローカルでは `hermes plugins validate hermes-plugin/cutline --json`（public ルートなら `hermes plugins validate . --json`）で確認する。

## 実ブラウザでの UI 回帰検証

`node tests/helpers/ui_browser_probe.mjs`（Playwright Chromium + esbuild、153 checks。動画再生に同期した行音声の再生/pause もダミー WAV で確認。`npm ci` 後のローカル `node_modules` を優先し、Playwright は `CE_PLAYWRIGHT_PNPM_DIR` または `~/Projects/*/node_modules/.pnpm` / hermes-agent の pnpm ストアにもフォールバック）が、実際の `desktop/plugin.js` とホスト
`DialogContent` 相当の shell/body 構造・半透明 `--ui-bg-*` を再現した環境で、計算後の CSS 値とレイアウトを検証する
（`pytest tests/test_plugin_desktop.py::test_ui_browser_probe` から実行）。確認項目: 新規台本モーダルのカード不透明
（背景 alpha=1）・濃いスクリム（alpha>=0.4）・コントラスト・入力欄高さ・Esc・フォーカス、Dialog の 2 カラム
（左一覧/右プレビューの並び・一覧の高さ・行高・フッター位置・ボタンの可視色・`ce-pksplit` でリサイザー `.ce-vsplit` と非衝突）、
検索 0 件メッセージ/`検索をクリア`/日本語 `ケイン` 検索、狭幅 320px インラインの横スクロールなし・プレビュー/一覧の高さ・
0 件表示、**音声（TTS）ビュー**の不透明オーバーレイ（alpha=1）・見出し/補足/セクションのコントラスト（>=4.5）・フルページの一覧240px＋詳細2カラム・
入力欄/ボタンの可視色（`ce-tts-primary`）・狭幅 300px でのステップ切替と横スクロールなし、ライト/ダーク両テーマの不透明・コントラスト（>=4.5）・
a11y 関連付け（label htmlFor/id・aria-labelledby/describedby）・Tab フォーカストラップ・キーボードのみでの完走（300px／フルページ）・
300px の長い URL/名前/エラー折り返し、lifecycle 詳細設定と「サーバーを起動中…（最大◯秒）」待機表示の 300px 横溢れなし。

## 公開リポジトリへの同期（private 開発者向け）

private の `scripts/sync_cutline_public.py` が `dashboard/` `desktop/`（`desktop/src/**` 含む） `.github/` `server/` `skills/`、トップファイル（`plugin.yaml`, `__init__.py`, `schemas.py`, `tools.py`, `README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `LICENSE`, `pyproject.toml`, `uv.lock`, `package.json`, `package-lock.json`, `tsconfig.json`, `scripts/build.mjs`, `scripts/export_openapi.py`, `scripts/gen-api.mjs`, `api/openapi.json`, `docs/FORMATS.md`, `docs/USAGE.md`, `docs/DEVELOPMENT.md`, `docs/ARCHITECTURE.md`）と Cutline のテスト（`test_api_types_freshness.py`, `test_docs_links.py` 含む）を public リポジトリへ同期し（`node_modules/` は同期せず .gitignore）、個人文字列（ユーザー名・ホスト・個人パス・端末名など）をサニタイズする。禁止パターンは **テキストファイル**（UTF-8 として decode できるもの）を全走査して検査し、バイナリファイルは decode エラー時にスキップする。`--check` は書き込まずに差分と禁止パターンの有無だけを検証する。
