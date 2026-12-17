# Cutline — Hermes プラグインパッケージ（動画編集プラグイン）

動画編集プラグイン **Cutline**（旧「字幕エディタ」）の unified package（agent+desktop）。
YouTube ハイライトの字幕タイムライン編集と 音量/BGM ミックスを Hermes Desktop のページ／右パネルと
エージェントツールから扱う。**このリポジトリのルートがそのままプラグインパッケージ**で、
`hermes plugins install <owner>/<repo> --enable` だけで（サーバー同梱・自動起動・スキル同梱で）利用できる。

```
<repo root>/
├── plugin.yaml            # エージェント側: 名前・版・9 ツールの宣言
├── __init__.py            # register(ctx): cutline_* ツール + 同梱スキルを登録
├── schemas.py             # ツール定義（LLM が読むスキーマ）
├── tools.py               # 同梱 MCP サーバー（server/mcp_server.py）の call_tool を共有
├── dashboard/
│   ├── manifest.json      # { "name": "cutline", "api": "plugin_api.py" }
│   └── plugin_api.py      # /api/plugins/cutline/* … 同梱エディタを自動起動して中継
├── desktop/
│   └── plugin.js          # Hermes Desktop プラグイン（フルページ + 右パネル + ⌘K + ステータスバー）
├── server/                # 同梱エディタサーバー（FastAPI）＋レンダー（ffmpeg）
│   ├── app.py             #   起動: python server/app.py（plugin_api が未起動時に自動起動）
│   ├── cutline_collab.py / project_files.py / mcp_server.py
│   └── audio_settings.py / subtitle_style.py / make_longform.py
├── skills/
│   └── script-generation/ # 同梱スキル（cutline:script-generation。SKILL.md + scripts/sample_video.sh）
├── docs/                  # 要件定義・ロードマップ
└── tests/                 # pytest（plugin / desktop probe / エディタ / 協調編集）
```

## クイックスタート（新しい環境）

```bash
hermes plugins install <owner>/cutline --enable   # 例: example-owner/cutline（Git URL / owner/repo 形式）
```

1. インストールされた unified package は `<HERMES_HOME>/plugins/cutline/` に入り、`--enable` で有効化される。
   `desktop/` ハーフはホスト側の仕組み（`hermes_cli/desktop_plugin_halves.py` / Electron の reconcile）が
   `<root>/desktop-plugins/cutline/` へ複製する（リモートのゲートウェイに接続する Desktop では、そのゲートウェイのホストに
   対して同じ複製が行われる。届かない場合は `desktop/plugin.js` を手で `<app>/desktop-plugins/cutline/` に置く）。
2. ゲートウェイ（または次の再起動）でプラグインが有効になる。
3. Hermes Desktop を開く → 右パネルに **Cutline** タブが自動で開き（初回起動時に `openWorkspace`）、`+` メニュー・
   サイドバー・`⌘K`・ステータスバーの「Cutline」からも開ける。
4. バックエンド（`plugin_api.py`）はリクエスト時にエディタサーバーへ `/api/health` を確認し、**未起動なら同梱の
   `server/app.py` を自動起動**して health を待つ（既定 `http://127.0.0.1:8770`）。既に systemd 等でエディタが
   動いていればそれを使う。データ根 `<HERMES_HOME>/cutline/`（`scripts/`・`projects/`・`logs/`）は自動作成される。

前提: `ffmpeg` / `ffprobe`（レンダー・尺の実測に使用）。エディタとレンダーはゲートウェイと同じ Python
（`sys.executable`、FastAPI はプラグインAPI自体が動いている環境にあるもの）で動く。別 Python にしたい場合は
`CUTLINE_EDITOR_PYTHON` / `CUTLINE_RENDER_PYTHON` で指定する。TTS 音声（`voice.wav`）を使う場合は任意で TTS 環境を用意。

> hermes-agent 側: `+`（Open in this panel）メニューにプラグイン提供ペイン／常設 opener を出すパッチ
> （ブランチ `feat/desktop-panel-menu-plugin-panes`、`477874ff84` + `34ed588cbf`）が上流に入るまでは、
> 右パネルへの自動表示・⌘K・ステータスバー・ペインの✕/再表示は動くが、`+` メニューには Cutline 行が出ない
> （右パネルは初回から Cutline タブで埋まっているため実用上は困らない）。

## データ形式（台本 JSON / tts.json / プロジェクト）

台本 JSON は top-level `"schema": 1` を持ち、`schema` の無い旧台本は 1 として後方互換で読み込み、保存時（`/api/save`・`/api/add_lines`・`/api/replace_block`・`/api/new_script`）に `schema: 1` を付与する。未知の `schema > 1` は読み込み・保存の全経路で HTTP 422（`error: "unsupported_schema"`、メッセージに schema 値）として拒否する。台本・`tts.json`・プロジェクトディレクトリ（`lines/NNN-<hash>.wav`, `voice.wav`, `voice.meta.json`, `render.mp4`, `commentary.ass/srt`, `render-*.log`）の詳細は [`docs/FORMATS.md`](docs/FORMATS.md) を参照。

## 開発・テスト（Python は uv / フロントエンドは TypeScript + esbuild）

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

## 仕組み

- エディタサーバーはこのパッケージに同梱（`server/app.py`）。旧「リポジトリ直下の `editor/` + 別 systemd unit」は不要。
- `dashboard/plugin_api.py` はゲートウェイ内で動き、エディタサーバーへ JSON/バイナリを中継する。
  デスクトップは `ctx.rest('/…')` → `/api/plugins/cutline/…` で叩く。
- エディタが未起動なら `plugin_api.py` が自動起動（下記「エディタの自動起動」）。起動もできない場合は
  `503` + `{"error":"editor_unreachable", "detail": …}` を返す。
- バイナリ（動画・行音声・BGM 試聴・レンダー結果）は `ctx.rest` では扱えないため、`/info` が返す **`media_base`**
  を `<video src>` / `<audio src>` に使う。解決順は **`CUTLINE_MEDIA_BASE`(env) → `<DATA_DIR>/media_base` ファイル →
  リクエスト由来のゲートウェイ plugins API ベース（`<request.base_url>/api/plugins/cutline`）**。
  - 既定（env もファイルも無し）: 同じオリジンの `/api/plugins/cutline/media`・`/line_audio`・`/bgm_audio`・
    `/rendered` 中継（Range 透過）へ繋がる → リモートデスクトップでも届く。
  - **ループバック限定ゲートウェイ＋トンネル構成**（HTTP リスナーが 127.0.0.1 のみ、デスクトップは SSH/Tailscale
    トンネル越し）ではリクエスト由来のベースはデスクトップから直接届かない。`<DATA_DIR>/media_base` に
    **デスクトップから届くエディタ URL** を 1 行で書く（例: `http://<tailnet-ip>:8770`。再起動不要・次の `/info` から反映）。
  - `CUTLINE_MEDIA_BASE` 環境変数はさらに優先（エディタ直参照の opt-in）。
  プラグイン側は `mediaUrl()` が plugins API ベース（…/api/plugins/<id>）とエディタ直 URL の両方を吸収する。
- 個人環境固有の既定値（個人パス・固定 IP・固有台本名）は既定値に持たない。上書きは環境変数で行う。

## 台本とプロジェクトの紐付け（選ぶと動画・作業ディレクトリが決まる）

プロジェクト = 台本 JSON + 元動画 + 作業ディレクトリ。台本 JSON の `meta` に次を保存する:

- `meta.source_video`: その台本でレンダーする元動画のパス
- `meta.project_dir`: その台本の作業ディレクトリ（`render.mp4`・音声・ログ等の置き場）

挙動:

- `/api/save`: `meta.source_video = payload.source_video`、`meta.project_dir = payload.project_dir` を**必ず**
  書き込む（クライアントが `meta` に含めなくても保存。既存 `meta` の他キーは保持）。行の変更が無く `meta` だけ
  変わった保存では revision は増やさず `meta` のみ書き込む（応答は `unchanged: true, meta_updated: true`）。
- `/api/projects`: `scripts[]` の各要素に `source_video` / `project_dir`（台本 `meta` 由来。無ければ `null`）を含める
  （JSON が壊れている台本は値 `null` で一覧には残す）。
- **新規台本の作成（UI）**: 台本プルダウンの末尾「**＋ 新規台本を作成…**」→ 名前入力モーダル →
  「作成」で `POST /api/new_script`。ファイルはサーバ側で `SCRIPTS_DIR/<slug>-script.json`（名前は検証、
  `/` `\` `..` 制御文字は拒否）、`lines: []`・`revision: 0`・`meta.source_video`（現在の動画を引き継ぐ）・
  `meta.project_dir`（未指定なら `<PROJECTS_DIR>/<slug>-render`）・既定 `meta.audio` を記録。同名が既にあれば
  **409 `{error:"exists", script_path}`** を表示。作成後は台本一覧を再取得して新台本を選択し、動画は現在のものを
  引き継ぐ（キャンセル時は元の選択のまま）。モーダルは不透明サーフェス（`--ui-chat-bubble-opaque-background`）と
  濃いスクリム（黒 58%）の上に表示し、入力欄・ラベル・補足のコントラストを確保。Esc はフォーカス位置によらず閉じ、
  Enter で作成、開いたら入力欄にフォーカスする。
- デスクトップ UI（`pickInitialSelection` / `selectionForScript`）:
  - 初期選択の優先順位は「**台本が決まれば動画と `project_dir` はその台本の `meta` が最優先**」:
    1) 台本 = `lastProject.script_path`（scripts に存在すれば）→ 無ければ最新台本 `scripts[0]`。
    2) 動画 = 台本の `meta.source_video`（media に存在）→ 同一台本の `lastProject.source_video`（media に存在）
       → `media[0]`。
    3) `project_dir` = 台本の `meta.project_dir` → 同一台本の `lastProject.project_dir` →
       `projects_dir/<slug>-render`。
    `lastProject` は「同じ台本を指しているとき」だけフォールバックとして使い、古い既定選択の自動保存値が
    台本 `meta` を上書きすることはない。
  - 台本の select を変えると、その台本の `meta.source_video`（media にある場合）と `meta.project_dir`
    （無ければ `defaultProjectDir`）に下書きの動画・作業ディレクトリが追随する。台本・元動画の候補を
    変えても **`/api/project` は呼ばない**（下書きのみ）。**「編集対象を開く」** で script/video/project_dir を
    まとめて適用し、実際に開いた内容（applied）だけを `lastProject`・最近使った動画／台本に記録する。
    未保存の編集がある場合は確認（保存して開く／破棄して開く／キャンセル）。

## エディタの自動起動（plugin_api.py）

- リクエスト時（`/info`・各プロキシ）に `/api/health` を確認 → ループバック（`127.0.0.1`/`localhost`/`::1`）で
  未起動なら `CUTLINE_EDITOR_PYTHON`（既定 `sys.executable`）で `server/app.py` を detached 起動
  （`start_new_session=True`、stdout/stderr は `<DATA_DIR>/logs/editor.log`）。起動後 `CUTLINE_EDITOR_START_TIMEOUT`
  秒まで health をポーリング（0.15 秒間隔）。
- 多重起動防止: health 確認 → `<DATA_DIR>/editor.autostart.lock` の `flock(LOCK_EX|LOCK_NB)` →
  `<DATA_DIR>/editor.pid` の生きたプロセス確認 → 対象ポートが既に listen していないかの確認、の順に排他。別リクエストが起動中なら spawn せず health を待つ。既に healthy な editor（systemd 等）が居る場合は spawn しない。ポートが別プロセスに掴まれている場合は spawn せず、healthy になるのを待って成功扱いにする（bind 競合・失敗ループを避ける）。
- 自動起動を無効にする: `CUTLINE_EDITOR_AUTOSTART=0`（外部の systemd 等で常時起動する場合）。ループバック以外の
  `CUTLINE_EDITOR_BASE` では自動起動しない。
- 起動したエディタへ渡す環境変数は自己完結: `CUTLINE_DATA_DIR`（既定 `~/.hermes/cutline`）から
  `CUTLINE_PROJECTS_DIR`（既定 `<DATA_DIR>/projects`）、`CUTLINE_PROJECT_ROOTS`（`DATA_DIR`・`scripts`・`projects`）、
  `CUTLINE_MEDIA_ROOTS`（`DATA_DIR`）、`CUTLINE_AUDIO_ROOTS`（`<DATA_DIR>/bgm`・`<DATA_DIR>/music`）、
  `CUTLINE_MEDIA_BASE`（`http://127.0.0.1:<EDITOR_PORT>`）を既定値として導出し、`EDITOR_HOST=127.0.0.1`・
  `EDITOR_PORT=<EDITOR_BASE のポート>` を設定する。既に明示されている `CUTLINE_*` 環境変数は上書きしない。
- エディタ自体は単体でも起動できる: `python server/app.py`（`EDITOR_HOST`/`EDITOR_PORT`、既定 127.0.0.1:8770）。既定は loopback (127.0.0.1) のみ listen し、LAN/Tailscale へ公開する場合だけ `EDITOR_HOST=0.0.0.0` 等を明示する。`CUTLINE_MEDIA_BASE` の自動起動時既定も `http://127.0.0.1:<EDITOR_PORT>` で、外部 URL は env または `<DATA_DIR>/media_base` で明示上書きする。
  既存の systemd unit 等が 8770 で動いている場合はそのまま使われる（二重起動しない）。

## 環境変数（すべて任意）

| 変数 | 既定 | 用途 |
|---|---|---|
| `CUTLINE_EDITOR_BASE` | `http://127.0.0.1:8770` | バックエンド／ツールが叩くエディタサーバー。ループバックなら未起動時に自動起動 |
| `CUTLINE_MEDIA_BASE` | 未設定なら下記ファイル → ゲートウェイ自身の `…/api/plugins/cutline` | デスクトップが動画・音声を取りに行く先。最優先の上書き |
| `<DATA_DIR>/media_base`（ファイル） | なし | 1 行の URL。ループバック限定ゲートウェイ＋トンネル構成でデスクトップから届くエディタ URL（例 `http://<tailnet-ip>:8770`）を書く。env 未設定時に採用（再起動不要） |
| `CUTLINE_DATA_DIR` | `~/.hermes/cutline` | データ根。`scripts/` `projects/` `logs/` を自動作成 |
| `CUTLINE_PROJECTS_DIR` | `<DATA_DIR>/projects` | 出力プロジェクトの置き場（UI の初期作業ディレクトリの親） |
| `CUTLINE_MEDIA_ROOTS` | （`DATA_DIR` のみ） | 動画を探す追加ルート（`os.pathsep` 区切り） |
| `CUTLINE_PROJECT_ROOTS` | （`DATA_DIR/scripts`, `DATA_DIR/projects` のみ） | 台本 JSON を探す・保存を許す追加ルート（`os.pathsep` 区切り） |
| `CUTLINE_AUDIO_ROOTS` | `DATA_DIR/bgm`, `DATA_DIR/music` + メディアルート | BGM 候補の追加ルート |
| `CUTLINE_EDITOR_PYTHON` | `sys.executable` | エディタ自動起動に使う Python |
| `CUTLINE_RENDER_PYTHON` | `sys.executable` | `make_longform.py`（ffmpeg レンダー）に使う Python |
| `CUTLINE_EDITOR_AUTOSTART` | `1` | `0` で自動起動を無効化 |
| `CUTLINE_EDITOR_START_TIMEOUT` | `20` | 自動起動の health 待ち秒数 |
| `CUTLINE_EDITOR_TIMEOUT` | `90` | プロキシの upstream timeout 秒 |
| `CUTLINE_AUTO_SYNTH` | `1` | `0`/`false`/`off` で保存後の行音声自動生成を無効化（手動 `/api/synth_lines` は可） |
| `CUTLINE_FFMPEG` | `ffmpeg` | サムネイル抽出・フレーム輝度判定に使う ffmpeg |
| `CUTLINE_FFPROBE` | `ffprobe` | サムネイルの黒フレーム再試行位置（尺の 25%）用の ffprobe |

`CUTLINE_*` はゲートウェイのプロファイル `.env`（`<HERMES_HOME>/profiles/<profile>/.env`）か、ゲートウェイの
systemd unit の `Environment=` に書く（plugin host の子プロセスへ継承される）。`CUTLINE_EDITOR_TIMEOUT` のみ
環境変数名は従来どおり。

### 既存環境のパスを引き継ぐ例（任意）

個人環境のファイルをデータ根の外に置いている場合は、環境変数で明示する（README は例示のため任意のパス）:

```dotenv
CUTLINE_DATA_DIR=~/.hermes/cutline
CUTLINE_PROJECTS_DIR=/path/to/your/projects
CUTLINE_PROJECT_ROOTS=/path/to/your/scripts:/path/to/your/projects
CUTLINE_MEDIA_ROOTS=/path/to/your/media:/path/to/your/repo
CUTLINE_MEDIA_BASE=http://editor-host:8770
```

## 同梱スキル

- `skills/script-generation/SKILL.md` を `__init__.py` の `register(ctx)` が `ctx.register_skill(...)` で登録し、
  プラグイン有効時のみ **`cutline:script-generation`** として見える（プロファイルの `skills/` にはコピーされない）。
- プラグインを無効化すると自動的に見えなくなる。既存プロファイル側スキルとは別名前空間（`cutline:`）なので衝突しない。
- `skills/script-generation/scripts/sample_video.sh` は動画から一定間隔でフレームを抜く補助スクリプト。

## 手動配置・移行メモ

- 手動で入れる場合: リポジトリの中身を `<HERMES_HOME>/plugins/cutline/`（またはプロファイルの `plugins/cutline/`）へ配置し、
  `config.yaml` の `plugins.enabled` に `cutline` を追加（`hermes plugins enable cutline` でも可）。
  デスクトップ側だけ手動なら `desktop/plugin.js` を `<desktop-plugins ルート>/cutline/plugin.js` に置き、
  `⌘K` → **Reload desktop plugins**。
- 旧プラグイン `commentary-editor` からの移行: 旧 `plugins/commentary-editor/` と `plugins.enabled` の旧 id を削除し、
  `cutline` を有効化。**旧 pane id がレイアウトに残るため `⌘K` → Reset layout が必要な場合がある**。
- 旧来の `editor/` + 別 systemd unit 構成のままでも動く（`CUTLINE_EDITOR_BASE` がヘルス応答すれば自動起動は走らない）。

### 公開リポジトリへの同期（private 開発者向け）

private の `scripts/sync_cutline_public.py` が `dashboard/` `desktop/`（`desktop/src/**` 含む） `.github/` `server/` `skills/`、トップファイル（`plugin.yaml`, `__init__.py`, `schemas.py`, `tools.py`, `README.md`, `LICENSE`, `pyproject.toml`, `uv.lock`, `package.json`, `package-lock.json`, `tsconfig.json`, `scripts/build.mjs`, `scripts/export_openapi.py`, `scripts/gen-api.mjs`, `api/openapi.json`, `docs/FORMATS.md`）と Cutline のテスト（`test_api_types_freshness.py` 含む）を public リポジトリへ同期し（`node_modules/` は同期せず .gitignore）、個人文字列（ユーザー名・ホスト・個人パス・端末名など）をサニタイズする。禁止パターンは **テキストファイル**（UTF-8 として decode できるもの）を全走査して検査し、バイナリファイルは decode エラー時にスキップする。`--check` は書き込まずに差分と禁止パターンの有無だけを検証する。

## 右パネルのペイン（`host.openWorkspace` / `surface: 'tool-panel'`）

同じエディタを **右パネルのタブ** としても開ける（`desktop/plugin.js` の `openEditorPane`）。ペインはプラグインの
`panes` contribution ではなく **SDK の `host.openWorkspace('cutline', { surface: 'tool-panel', ... })`** で登録する
（参照: hermes-agent `apps/desktop/src/sdk/open-workspace.ts`）。

```js
host.openWorkspace('cutline', {
  surface: 'tool-panel',      // portal シェルでは右カラムのツールパネル（Overview と同じゾーン）に入る
  title: 'Cutline',
  minWidth: '16rem',
  render: () => jsx(EditorPage, { ctx }),
  onClose: () => { /* 閉じたことを ctx.storage に記録 */ },
})
```

- **どのペインになるか**: portal シェルでは pane id **`plugin-workspace:cutline`** のホスト所有ペインとして
  `data: { placement: 'right', dock: { pane: 'portal-overview', pos: 'center' } }` で登録され、Overview と同じ
  右カラムのタブに並ぶ（classic シェルではメインのワークスペースタブになる。SDK の仕様）。
  `minWidth` は既定 22rem だと右カラムの最小幅を押し広げるため **16rem** に下げてある。
- **✕（閉じる）で閉じられる。しかもプラグインは無効化されない**: ホスト所有ペインは source が `plugin:*` でなく
  `registerPaneCloser` を持つため、タブの ✕・右クリック Close / Close others・⌘W は `tree/store.ts` の
  `closeTreePane` の「プラグイン唯一のペインを閉じる → `setPluginEnabled(false)`」分岐に入らず、**そのペインだけ**を
  登録解除 + ツリーから除去する（`openPluginWorkspace` の close → `onClose`）。ルート `/cutline`・サイドバー nav・
  ステータスバー・⌘K・9 ツールは生きたまま。
  （プラグインの `panes` contribution として登録すると `source: 'plugin:cutline'` になり、✕ がプラグイン全体を
  無効化する。以前の `uncloseable: true` はその回避策だったが ✕ が消えるため、openWorkspace 方式に変更した）
- **再表示**: 閉じると登録ごと消える（dismiss ではない）ので、開き直しは `openWorkspace` の再呼び出し。
  同じ pane id なので元の位置・状態で戻る。
  - `⌘K` → **「Cutline を右パネルで開く」**（`cutline.openPane`）
  - **ステータスバー項目「Cutline」**（`STATUSBAR_AREAS.right`、order 140。`host.paneVisibility('plugin-workspace:cutline')`
    を `useValue` で購読し、`aria-pressed` に反映。クリックで閉じていれば開き、開いていれば前面へ）
  - **`+`（Open in this panel）メニュー**: hermes-agent の `PortalPanelAddToolMenu` は panes contribution /
    `registerToolPanelPane` 済みペイン（`isRegisteredToolPanelPane`）に加え、**プラグインが
    `host.registerPanelOpener({ id, paneId, title, codicon, open })` で登録した常設 row** を一覧する
    （`feat/desktop-panel-menu-plugin-panes` のパッチ適用時）。Cutline は opener `cutline:pane-opener`
    （paneId `plugin-workspace:cutline`）を起動時に登録するので、**✕ で閉じた後（openWorkspace の登録が
    消えた後）も「Cutline」行が残り**、クリックで `openEditorPane`（openWorkspace 再登録 + reveal）が走る。
    ペインが開いていて pane contribution も一覧される間は pane id で 1 行に畳まれる（`pluginPanelOpenerRows`）。
- **起動時**: プラグイン読み込み時に**毎回**自動で開く（右カラムに Cutline タブが用意され、`+` メニューにも
  Cutline が最初から出る）。`openWorkspace` は内部で reveal するため、起動時の自動オープンでは直後に
  `host.revealPane('portal-overview')` で前面を Overview に戻す。`openWorkspace` は右カラムを展開する
  （折りたたみは解除される）点に注意。開いた後で ✕ で閉じた場合は ⌘K／ステータスバーで開き直す
  （次回起動時はまた自動で開く。`ctx.storage` の `paneClosed` は直前のセッションで閉じた記録として残る）。
- **ペインを閉じても編集中の内容は失わない**: ドキュメントはモジュールレベルの共有ストア（後述）にあり、
  ペインを閉じてもメモリに残る。未保存の変更は閉じる（アンマウント）時に共有ストアの `saveDocWithCtx`
  フォールバックが保存する（保存済みなら追加保存なし）。開き直すと同じ内容がそのまま表示される。
- **旧デスクトップ**（`host.openWorkspace` が無い）ではフルページ `/cutline` にフォールバックする。
- **起動直後の配置修復**: 起動途中は `$portalShell.get()` が確定しておらず `openWorkspace` が `placement: 'main'` のタブを作ることがある（右パネルに出ず `+` メニューにも出ない）。そこで `host.isPortalShell()` の結果を `paneOpenedInPortal` に記録し、150/800/2500ms の遅延リトライとステータスバー項目の `usePortalShell()` 変化で `ensureEditorPane(ctx)` が配置を検証する。portal=true なのに main で開いていたら閉じて tool-panel で開き直す。✕ で閉じた後（`paneClosedByUser`）は自動リトライで開き直さない。`isPortalShell` / `registerPanelOpener` が無い旧デスクトップでは従来どおり openWorkspace のみ動作する。
- **レイアウトはアプリ全体で共有（他の BOT／プロファイルでも同じ右パネルが出る）**: Hermes Desktop の
  レイアウトツリーは `hermes.desktop.layoutTree.v2[.portal]`（シェル × インターフェースモード別）に保存される
  **ウィンドウ全体で 1 つ** のレイアウトで、`workspace-scope.ts` の `$workspaceMode` / `$workspaceOwnerKey` は
  「シグナル」であってペインの表示を分けるフィルタではない（bot チャットはメインのタブ列に並ぶ普通のタブ）。
  そのため YouTube 用プロファイルのチャットでも他の BOT のチャットでも同じ右パネルが見える。これは仕様どおりで、
  プラグイン側（SDK）から BOT／セッション単位にスコープする手段は無い。
- **以前の版（`area: 'panes'` の `cutline:pane`）から移行する場合**: pane id が `plugin-workspace:cutline` に
  変わるので **`⌘K` → Reset layout** でレイアウトを初期化する（旧 `cutline:pane` は未知のタブ `missingPane` として
  残る）。Reset layout 後は起動時に自動で右カラムへ入る。

### 狭い幅（ペイン）でのレイアウト

コンテナ幅を `ResizeObserver` で測り、**900px 未満** で縦積みに切り替える（`layoutMode(width)`）。

- ヘッダーは折り返しになり、**幅 520px 未満**では「台本」「元動画」「作業先」を縦積み、**520px 以上**では台本・元動画を横並びにする（`layoutMode(width).ultra` の切替）。「編集対象を開く」・保存・レンダーは折り返して溢れない
- 上段は「プレビュー（再生バー付き）＋ その下にインスペクタ（タブ: 字幕 / 音声 / 行一覧、既定高 作業領域の 30%・170〜260px、境界ドラッグで変更可）」
- タイムラインは下段のまま（残りの高さ約 42%、下限 240px）
- DOM 構造は変えずクラスとスタイルだけ切り替える（ツリーを組み替えると `<video>` が作り直されるため）
- フルページ（1440/1920）のレイアウトは従来どおり

さらに **520px 未満は `ultra`**（右カラム既定幅 ~300px 想定。`layoutMode(width).ultra`）:

- ヘッダー: 余白とボタンを詰め、ラベル付きフィールド（台本 / 元動画 / 作業先）を縦積みにする。作業先は通常折りたたみで、
  問題がある時（作業ディレクトリ未指定・台本に紐づく動画が見つからない）だけ自動で開いて理由を表示する。
  mix-only と「再生に追従」の文字ラベルは隠してチェックボックスのみ（`title` で説明）。横スクロールは出さず折り返す
- インスペクタ: 字幕タブの 3 列グリッドを **2 列**に、音声タブの 2 列を **1 列**（縦積み）に。±0.1秒などのボタンは折り返し。
  既定高は作業領域の 22%（130〜200px、境界ドラッグ可）
- タイムライン: 目盛りラベル間隔を粗く（最小 96px 間隔 → 300px 幅で約 2 分刻み）。**台本を開くと自動で 4 倍ズーム**（`defaultZoom`）で
  始まり、クリップ幅を確保（横スクロール・ズームで詳細へ）。「全体表示」で 1 倍に戻せる。
  クリップの文字は従来ルールどおり幅 56px 未満は番号のみ
- 高さ配分: 上段最小 200px / タイムライン最小 180px（`ce-root.is-ultra` で上限を緩和）

### route と pane の二重保存対策（共有ストア）

route ページ（`/cutline`）とペインは **同時にマウントされうる**。同じ台本を 2 つの `EditorPage` が
別々に持つと、入力停止後の自動保存が互いの内容を上書きするため、次のように分けた（`createDocStore` / `createAutosave`）。

- **共有（モジュールレベルの単一ストア）**: ドキュメント（meta / lines / peaks）、dirty、保存状態（未保存/保存中/保存済み/失敗）、
  「再レンダーが必要」、Undo/Redo 履歴。どちらのインスタンスの編集も即座にもう片方へ反映される
- **インスタンスごと**: 選択行、再生位置、ズーム、タブ、スクロールなどの表示状態
- **保存の調停**: 自動保存タイマーは 1 本だけ（最後に dirty にした方から 1 秒後に 1 回）。保存は 1 リクエストのみ
  （`beginSave()` が保存中は null を返す）。実行者は最後にマウントされたインスタンスで、片方が閉じても残りが保存する。
  両方アンマウントされた場合（ペインを閉じた等）はプラグイン登録時に積んだフォールバック（`saveDocWithCtx`）が保存し、
  アンマウント時には未保存の変更をその場で 1 回保存する
- **保存中の編集を取りこぼさない**: `beginSave()` は保存対象 doc のスナップショット（参照 + 世代）を token として返し、
  `markSaved(token)` は現在の doc がその token と同じ時だけ dirty を落とす。保存の await 中に編集が入っていた場合は
  dirty を維持して再保存をスケジュールし、別台本へ切り替わっていた場合は古い完了を無視する
- **読み込み**: 同じ台本の key を別インスタンスが読み込んでも `force` なしでは上書きしない（編集中の内容を守る）。
  「開く」ボタンのみ明示的にサーバー内容で置き換える。別の台本を開いた側は選択欄ももう片方へ同期する
- **キー操作**: window のキーリスナーも 2 つになるため、処理するのは「最後にポインタ/フォーカスしたインスタンス」だけ

## 台本・元動画の選択 UI（ヘッダーと動画ピッカー）

ヘッダーは「どの台本・どの元動画・どの作業先で編集するか」をラベル付きで示す。

- **台本**: ラベル付きの既存 `Select`。最近開いた台本（`ctx.storage` の `recentScripts`）が先頭、末尾に区切り線と
  **「＋ 新規台本を作成…」**（sentinel `__new__`、名前入力モーダル）。選ぶと下書きのみ更新（台本 meta の
  `source_video` / `project_dir` が下書きの動画・作業先に追随）。
- **元動画**: 専用フィールド（フィルムアイコン＋現在の動画名 1 行省略＋「変更」／「動画を選ぶ」ボタン）。
  補助行に状態を表示: 「台本に紐づく動画」／手動で選んだ時「今回選んだ動画」／台本の `meta.source_video` が
  一覧に見つからない時「台本に紐づく動画が見つかりません。元動画を選び直してください」。
- **作業先**: 通常は折りたたみ（`作業先 ▾`）。未指定や動画未発見など問題がある時だけ自動で開いて理由を表示。
  入力欄はフルパスも編集でき、キーボードで開ける（tooltip 依存にしない）。
- **「編集対象を開く」**: 下書きの script/video/project_dir をまとめて適用し `/api/project` を呼ぶ。
  未保存の変更がある時は「保存して開く／破棄して開く／キャンセル」を確認する。候補を選んだだけでは開かない。

### 動画ピッカー（2 モード）

- パネル実効幅 **760px 未満**（右パネル ~300px を含む）: パネル内を一時的にピッカー表示へ切替（インライン）。
  上から [← 戻る]＋検索（`SearchField`）＋絞り込み → 16:9 プレビュー → 一覧（`ScrollArea`、行高 60px 固定の疑似仮想化）
  → 確定フッター。高さが足りない時はプレビューを「プレビューをたたむ」で畳める。
- **760px 以上**: `Dialog`（幅上限 960px、高さ `min(600px,84vh)`）。左に検索＋一覧、右にプレビュー＋詳細、確定フッター固定。
  ホスト `DialogContent` には `className="ce-picker-dialog"`（外側 shell）に加えて
  `bodyClassName="ce-picker-dialog-body"`（内側 body を grid + overflow-y:auto から flex 縦積み・padding 0・overflow hidden に上書き）と
  `overlayClassName="ce-picker-overlay-dim"`（濃いスクリム）を渡す。Dialog はポータルに出るため、
  ピッカー内のボタンは `.ce-picker button` で自前の背景・枠・文字色を担保する（ホストの ghost/xs が素のテキストに見えない）。
  不透明サーフェスはホストの `--ui-chat-bubble-opaque-background`（フォールバック `--dt-card`/`--background`）を使う
  （`--ui-bg-*` は半透明前提のため動画の上では読めない）。
- 一覧行: サムネイル 64×36（16:9）＋名前（最大 2 行）＋フォルダ名・更新日（取得済みなら尺）。更新日新順。
  「すべて／最近使った動画」切替（最近使った＝実際に開いたプロジェクトから `recentVideos` に記録）。
- サムネイル: 1 枚目は `at=5` 秒（短尺 <=10 秒は尺の中央）。可視行＋前後行だけ遅延取得（同時 2 件まで）。
  API が無い／失敗時は動画アイコン＋試聴で選べる。全件サムネ・全件 ffprobe はしない。
- 試聴: **候補を選んだだけ・ホバー・矢印キー移動では再生しない**。「10秒試聴」で共有 `<video>` を再生
  （初期は無音、音声は「音声を出す」で明示操作）。シークスライダーで確認位置変更可。候補変更・Esc・閉じる・確定で
  停止＆ソース解放。再生失敗時は「この動画はプレビューできません（採用はできます）」。
- `この動画を使う` は**下書きへ反映するだけ**（`/project` は呼ばない）。編集画面の適用は「編集対象を開く」。
  `キャンセル`／`← 戻る` は編集対象・再生位置を変えない。
- キーボード/a11y: 開くと検索にフォーカス、一覧は単一選択 `listbox`（↑↓ でフォーカス移動、Enter/Space で候補選択、
  採用は別ボタン）。Esc で閉じて起点へ。ピッカー内のキーはエディタの再生・削除ショートカットへ伝播させない。
  疑似仮想化してもフォーカス対象行は DOM に保持する。
- 空/エラー表示: 未選択「元動画を選ぶ」／読込中「動画一覧を読み込み中…」／失敗「動画一覧を読み込めませんでした」＋`再試行`／
  空「動画が見つかりません」／検索 0 件「検索条件に合う動画がありません」＋`検索をクリア`（`最近使った動画` で 0 件のときは
  `すべての動画を表示` も出す）。検索は名前・パスの **NFKC 正規化＋trim＋小文字化**で照合し（`ケイン` などの日本語も可、
  半角カナ/全角英数も正規化）、検索欄の下に「名前・パスで検索（例: ケイン）。全角/半角は区別しません」のヒントを出す。
  0 件メッセージは `.ce-vnotice` として十分な高さを持たせ、インライン/ダイアログどちらでも潰れず見えるようにする。

### 実ブラウザでの UI 回帰検証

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

### サムネイル API（`GET /api/thumb`・ゲートウェイ中継 `GET /api/plugins/cutline/thumb`）

- `GET /api/thumb?path=<URLエンコード済み絶対パス>&at=5` → JPEG 320×180（16:9、scale+crop）。パスは `/api/media` と同じ
  `MEDIA_ROOTS` 検証（範囲外 403、不存在 404）。
- 1 枚目 `at=5` が真っ黒（平均輝度 < 10）だったら、尺の **25%** の位置を 1 回だけ試して差し替える（`CUTLINE_FFPROBE` で尺を取得）。
- キャッシュ: `<DATA_DIR>/thumbs/<hash>.jpg`（キー = 正規化パス＋mtime＋size＋at＋`THUMB_VERSION`＋サイズ）。
  上限 200 件 / 50MB を超えたら古いものから削除（`_prune_thumbs`）。
- ゲートウェイ `dashboard/plugin_api.py` の `GET /thumb` がバイナリ透過中継する。plugin.js は `mediaUrl(base,'/thumb')` で
  直結／中継を自動で切り替える。

## 音声（TTS）プロバイダ切替（Irodori-TTS 対応）

TTS はモデル同梱ではなく **HTTP 接続先の登録簿（プロバイダ設定）** と **台本ごとの「使う声」（`meta.tts`）** に分けて扱う。
接続は常に Cutline バックエンド経由（ブラウザからプロバイダへ直接行かない／秘密を UI・台本・ログに出さない）。

### 対応プロバイダ（テンプレート）

| 種類（固定 ID） | 既定 base_url / model | 声の指定 | 備考 |
|---|---|---|---|
| **Irodori-TTS（OpenAI互換）** `irodori-openai` | `http://127.0.0.1:8088` / `irodori-tts` | ①登録済み声ID（`none` は「指定なし（none）」= no speaker condition の正当値） ②**声の特徴を文章で指定**（`voice:"none"` + `irodori.voice_caption`）③参照音声（`irodori.ref_wav` のみ・`voice:"none"`固定。旧データの声IDは保存時に無視）＋「話し方（任意）」（`irodori.style_caption`）・`speed`（既定 1.0） | `POST {base}/v1/audio/speech` body `{model, input, voice, response_format:"wav", speed?, irodori:{voice_caption?, style_caption?, ref_wav?}}`。レスポンス wav は 24kHz mono PCM16 に変換して既存 `voice.wav` 組立へ。**Irodori-TTS-Server の実ルート**: `GET /health`, `GET /v1/models`, `POST /v1/audio/speech`, `GET /v1/audio/voices`（`{"object":"list","data":[{"id":"none",...}]}`）、`POST /v1/audio/speech/duration` |
| **Qwen3-TTS（ローカル）** `qwen3tts` | `http://127.0.0.1:8140/v1/tts` | 話者名（speaker）・読み上げ指示（instruct） | 既存リクエストボディ互換 `{text, language:"Japanese", speaker, non_streaming_mode:true, instruct?}` → `{audio: base64}`。速度・Irodori 固有欄は出さない |
| **OpenAI互換カスタム** `openai` | `http://127.0.0.1:8000/v1` / `tts-1` | 声ID（voice）・対応する場合のみ speed | `{model, input, voice, response_format:"wav", speed?}`。`irodori` 欄なし |
| **VOICEVOX** `voicevox` | ― | ― | **今後対応予定**（一覧に表示・選択/保存不可） |

- 共通項目: 表示名 / ベースURL / 認証用の**環境変数名**（任意。API キー本体は入力・保存・応答・ログに出さない。送信時に `os.environ[name]` から `Authorization: Bearer` を付ける）。`127.0.0.1` は「Cutline のバックエンドが動くマシン」。
- Irodori の初回案内: **サーバーを起動 → URL を入力 → 接続テスト → 試聴 → 設定を保存**（未設定時は大きめの案内、設定済みでは補足に縮小）。Cutline はモデル導入を行わず、起動コマンド未設定ならサーバーも起動しない。下記「オンデマンド起動・自動停止（lifecycle）」を設定した場合だけ、使うときだけ起動し無通信で自動停止する。
- **Irodori-TTS-Server v5-Small-MF（MeanFlow 蒸留版）の制約**: `voice_caption` は非対応で HTTP 400（`"This MeanFlow model was distilled without voice captions; use a speaker reference or no speaker condition"`）。Cutline はこの `error.message` を状態表示にそのまま表示する。`style_caption`（話し方）は MF でも利用可。声の特徴キャプションを使うには非 MeanFlow の `Irodori-TTS-v5-Small` 等、または PDD 蒸留版（対応ランタイム）が必要。声を指定しない `voice:"none"`（id モード）と参照音声（`ref_wav`）は MF で利用可。
- OpenAI 互換の速度（`speed`）はプロバイダ設定 `supports_speed` が true の接続先だけ UI に表示し、リクエストにも含める（詳細フォームのチェックで明示。未確認の接続先には送らない）。
- Irodori-TTS-Server の起動例（別プロセス。ここはモデル環境ごとに読み替え）:
  ```bash
  # 例: Irodori-TTS-Server を 8088 で起動（OpenAI 互換 /v1/audio/speech を提供）
  python server.py --host 127.0.0.1 --port 8088
  # 認証を付ける場合は環境変数にトークンを置き、UI の「認証用の環境変数名」にその名前だけを書く
  export IRODORI_TTS_TOKEN='...'
  ```
### オンデマンド起動・自動停止（lifecycle）

- プロバイダ設定に追加できる項目: `start_command` / `stop_command`（**argv の文字列リスト**、または1行のコマンド文字列。UI では JSON 配列の1行入力。空なら無効）、`start_timeout_seconds`（既定 300、1〜600）、`idle_stop_seconds`（既定 600。0 で自動停止なし、60〜7200）。
- **shell=True 禁止・argv 実行のみ**。先頭トークンは `ssh` / `powershell` / `pwsh` / `cmd` / `bash`（`.exe` 可）に限定し、空要素・制御文字・40個超・2000文字超を拒否する。コマンド内容はログに残さない。秘密はコマンド引数に書かず、`ssh` の鍵認証等を使う。未設定なら従来どおり（コマンドを実行しない）。
- **ゲートウェイの 60 秒上限**: デスクトップ→ゲートウェイの hosted plugin リクエストは無応答 60 秒で 504（`plugin 'cutline' did not answer within 60s`）になる（`hermes-agent/hermes_cli/web_server_plugin_profiles.py` の `HOSTED_REQUEST_TIMEOUT_SECS`。ゲートウェイ側は変更しない）。そのため **HTTP の `/api/tts/test`・`/api/tts/preview` は起動を待たない**。停止中プロバイダで `start_command` がある場合は `state: "not_running"` を即返し、起動待ちはしない。
- `POST /api/tts/start`（ゲートウェイ中継 `/tts/start`）で非同期起動する: health OK なら `{ok:true, state:"running", running:true, started:false}` を即返す。health NG かつ `start_command` あり → プロバイダ毎に単一起動のロック（二重リクエストは既存起動に相乗り、`already_starting:true`）でバックグラウンドスレッドを開始し、**即座に** `{ok:true, state:"starting", running:false, starting:true}` を返す（起動コマンド実行 20秒上限 → `start_timeout_seconds` まで 2秒間隔で health ポーリング）。health NG かつ起動コマンドなしは `{ok:false, state:"unreachable", message:"接続できません…（起動コマンド未設定）"}`。進捗は `GET /api/tts/providers` の `running` / `starting` / `start_error` / `lifecycle.started_by_us` で確認する。起動完了時は `started_by_us:true` を記録し、失敗時は `starting:false`・`start_error`（「起動コマンドを実行しましたが起動しませんでした（起動待ち N 秒）」＋終了コード等。コマンド内容は出さない）。
- **自動停止**: `app.py` の lifespan でデーモンスレッドを開始（30秒間隔 tick、`stop_lifecycle_monitor` で終了）。`started_by_us` かつ `idle_stop_seconds` 経過かつ `stop_command` ありのときだけ `stop_command` を実行（20秒上限）し、状態（`running` / `started_by_us` / `last_used` 等）をリセットする。`last_used` は成功・失敗を問わずプロバイダごとにスレッド安全に記録する。テストは `lifecycle_tick(now=...)`・`start_lifecycle_monitor(短い間隔)`・`_clock` 差し替えで検証できる。
- `GET /api/tts/providers` / `POST /api/tts/providers` の各プロバイダに `start_command` / `stop_command` / `start_timeout_seconds` / `idle_stop_seconds`、`running`（health キャッシュ、短 timeout。`starting` 中は起動スレッドの記録値を返す）、`starting`（bool）、`start_error`、`lifecycle:{configured,has_start_command,has_stop_command,start_timeout_seconds,idle_stop_seconds,running,starting,start_error,started_by_us,last_used}` を追加。`POST /api/tts/test` の結果にも `started` / `start_attempted` / `waited_seconds` / `started_by_us` / `running` / `has_start_command` / `starting` を追加（停止中＋起動コマンドありは `state:"not_running"`）。`/api/tts/preview` も同じく停止中は `state:"not_running"`（JSON は 200、audio は 502 の本文）。
- レンダー（`make_longform` の `synthesize` → `ensure_ready` 同期起動）は HTTP UI 経由ではないため従来どおり同期起動してよい（60秒上限の対象外）。
- ゲートウェイ中継（`dashboard/plugin_api.py`）は `/tts/start` を追加し、`/tts/test`・`/tts/preview` は通常の `TIMEOUT` のまま（起動待ち用の timeout 延長はしない）。plugin.js 側も `/tts/start` → `GET /tts/providers` ポーリングを使い、単発 HTTP リクエストで起動を待たない（`timeoutMs` も延長しない）。
- UI: 一覧/詳細に「**起動中**」（running）、「**起動中…**」（起動処理中 starting）、「**停止中（必要時に起動）**」、「**未設定**」を表示（停止中でも `接続テスト`/`試聴` は押せる）。詳細の **詳細設定**（`<details>`）内に 起動コマンド / 停止コマンド / 起動待ち秒（1〜600）/ アイドル停止秒（0で自動停止なし・60〜7200）と説明「起動コマンドを設定すると、使うときだけ同じマシンの TTS サーバーを起動し、無通信が続くと自動で停止します」を置く。`試聴`/`接続テスト` 押下時、停止中で起動設定があるプロバイダは `POST /tts/start` を呼び、**「サーバーを起動中…（最大◯秒）」** を表示したまま 1.5 秒間隔で `GET /tts/providers` をポーリング → `running:true` になったら自動で本来の `/tts/test` または `/tts/preview` を実行する。`start_timeout_seconds` を超えて running にならない場合は `start_error` があればそれを、なければ「起動コマンドを実行しましたが起動しませんでした（起動待ち N 秒）」を表示する。ポーリング中に画面を閉じる・プロバイダ切替・入力変更があった場合はポーリングを中止し、古い結果を採用しない（世代トークンとタイマーキャンセル）。300px でも横スクロールしない。
- Windows×GPU 実機構築例（Windows + RTX 3070 Ti 8GB）: `C:\path\to\Irodori-TTS-Server` で `uv sync --extra cu128`（torch 2.10.0+cu128 CUDA OK）。環境変数 `IRODORI_HF_CHECKPOINT=Aratako/Irodori-TTS-v5-Small-MF`、`IRODORI_MODEL_PRECISION=bf16`、`IRODORI_CODEC_PRECISION=bf16`、ホスト `0.0.0.0:8088`。Windows タスクスケジューラ `IrodoriTTS` 経由の `start.ps1`（`-Wait -TimeoutSeconds 240`）／`stop.ps1`（8088 の listen プロセスを停止）を用意する。初回（コールド）は約 200 秒、ウォームは約 25 秒。`ssh` は `ssh config` の別名（別鍵で失敗）ではなく **IP 直指定**を使い、鍵認証でパスワードなし実行にする。停止時は C（sshd）ではなく サーバー側の `stop.ps1` を実行する。Cutline の起動/停止コマンドはバックエンドが動くマシン上で実行される（別マシンなら鍵認証 ssh 経由）。例（JSON argv、`start_timeout_seconds: 300`）:
  `["ssh","-o","BatchMode=yes","-o","ConnectTimeout=8","user@example-host","powershell","-NoProfile","-ExecutionPolicy","Bypass","-File","C:\\path\\to\\Irodori-TTS-Server\\start.ps1","-Wait","-TimeoutSeconds","240"]`
  `["ssh","-o","BatchMode=yes","-o","ConnectTimeout=8","user@example-host","powershell","-NoProfile","-ExecutionPolicy","Bypass","-File","C:\\path\\to\\Irodori-TTS-Server\\stop.ps1"]`
  この例では `idle_stop_seconds: 600` 程度、コールド起動を待つため `start_timeout_seconds` は 300 を推奨。
- テスト: `tts_probe.py`（101 checks）がダミー起動/停止スクリプトとローカル HTTP スタブで (a) 停止中の test/preview が同期起動せず即 `not_running` → `/tts/start` が即時 `starting`（二重 start で起動コマンド1回）→ GET ポーリングで running → test/preview 成功、(b) 非同期 start_timeout 失敗の `start_error` 文言（終了コード・秘密非漏洩）、(c) 短い tick の自動停止と状態リセット、(d) shell 禁止・argv/先頭トークン/範囲検証、(e) 未設定は従来動作、を検証する。plugin 側は jsdom probe で 停止中→試聴/接続テスト→起動待ち文言→ポーリング→自動 preview/test、start_error/タイムアウト文言、途中キャンセルを検証し、実ブラウザ 300px でも起動待ち表示を確認する。

- 保存先: `<DATA_DIR>/tts.json`（`CUTLINE_DATA_DIR` 配下、既定 `~/.hermes/cutline`）。`{schema, revision, providers:{id:{id,kind,name,base_url,model,api_key_env,enabled,supports_speed,start_command,stop_command,start_timeout_seconds,idle_stop_seconds,updated_at}}}`。保存のたび `revision` が上がる。URL は http/https のみ・ユーザー名/パスワード埋め込み拒否・クラウドメタデータIP/ホスト（`169.254.0.0/16` 等のリンクローカル、`100.100.100.200`、`fd00:ec2::254`、`metadata.google.internal` 等、10進/16進IPv4表記も正規化）を拒否（loopback/private は許可）、HTTP リダイレクトは自動追従しない（`_NoRedirectHandler`。3xx は最終URLを直接指定するよう明示エラー）、環境変数名は `[A-Za-z_][A-Za-z0-9_]*`、参照音声は制御文字・`..` を拒否し絶対パス必須（`CUTLINE_TTS_REF_ROOTS` を設定すると許可ルート検証も行う）。タイムアウト必須。

### `meta.tts`（台本 JSON に保存）

```json
{
  "providerId": "irodori-openai",
  "model": "irodori-tts",
  "voice_mode": "caption",            // "id" | "caption" | "ref"
  "voice": "none",                    // id: 登録済み声ID（"none" 可） / caption: "none" / ref: "none" 固定
  "voice_caption": "落ち着いた低めの女性",  // caption のとき必須
  "style_caption": "少しゆっくり",          // 話し方（任意）
  "speed": 1.0,
  "ref_wav": "/voices/ref.wav",       // ref のとき必須（サーバーから見える絶対パス）
  "instruct": "..."                   // qwen3tts の読み上げ指示
}
```

- `meta.tts` が無い旧台本は **従来どおり `meta.voice` / `meta.instruct` の Qwen3 経路**（`/v1/tts`・キャッシュキー `speaker|instruct|text` も互換）。
- `meta.tts` のプロバイダ設定が未設定・無効・消失している場合、**別の声へ無断で切り替えず**、レンダー開始時にエラーで停止する。
- `/api/save` は `meta.tts` を検証・正規化して保存（不正は 400）。`/api/project` はそのまま返す。

### API（エディタ `/api/tts/*`・ゲートウェイ `/api/plugins/cutline/tts/*`）

- `GET /api/tts/providers` → `{ok, schema, revision, providers:[{id,kind,name,base_url,model,api_key_env,api_key_env_set,enabled,configured,coming_soon,updated_at}]}`（秘密値なし）
- `POST /api/tts/providers` body `{provider:{id,kind,name,base_url,model,api_key_env,enabled}}` または `{providers:[...]}` → 保存・`revision` +1（VOICEVOX は 400）
- `POST /api/tts/start` body `{provider:{...}}` または `{providerId:"..."}` → 非同期起動要求（上記の即時応答。進捗は GET /api/tts/providers）。
- `POST /api/tts/test` body `{provider:{...}}`（**未保存の入力でも可**・合成はしない GET のみ・**起動は待たない**）→ `{ok, state, http_status?, message}`。停止中（health NG かつ start_command あり）は `{ok:false, state:"not_running", message:"サーバーが停止しています。起動してから接続テストしてください", starting, start_error?}` を即返す。確認先は種類別: Irodori は `{base}/health` → `{base}/v1/models`（`base` が `/v1` 終端なら `/health` は origin、models は `{base}/models`。**base ルート自体には GET しない**）、OpenAI 互換カスタムは `{base}/v1/models` → `base`、Qwen3-TTS は設定 URL 自体（POST 専用で GET 405 でも到達と判定）。文言: 2xx「接続OK・合成未確認」／POST 専用等で 404/405 のみ確認できた場合「サーバーに到達・合成未確認」（state `reachable`・一覧は中立ドット）／401・403「認証に失敗しました。環境変数名とサーバー側のキーを確認してください」／到達不可「接続できません。URLとサーバーの起動状態を確認してください」／タイムアウト「接続がタイムアウトしました」／5xx「サーバーエラー (HTTP 503)」など。UI は `state` を保持して文言とエラー表示を分ける
- `GET /api/tts/voices?providerId=...`（対応プロバイダのみ。Irodori は実サーバの `GET /v1/audio/voices` を読み、`{"object":"list","data":[{id,...}]}` の `data[]` から `id` と任意の表示名を拾う。`id:"none"` は「指定なし（none）」と表示し選択肢に含める。旧 `/v1/voices` はフォールバックしない。`base_url`/`model`/`api_key_env` のクエリ上書きで未保存設定も可）→ `{ok, supported, voices:[{id,name}], ...}`
- `POST /api/tts/preview` body `{provider:{...}, tts:{...}}`（**未保存の入力でも可**）→ 短い固定例文（台本文は送らない）を合成。既定は WAV バイナリ（`audio/wav`）、`?format=json` は `{ok, mime, audio_base64, bytes}`、失敗時は `{ok:false,state,message}`（JSON 中継は 200 で返す）。既存の行音声・字幕・台本は**上書きしない**。
- ゲートウェイ `dashboard/plugin_api.py` が `/tts/providers`（GET/POST）`/tts/test` `/tts/voices` `/tts/preview`（既定 JSON、`?format=audio` で WAV バイナリ）を中継する。

### 行の挿入 / 追加（行一覧・字幕タブ）
- 行一覧の各行右端（音声バッジの左）に `＋` ボタン（`title="この行の下に挿入"`、`aria-label="行N の下に挿入"`、`data-ce-insert-after`）。クリックでその行の直後に新しい行を挿入（ロック中の行の下にも可、新行は unlocked）。
- 行一覧のフッターに「＋ 行を追加」（`data-ce-add-row`、最終行の後ろに追加。行0件のときは `at=0`）。字幕タブの操作行下に「＋ 下に行を挿入」（選択行の下、`data-ce-insert-sub`）。
- 新行の初期値: `text="新しい行"`、`id=Lxxxx`（既存の最大番号+1）、`at` は現在行の終わり（`/api/project durations` → 行.dur → 文字数推定）〜次の行の `at` の中点を 0.1s 丸め。余白が 0.6s 未満なら `row.at + 0.1` を下限に `次の行の at - 0.1` へ clamp。最終行の後ろは `row.at + dur + 1.0`。動画長で clamp。挿入後の行順は `at` 昇順（同値は ID 順）。
- 挿入は共有ドキュメントストアの `mutate` に乗せて既存 autosave（`/api/save`）で保存する（未保存編集があっても同一 doc として保存され、base_revision 競合は既存のバナー/マージ/再読込の流れに乗る）。`Ctrl+Z`（`future` 含む Redo）で挿入前に戻れ、Undo 後の状態も autosave される。
- 挿入後は新行を選択して行一覧/タイムラインをスクロールし、字幕タブへ切り替えてテキスト欄をフォーカス＋全選択（そのまま入力すると仮テキストを置換）。新行は未生成バッジ `♩未` で表示され、保存後は `CUTLINE_AUTO_SYNTH` の自動生成ワーカーが走って `…` → `♪` にライブ更新される。空テキストの行はワーカーが合成をスキップする。

### 行音声の自動生成（`server/synth_worker.py`・`/api/synth_*`）

- **text照合（必須）**: 行音声のファイル名 `NNN-<hash>.wav` は `line_audio_cache.line_cache_key`（meta.tts は provider/設定リビジョン/モデル/声/速度/形式の digest + text、旧台本は `speaker|instruct|text`）で決まり、`make_longform` と参照側が共有する。`project_files.line_audio_path(project_dir, index, script)` は script が渡されたとき **現在の行テキスト＋TTS設定から期待される hash の wav だけ**を返し、一致しなければ None（旧テキスト/旧設定の stale wav は無視）。`line_audio_ready` / `line_durations` / `line_peaks` も同様。未生成行の durations は文字数推定（`estimate_duration`）。
- **API**:
  - `POST /api/synth_lines` body `{script_path, project_dir, force?:false}` → `{ok:true, started, alreadyRunning?, running, queued, done, total, currentIndex, errors, startedAt, finishedAt?, providerId}`。プロジェクトごとに1本だけ直列実行し、台本順に未生成（text/TTS設定不一致）の行だけを `tts.synthesize`（内部で ensure_ready のオンデマンド起動）で生成。`force:true` は一致済み行も再生成。
  - `GET /api/synth_status?project_dir=...` → `{running, queued, done, total, currentIndex, errors:{index:message}, startedAt, finishedAt, providerId}`。
  - `/api/project` は同内容を `synth` に載せ、各行に `audio_state: "ready"|"missing"|"generating"|"error"` を付与。`line_audio`/`durations`/`peaks` は text照合ベース。`/api/line_audio` は `script_path` を受け取り（省略時は `project_dir` から台本を探索）、stale/未生成なら **404**。ゲートウェイは `/synth_lines`・`/synth_status` を中継し、`/line_audio` の `script_path` も転送する。
  - `POST /api/save`（および add_lines / replace_block）で未生成行があれば自動でワーカーを開始（`CUTLINE_AUTO_SYNTH=0` で無効化）。実行中に再保存された場合は次ループで最新台本を読み直して対象を再評価し、生成結果を書く直前に最新テキストの期待 hash と照合して古ければ破棄する。書き込みは一時ファイル→`os.replace` の原子書込み、成功後に同 index の旧 wav を整理。失敗行は `errors[index]` に記録して続行し、ワーカーは落ちない。
- **UI**: 行一覧の各行右端に状態バッジ（生成済み `♪` アクセント色 / 未生成 `♩未` グレー / 生成中 `…` 黄色 / エラー `!` 赤）を出し、`data-ce-audio-state`・`aria-label`（「音声: 生成済み」「音声: 未生成」「音声: 生成中」「音声: 生成エラー」）・`title` を付与。タイムラインクリップの title も最新状態。1.5秒周期で `/synth_status` を確認し、進捗や完了を検知したら `/project` を再取得（`mergeProjectAudioMeta` で未保存本文を壊さず durations/peaks をマージ）。生成中は「音声生成中 done/total」を表示。プレーヤー同期再生は未生成/404 行で無音のまま、生成完了後はその行から再生される。

### レンダー（`server/make_longform.py`）

- プロバイダ dispatch: `qwen3tts` / `irodori-openai` / `openai`（将来 `voicevox`）。Irodori/OpenAI の wav は 24kHz mono PCM16 に変換して `voice.wav` 組立に載せる。
- 行音声キャッシュ（`lines/NNN-<key>.wav`）のキーに **本文＋providerId＋設定リビジョン＋API モデル＋声ID/キャプション/参照素材/話し方＋速度＋音声形式** を含む（旧台本は従来式）。参照側は `line_audio_path(..., script)` で **現在テキスト/TTS設定の期待 hash と一致する wav だけ**を採用する（旧 mtime 優先は script 省略時の互換動作のみ）。`make_longform` は新しい行 wav を書いたとき（またはキャッシュヒット時）に同 index の旧ハッシュ wav を削除して `lines/NNN-*.wav` を1本に保ち、`synth_worker` も同じ規則で原子書込み＋旧 wav 整理を行う。声設定や `tts.json` の保存で digest が変わり、`--mix-only` でも古い `voice.wav` を再利用せず再生成する（`voice.meta.json` の署名と不一致なら再生成）。台本 `meta.tts` 保存で `render.mp4` より新しくなり「再レンダーが必要」バッジも出る。既存 `meta.audio`（音量・BGM）の挙動は不変。

### UI（デスクトップ）

- 台本ヘッダーに **声チップ** `[🔊 声: Irodori-TTS / 落ち着いた低めの女性 ▾]`（未設定は `声: 未設定`、旧台本は `声: Qwen3-TTS（ローカル） / <meta.voice>`）→ クリックで **音声（TTS）ビュー**。
  ビューは動画の上に全面オーバーレイするため、背景は半透明の `--ui-bg-primary` ではなく不透明な `--ce-surface`
  （`--ui-chat-bubble-opaque-background` / `--dt-card` / `--background`）を使い、入力欄・セレクト・ボタン（`ce-tts-primary` はアクセント色＋濃色文字）も
  自前 CSS で可視色を担保する。狭幅 300px でも 1 カラム・横スクロールなし（`ui_browser_probe` でフルページ／300px・ライト/ダークの計算値と可読コントラスト、キーボード完走を検証）。
- ビュー上部「**この台本で使う声**」: プロバイダ select（**有効かつ保存済みのプロバイダだけ新規選択可**。既存台本が無効/未設定プロバイダを指す場合は現在値として残し、修復案内と詳細への導線を出す）→ 種類別フォーム（Irodori: 声の指定＝登録済み声ID／文章で指定／参照音声は**択一**で、参照時はパス欄のみ＋話し方＋速度。Qwen: 話者名・読み上げ指示。OpenAI: 声ID・`supports_speed` が true の時だけ速度）→ `試聴` `この台本で使う`。
  - `試聴`: 試聴を合成中… → 試聴を再生 → 再生中 [停止]。入力変更で古い結果は「未確認」に戻り、遅れて返った応答は現在の入力と一致しない限り採用しない。
  - 適用状態は `未適用` / `適用済み（未保存）` / `適用済み（保存済み）` / エラー（`is-error`・`role=alert`）を別表示。`この台本で使う` は `meta.tts` を台本下書きに反映（台本への保存は通常の保存操作）。
- 下部「**プロバイダを管理**」: 一覧（✓ 使用中・種類ラベル・有効/無効・ローカル・未設定・接続OK/接続エラー/今後対応予定。未テストは中立ドット＋未確認。テスト結果は**現在の保存済み設定のシグネチャと一致する時だけ**採用）→ `＋ 音声プロバイダを追加`（テンプレート選択）→ 詳細フォーム（表示名 / ベースURL / APIモデル名 / 認証用環境変数名 / 有効スイッチ / OpenAI は速度対応チェック / `接続テスト` `サンプル音声で試聴` `設定を保存`）。
  - **保存と適用は別操作**: `設定を保存` は `tts.json` のプロバイダ設定、`この台本で使う` は台本の `meta.tts`。`接続テスト` と `試聴` は**保存前の入力のまま**実行できる。詳細の試聴は台本の声ではなく疎通確認用の**サンプル音声**（Irodori は固定キャプション、未取得の声IDを決め打ちしない）。API エラー時は `message` に加えてサーバーの `detail`（`error.message` 等）も `role=alert` の状態表示に含める（MeanFlow の `voice_caption` 400 など）。
  - 保存直後の成功表示だけでは未保存扱いにしない。破棄確認は**初期値との差分がある時だけ**、幅切替・プロバイダ切替・テンプレート選択・閉じる経路すべてで出す。フォーカスは確認内へ移り Tab を循環させ、残す/破棄後に適切な要素へ戻す。
  - フルページは幅 **760px 以上で一覧 240px ＋ 詳細の 2 カラム**、未満は 1 カラム。狭幅（ペイン ~300px）はモーダルを重ねず「この台本で使う声 → プロバイダ一覧 → 詳細」を 1 カラムで切替（未保存入力がある時だけ戻る/切替/閉じるで確認）。
- **パネル実効幅**でレイアウトを決める（ウィンドウ幅の `@media` ではない）: 300px では入力・ボタンを縦積み（`.ce-tts.is-compact`）、長い URL・名前・エラーを折り返して横スクロールなし。ラベルは `label htmlFor`/`id`、Select は `aria-labelledby`、補足は `aria-describedby`。TTS はモーダル（`role=dialog`・`aria-modal`）で背景へ Tab が抜けず、開く/詳細へ/戻る/閉じる（Esc を含む。未保存があれば破棄確認）でフォーカス移動し、閉じると声チップへ戻る。キーボードだけで 声チップ→詳細→サンプル試聴→適用→戻る が完走可能。

### 環境変数（TTS 関連・任意）

| 変数 | 既定 | 用途 |
|---|---|---|
| `CUTLINE_QWEN_TTS_URL` | `http://127.0.0.1:8140/v1/tts` | 旧台本（meta.tts なし）の Qwen3-TTS URL。プロバイダ設定 qwen3tts の base_url とは別 |
| `CUTLINE_TTS_REF_ROOTS` | （無し） | 設定時、Irodori の `ref_wav` をこのルート配下に限定（`os.pathsep` 区切り） |
| `CUTLINE_TTS_TEST_TIMEOUT` | `5` | 接続テスト・声一覧取得のタイムアウト秒 |
| `CUTLINE_TTS_SYNTH_TIMEOUT` | `150` | 合成のタイムアウト秒 |
| `CUTLINE_TTS_PREVIEW_TIMEOUT` | `60` | 試聴合成のタイムアウト秒 |

### 未確認事項

- 実機 Windows の Irodori-TTS-Server v5-Small-MF では `POST /v1/audio/speech`（`voice:"none"`, `style_caption` あり）と Cutline `/api/tts/preview` が成功することを確認済み。`voice_caption` は MeanFlow 版では 400 になるため非 MF / PDD 版が必要。Cutline の自動テストはローカルのダミー HTTP サーバー（`/v1/audio/voices` の `data[]`、`/health`、`/v1/audio/speech` の MeanFlow 400 等）で検証しており、PDD 蒸留チェックポイントでの実合成は未確認。
- 実機 Windows での音声試聴（`<audio>` の data URL 再生）・Irodori サーバーの実応答速度は未確認。
- 実機 Windows の SSH 起動/停止コマンド（`start.ps1`/`stop.ps1`・タスクスケジューラ `IrodoriTTS`）は実機で確認済みだが、Cutline の自動テストはダミーコマンド（bash + ローカル HTTP スタブ）のみで検証している。実機 ssh 経由の自動起動・自動停止は未検証。

## 人と AI の同時編集（revision・楽観ロック・行ロック・履歴・外部変更の反映）

台本 JSON にプロジェクト `revision`（整数）と行ごとの `id` / `locked` / `origin` を持たせ、
人（Hermes Desktop の UI）と AI（`cutline_*` ツール）が同じ台本を安全に共有する。

```json
{ "meta": {...}, "revision": 12,
  "lines": [ { "id": "L0007", "at": 14.0, "text": "...", "locked": false,
               "origin": { "by": "human", "at": "2026-12-16T10:00:00Z", "revision": 11 } } ] }
```

- 旧台本（`revision` 無し・`id` 無し・`locked` 無し）は `revision: 0` として読める（`id` は `L0001`… を決定的に補う）。
- 全保存（UI の自動保存・保存ボタン、`/api/save`、`cutline_save_project`）は **`base_revision`** を送る。サーバ現行と
  不一致なら **409 `revision_conflict`**（`current_revision` / `base_revision` / `changed` の最小差分 / `hint`）。
  一致した保存は revision を +1 し、変更行の `origin` を `{by, at, revision}` で更新する。**変更が無い保存は revision を増やさない**。
  旧クライアント（`base_revision` 無し）は互換のためチェックしない。
- **行ロック**: `locked: true` の行はツール（`by` が `tool:`）の update/move/save を **409 `locked`** で拒否する
  （`locked_ids` を返す。bulk 系は現状無し＝あれば対象行をスキップする方針）。人が UI の「ロック」チェックで付替えでき、
  UI 上でもロック中の行は編集・ドラッグできない（解除後に編集）。
- **`by` は自己申告（監査用）で認証境界ではない**: クライアントが `by: "human"` を名乗れば行ロックを解除できる。
  MVP はローカル信頼境界（127.0.0.1 / tailnet の単一利用者）前提で許容する。ツール経由は `tool:*` を自己付与し、
  ロック保護はツール側の事前チェック（`update_line`/`move_line` が `locked` を拒否）とサーバ側の保存時チェックの二重防御。
- **保存の排他**: `/api/save` は同一台本について `threading.Lock` + `<script>.save.lock` の `fcntl.flock` で
  load → `apply_save` → 書き込み（一時ファイル + `os.replace` の原子的書き込み）→ 履歴追記 を直列化する。
  同じ `base_revision` の同時 2 保存は必ず一方が 200・他方が 409 `revision_conflict` になる。
- **履歴**: 台本の隣の `<stem>.history.jsonl` に 1 保存 1 行で追記（`revision`, `base_revision`, `by`, `at`, `changes`）。
  `GET /api/history?script_path=&limit=20` で新しい順に取得。UI はインスペクタの「履歴」タブで表示する。

### パリティ表（FR-H1: UI 操作 ↔ API ↔ エージェントツール）

| UI の操作 | HTTP API（同梱 server/app.py、`plugin_api.py` 経由も同じ） | エージェントツール | 備考 |
|---|---|---|---|
| 台本を開く（台本/作業ディレクトリ/元動画を選択） | `GET /api/project` | `cutline_open_project` | `revision`・各行の `id`/`locked`/`origin` を返す |
| 行一覧・検索 | `GET /api/project` の `script.lines` | `cutline_list_lines` | `index/id/at/dur/text/pos/locked/origin` + `revision`。stale なら読み直して返す。`/api/project` は行音声 wav の有無を `line_audio: [bool...]` で返す（同期再生・未生成注記用） |
| 文言・開始秒・サイズ・色 | 自動保存（1.0s デバウンス）＋保存ボタン → `POST /api/save`（`base_revision`, `by:"human"`） | `cutline_update_line` → `cutline_save_project` | 409 `revision_conflict` / `locked` を JSON で返す |
| 字幕位置 X / Y（数値・ドラッグ） | 同上 | `cutline_move_line` → `cutline_save_project` | `locked` 行は UI でもドラッグ不可 |
| ロック / 解除 | `POST /api/save`（行の `locked` 変更） | （不可。人だけ） | ツールはロック中の行を変更できない |
| Undo / Redo | （UI 内のみ・履歴は共有ストア） | — | 保存履歴は `/api/history` に残る |
| 変更履歴の閲覧 | `GET /api/history?script_path=&limit=` | （API のみ） | 誰が・どの revision で・何を変えたか |
| 外部変更の検知 | `GET /api/revision?script_path=` を 1.5 秒ごとに `ctx.setTimeout` 再帰でポーリング | 各更新ツールが `/api/revision` を確認し stale なら 409 相当 | UI: 未保存編集なし→自動再読込（選択・再生位置・動画は維持）／未保存あり→バナー（再読込 or マージ） |
| 音量・BGM・試聴 | `POST /api/save`（`meta.audio`） | （`cutline_save_project` は meta を保持） | 既存どおり |
| 再レンダー・進捗 | `POST /api/render` / `GET /api/job/{id}` | `cutline_render` / `cutline_job_status` | 既存どおり |

### 外部変更の UI 反映（`desktop/plugin.js`）

- `GET /api/revision?script_path=` を `ctx.setTimeout` の再帰で 1.5 秒ごとに確認（`setInterval` は使わない）。
  サーバ revision が手元より進んでいたら:
  - **未保存のローカル編集なし** → `GET /api/project` で自動再読込（`absorbRemote`）。再生位置・選択（行 id で引き直し）・
    `<video>` 要素はそのまま（DOM を作り直さない）。
  - **未保存のローカル編集あり** → 黙って上書きせず `.ce-extbar` バナー「外部で更新されました（サーバ rev N）」＋
    「再読込（自分の変更を破棄）」「マージして保存」ボタンを出す。
- 保存が **409 `revision_conflict`** になった場合も同じバナーを出し、編集内容は保持する（保存失敗で消さない）。
- **マージ**は 3-way 行マージ（`mergeExternalDoc(baseDoc, localDoc, remoteDoc)`）: ローカルで触った行はローカル、
  触っていない行はリモート、両方触った行はローカル（人）を優先して `conflicts` に id を残す。マージ後は自動保存。
- ヘッダーに `rev N` バッジ、インスペクタに「履歴」タブ（現在 revision と直近 30 件の履歴）を追加。

## デスクトップ UI の機能

構成は 1 ページ内で「上段: プレビュー＋インスペクタ / 下段: フル幅タイムライン」。

- ヘッダー: ラベル付きの **台本** プルダウン・**元動画** 専用フィールド・折りたたみ **作業先**、「編集対象を開く」、保存状態バッジ
  （未保存 → 保存中… → 保存済み → 保存失敗）、「再レンダーが必要」バッジ（台本が render.mp4 より新しい）、保存、mix-only、再レンダー
- プレビュー: 動画＋字幕オーバーレイ（ドラッグで pos 変更）、下に再生/停止・現在時刻・「この行の音声」・「再生に追従」
  - **仕切り（`.ce-vsplit` / `.ce-hsplit`）の操作**: 8px のドラッグバー。ドラッグは pointer capture・rAF 間引き（最初の移動は即時、以降は1フレーム1回、pointerup で最後の位置を確定）で、境界がポインタに追従する向き（右ペインは右へドラッグすると幅が減り、narrow の上下も同様に境界が動く方向）。ドラッグ中は `body.style.userSelect='none'`・`body.ce-split-dragging`・`.ce-vsplit/.ce-hsplit.is-drag`（cursor:grabbing）、Esc / pointercancel / capture lost で元の幅・高さへ戻して後始末（capture 解放・body 復元）。`←→`（wide）/`↑↓`（narrow）で 16px ずつ境界移動、ダブルクリックで既定値に戻す。幅（wide: 300〜480、さらに `workSize.w - 520` で clamp、narrow/ultra の高さはプレビュー min-height 130px とタイムライン min-height 180px を残す範囲で clamp）は `ctx.storage` の `splitLayout` に保存し、再マウント時に workSize 基準で clamp して復元する。高さ < 520px ではインスペクタと仕切りを畳む（`collapseInsp`）。`useElementSize` は ref 先の要素が差し替わっても ResizeObserver を張り直し、要素計測は `useLayoutEffect` で初期フラッシュを防ぐ。
  - **行一覧のタイムスタンプ**: 各行の `.ce-lat` は `<button type="button" title="この時刻へ移動" aria-label="行N の時刻へ移動">`。クリック/Enter/Space でその行を選択＋動画を `at` へシーク（再生状態は変えない）。行全体クリックは従来どおり選択のみ。
  - **タイムラインの再生ヘッド**: `.ce-playhead` は `pointer-events:auto`・`cursor:ew-resize`・左右 ±6px の透明ヒット領域（`::after`）を持ち、pointerdown で再生中なら一時停止してドラッグ開始（pointer capture）、pointermove で content 左端基準・`seekSeconds` 換算・0〜動画長 clamp のスクラブ、pointerup/cancel で終了（`.is-drag` で grabbing）。動かさずクリックだけでもその位置へシーク。playhead の pointerdown は `stopPropagation` し背景クリックシークやクリップドラッグへ干渉しない（既存の背景クリックシーク・クリップドラッグは維持）。Esc 中はキャンセル。
  - **ライブ・プレビュー・ミックス（`meta.audio` 即時反映）**: 初回 `play()` のユーザー操作内で `AudioContext` を生成/resume し、`<video>`（ゲーム音）・同期行音声・ライブ BGM の各 `HTMLAudioElement` を **1回だけ** `createMediaElementSource` → 専用 GainNode → destination へ接続する。ゲーム Gain = `game_volume`（0〜2）、ナレーション Gain = `10^(voice_db/20)`（-24〜12dB）、BGM Gain = `bgm.volume`（0〜2）。ダッキングは `ducking=true` かつ行音声が再生中（有効な行がある）ときゲーム Gain に係数 `0.25`（≈-12dB）を掛け、開始は `setTargetAtTime` の時定数 0.03s（attack）、行音声停止/一時停止/区間外シークで 0.35s（release）で戻す（レンダーの sidechaincompress の近似）。スライダー/トグル/BGM 選択の変更は React effect から GainNode/要素へ即時反映され、再生し直しは不要。`AudioContext` が無い環境や、絶対URLの `media_base` がページと別オリジンの場合は `HTMLAudioElement.volume` フォールバック（動画音量 = 実効ゲーム Gain を 0〜1 に clamp、行音声 = voice Gain clamp、BGM = bgm.volume clamp、ダッキングは音量乗算で近似）。Web Audio 使用時は `video.volume` を 1.0 のままにして二重減衰を避ける。
  - **BGM のライブ再生**: `bgm.path` ありかつ動画再生中は専用 `<audio data-ce-live-bgm="1">` を `bgm.loop` に従いループ再生し、`bgm.volume` を Gain/volume に反映（変更即時）。位置は動画シーク/再生開始時に `video.currentTime % bgmDuration`（ループ OFF なら尺内のみ）へ同期し、一時停止で pause、停止/終了で停止、`BGMなし` で鳴らさない。フェードイン/アウトはプレビューでは省略（再レンダーで反映）。既存の「▶ 試聴」（BGM 単独試聴）は残し、動画再生開始時に試聴を停止、試聴開始時はライブ BGM を止めて二重再生を防ぐ。
  - パネルの注記: 「値は『保存』で台本に記録され、『再レンダー』で完成動画に反映。再生中のプレビューにも即時反映（ダッキングは近似、BGMフェードは再レンダーで反映）」。
  - **同期再生の尺と開始タイミング**: 行の区間尺は `/api/project` の実測 `durations`（最新 wav 優先）→ 行の `dur` → 文字数フォールバックの順で決定する。再生中の行検出は `requestAnimationFrame` で `video.currentTime` を監視し、行の `at` を跨いだ瞬間に **offset=0** で行音声を開始する（`timeupdate` の約4Hz 遅延による行頭欠けを防止。rAF が無いテスト/jsdom 環境では従来の `timeupdate` 経路へフォールバック）。行の推定区間を過ぎても行音声は `ended` まで鳴らし、`ended` で `syncLineRef=-1`・ダッキング解除（ダッキング判定は `paused`/`ended` の実再生状態）。次の行の `at` 到達・一時停止・停止・シーク・シーク先が区間外のときだけ明示的に pause/切替する。レンダージョブ完了（status ok）時は `reloadNonce` を進めて `/project` を再取得し、未保存の本文を上書きせずに `doc.lines[].dur`・`durations`・`peaks` を更新する（リロード不要で新しい尺が同期再生に反映される）。
  - **再生は「元動画の音声＋台本の行音声（合成済みの行のみ）」を重ねる**: 動画再生中、行 `i` の区間 `at <= video.currentTime < at + dur`（`dur` は `/api/project` の `durations` / 行の `dur`、無ければ文字数フォールバック `max(0.8, 文字数 × 0.347)`）で `/api/line_audio?project_dir=…&index=i` を専用 `HTMLAudioElement` 1 つで再生する。行頭を跨いだら開始し、同じ行は二重再生しない。ゲーム音・行音声の音量は上記のライブミックス（`meta.audio`。Web Audio 使用時は `video.volume` を 1.0 のまま GainNode で制御、HTML フォールバック時は `video.volume` と行音声の `volume` を実効値へ設定）で決まる。
  - 一時停止で行音声も停止、再開で現在位置のオフセットから継続。シーク（タイムラインクリップ移動を含む）時は再生中の行音声を停止し、シーク先が行区間内なら `audio.currentTime = t - at` から再生、区間外なら無音。行切替で前の行を停止する。
  - 行音声は**レンダー後に `projects/<proj>/lines/NNN-*.wav` が存在する行のみ**鳴る。未生成の行は 404 でも例外・エラー表示にせず無音のまま続行する（`play()` の reject は握りつぶす）。台本に未生成の行がある場合はプレーヤー下に「音声未生成の行があります（再レンダーで生成） — N行」の小さな注記を出し、行一覧の `♪` 印（`.ce-laud.is-missing`）とクリップの title で音声あり/未生成を区別する（`/api/project` の `line_audio` 配列）。既存の「この行の音声」ボタン（個別再生）はそのまま。
  - レンダー前は行音声ファイルが無いため、再生しても元動画の音声だけ（行音声は無音）になる。
- インスペクタは **3 タブ（字幕 | 音声 | 行一覧）**。上部に選択行と開始〜終了を固定表示
  - 字幕: 本文 → 開始秒 / サイズ / 色 → X / Y / 長さ → 頭出し・中央下へ・音声・±0.1秒
  - 音声: ナレーション dB・ゲーム音・ダッキング → BGM 選択 / 音量 / フェード / ループ / 試聴
    （**再生中のプレビューにもライブ反映**。値は保存で台本に記録され、完成動画の最終ミックスは再レンダーで反映。BGM のフェードと厳密なダッキング包絡は再レンダー側のみ）

  - 行一覧: 検索＋選択（選択は再生位置を変えない。時間移動は「頭出し」）
- タイムライン: 左に固定トラック見出し（動画 / 字幕 / TTS）、目盛り、動画トラック、字幕クリップ
  （重なりは自動レーン分け。幅 <56px は番号のみ、≥56px で文言、≥150px で開始–終了時刻、波形はテーマ変数で描画）
- **再生ヘッドと選択を分離**: 再生ヘッド＝目盛り上のつまみ＋全トラックを貫く線＋現在時刻。選択クリップ＝輪郭＋行番号。
  目盛り・余白クリック＝シーク、クリップ/行クリック＝選択のみ、「頭出し」でシーク
- クリップ横ドラッグ（0.05 秒スナップ）: ドラッグ中は時刻と移動量の表示＋スナップ位置に縦ガイド、Esc で取消、確定後に自動保存
- ズーム: スライダー / Ctrl+ホイール（カーソル位置基準）、「全体表示」で戻す
- 境界: 上下・左右ともドラッグ／矢印キーでリサイズ、ダブルクリックで既定値。
  既定は作業領域の約 60% を上段へ（1440x900 → 516px 前後 / 1920x1080 → 624px 前後）、インスペクタ 360 / 400px。
  下限は上段 320px・下段 240px、高さが足りないときはインスペクタを畳む
- キー: Space 再生/停止、←→ シーク（Shift で 5 秒）、Esc ドラッグ取消、Ctrl/Cmd+Z / Shift+Ctrl/Cmd+Z 取り消し/やり直し、
  Ctrl/Cmd+S 保存。入力欄では編集キーを奪わない
- 保存: 保存ボタン＋自動保存（ドラッグ確定後・入力停止 1 秒後）。成功時はトーストなし、失敗時は理由と「再試行」

## エージェントツール（9 個・ツールセット `cutline`）

`cutline_open_project` / `cutline_list_lines` / `cutline_update_line` /
`cutline_move_line` / `cutline_add_lines` / `cutline_replace_block` /
`cutline_save_project` / `cutline_render` / `cutline_job_status`

### 行の追加・一括置換（Python スクリプト不要）

- `cutline_add_lines(lines=[{at, text, size?, color?, pos?}], save=True)`
  - 複数行を一度に追加。`id` は自動採番（payload と既存台本の全 id から未使用の最大値+1 を割当＝重複しない）、
    `origin` を記録、既存の `locked` 行には影響しない。`at` 昇順の位置へ挿入（既存行の相対順は維持）。
  - `save=True`（既定）は **1 リクエスト＝1 保存**: `/api/add_lines` が既存保存と同じ排他・
    履歴・バックアップ・409 楽観ロック（`error=revision_conflict`）で確定する。
  - 返り値: `added`（`id`/`at`/`text`）/`added_ids`/`added_count`/`revision`/`lines`（総行数）/`saved`。
  - `save=False` はメモリ上の編集のみ（`cutline_save_project` で保存）。
- `cutline_replace_block(start, end, lines=[...], save=True)`
  - `start <= at < end` の範囲の**未ロック行**を削除し、渡した `lines` に置き換える（1 リクエスト＝1 保存、
    `/api/replace_block`）。範囲内の `locked: true` の行は残し、`skipped_locked_ids`/`skipped_locked_count` で明示。
  - 返り値: `removed_ids`/`removed_count`/`added`/`added_count`/`skipped_locked_ids`/`skipped_locked_count`/
    `revision`/`lines`/`saved`。`lines=[]` なら範囲内の削除のみ。
- どちらも履歴の `by` は `tool:cutline_add_lines` / `tool:cutline_replace_block`。行の `origin.by` も同じ。

実装は同梱 `server/mcp_server.py` の `call_tool` をそのまま使う（MCP と同じ振る舞い。`mcp_servers` には登録しない）。
