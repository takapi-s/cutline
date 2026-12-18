# Cutline アーキテクチャ決定記録（ADR）

Cutline は「YouTube ハイライトの字幕・音声・レンダーを、Hermes Desktop とエージェントツールの両方から編集する」ための
ローカル優先プラグイン。この文書は各決定を **制約 → 候補 → 採用 → 捨てた理由 → 再検討トリガー** で記録し、
面接・レビューで「なぜそうしたか」を根拠付きで説明できることを目的とする。現状は M1〜M9 完了時点（2026-12-18）の実装に一致する。

## 全体像

- 配布形態: Hermes の unified plugin package（ルートが `plugin.yaml` + `dashboard/` + `desktop/` + `server/` + `skills/`）。
- フロント: `desktop/src/plugin.ts` → esbuild → 単一 ESM `desktop/plugin.js`（コミット対象）。
- バックエンド: `server/app.py`（FastAPI + Pydantic）を同梱し、`dashboard/plugin_api.py` が未起動時に自動起動・JSON/バイナリ中継。
- 保存: `<CUTLINE_DATA_DIR>/scripts/*.json` を正本とする JSON + revision + 履歴 + ファイルロック。
- 重処理: ffmpeg / ffprobe と TTS HTTP サーバーをサブプロセス・HTTP で呼ぶ。
- 検証: pytest（Python 3.12 / 3.13）、node probes（実 Chromium 153 checks）、クリーンインストール E2E、生成物 freshness、公開衛生ガード。

---

## ADR-001 フロントエンド: TypeScript + esbuild（単一バンドルを同梱）

### 制約
- Hermes Desktop はプラグインをビルド無しで読み込む。読み込む実体は単一の `desktop/plugin.js`（ESM）で、
  実行時に import できる外部モジュールは `@hermes/plugin-sdk` / `react` / `react/jsx-runtime` の 3 つだけ。
- 配布物はそのまま Hermes プラグインパッケージに同梱され、利用者環境に Node/npm/ビルドツールチェーンを要求しない。
- 既存 UI は `jsx()` / `jsxs()` の手書き呼び出しで、`__internals` をテストから直接 import して純粋関数を検証している。
- 移行中は挙動を完全に同一に保つ必要があった（機能追加・UI 変更・大規模分割リファクタは別タスク）。

### 候補
1. JavaScript のまま巨大な `desktop/plugin.js` を手編集
2. TypeScript + esbuild で単一バンドルを生成し、生成物をコミット（**採用**）
3. Vite（Rollup）でビルドし、分割チャンク・ハッシュ付きアセットを配信
4. TSX + React の通常ビルド構成へ全面書き換え、複数モジュールへ分割

### 採用
- `desktop/src/plugin.ts` を実装正本、`desktop/plugin.js` を生成物（先頭に `// GENERATED from desktop/src/plugin.ts — do not edit`）としてコミット。
- esbuild 0.28.2 / TypeScript 6.0.3。`bundle=true, format=esm, platform=browser, target=chrome120`、
  external は上記 3 モジュール、`jsx: automatic` + `jsxImportSource: react`、`minify: false`、`treeShaking: true`。
- `__internals` / `createAutosave` / `createDocStore` / `default` のエクスポートを保持し、node probe と UI probe が生成物をそのまま検証する。
- `tests/test_build_freshness.py` が設定契約・import 契約・再ビルド一致を検査し、CI でも `git diff --exit-code -- desktop/plugin.js` を実行する。

### 捨てた理由
- JS 直編集: 8,000 行超の単一ファイルで型契約と API 境界が追えず、リグレッションの検知が弱い。
- Vite: 複数チャンク・動的 import・ハッシュ付きアセット配信が前提になり、「ホストが単一 ESM を直接読む」制約と噛み合わない。
  開発サーバーや CSS 抽出の仕組みも配布形態に対して過剰で、ビルド時間・依存も増える。
- TSX / 分割: 挙動不変を条件にすると書き換え面積が大きすぎ、M4 の目的（型導入と生成物の安定）を超える。
  React の型は `@types/react` を増やさず ambient 宣言（`desktop/src/plugin-globals.d.ts`、明示 any は境界の 2 箇所のみ）で足りる。
  TSX 化は `jsx()` の既存構造を壊さない範囲で将来行う。

### 再検討トリガー
- ホストがプラグインのビルド済みアセット配信・複数ファイル ESM・import map を正式サポートしたとき。
- `plugin.ts` の分割・TSX 化で保守性が実利益を生む規模／チームになったとき（テストの生成物契約を移行したうえで）。
- esbuild のサポート終了、または tree-shaking で `__internals` が消える等の互換問題が起きたとき。

---

## ADR-002 バックエンド: Python + FastAPI + Pydantic（同梱サーバー）

### 制約
- Hermes の gateway / plugin host は Python で動いており、プラグイン API（`dashboard/plugin_api.py`）も同じプロセス空間の Python。
- 重処理（ffmpeg エンコード、TTS HTTP、サムネイル抽出）は外部プロセス／HTTP に逃がせば Python 側は I/O と調整が中心。
- 単一ユーザー・ローカル実行が主で、フロントとエージェントツールの両方に同じ操作を提供する必要がある。
- API の型契約を OpenAPI として機械可読にし、TS 型生成（M9）へつなげたい。

### 候補
1. Python + FastAPI + Pydantic（**採用**）
2. Hermes 側も Node/TypeScript に統一し、fastify/Express などでエディタ API を書く
3. Go または Rust の単体バイナリサーバー
4. Celery / Redis / RabbitMQ などのジョブキューを導入してレンダー・TTS をワーカー化

### 採用
- `server/app.py` に FastAPI アプリを同梱。Pydantic モデル（`SavePayload` / `EditLinesPayload` / `ReplaceBlockPayload` /
  `NewScriptPayload` / `RenderPayload` / `SynthPayload`）をリクエスト契約にし、`api/openapi.json` を export、
  `desktop/src/api-types.ts` を openapi-typescript で生成して `plugin.ts` のリクエスト型に使う。
- レンダーは `server/make_longform.py` をサブプロセス実行、TTS は HTTP アダプタ、サムネイルは ffmpeg サブプロセス。
- サーバーは単体起動可能（`python server/app.py`、既定 `127.0.0.1:8770`）。`plugin_api.py` が health を見て未起動なら自動起動する。
- 同期エンドポイントは FastAPI の threadpool で並列実行されるため、台本保存は `threading.Lock` + `fcntl.flock` で直列化する。

### 捨てた理由
- Node 統一: Hermes gateway が Python のため、別ランタイムの管理・venv/依存二重化・自動起動の複雑化を招く。
  既存の plugin host から同梱サーバーを起動する経路が最短で、Python で足りる処理しかない。
- Go/Rust: 高速化の必要があるほどの CPU 処理は ffmpeg 側にあり、クロスプラットフォーム配布・ビルド・
  Hermes プラグインからの起動の複雑さが利点を上回る。
- ジョブキュー: 単一マシン・単一ユーザーでは、レンダーは subprocess + ログ tail、行音声はプロジェクトごとの単一ワーカースレッドで十分。
  Redis 等の常駐依存を増やすとセットアップと運用の負担が大きい。ジョブ状態はプロセス内メモリ（`JOBS`）で、再起動時に失われるのを許容（成果物とログはディスクに残る）。

### 再検討トリガー
- 複数ユーザー・複数同時レンダーで待ち時間や競合が問題になったとき（分散キュー / ワーカー分離）。
- Hermes gateway が Node へ移行、またはプラグイン同梱サーバーを別プロセスで常駐させられなくなったとき。
- Pydantic/FastAPI のメジャーアップグレードで Python 3.12/3.13 のサポートが切れたとき。
- OpenAPI のレスポンスが dict 戻り値のため汎用 object になっている点を実レスポンスモデル化したくなったとき（クライアント型の精度向上）。

---

## ADR-003 保存: JSON 正本 + revision + 履歴 + ファイルロック + schema 版付け

### 制約
- 台本は人間が読み・Git で差分管理しやすいテキストであることが望ましい（1 プロジェクト = 1 台本 JSON）。
- Hermes Desktop（人）とエージェントツール（AI）が同じ台本を同時に編集する。lost update を防ぐ必要がある。
- 既存の台本 JSON（`meta.voice` / `meta.instruct` のみ等）との後方互換が必要。
- 実ユーザーの `scripts/*.json` を移行で壊さない。

### 候補
1. JSON ファイルを正本にし、revision・行 ID・ロック・履歴・バックアップを付随させる（**採用**）
2. SQLite（WAL）に台本・行・履歴を正規化して保存
3. ドキュメント DB / クラウド DB

### 採用
- 正規形は top-level `schema: 1`, `meta`, `revision`, `lines`。`normalize_script` が旧台本を正規化する。
- 保存は `base_revision` による楽観ロック（不一致は 409 `revision_conflict`）。`locked` 行はツールから拒否（409 `locked`）。
- 同一台本の保存は `threading.Lock` + `<script>.save.lock` の `fcntl.flock` で直列化し、一時ファイル + `os.replace` で原子的に書く。
  保存前に `<stem>.bak-YYYYMMDD-HHMMSS.json` を作り、`<stem>.history.jsonl` に 1 保存 1 行を追記する。
- 変更が無い保存は revision を増やさず、メタだけの変更は `meta` だけ更新する。schema の無い旧台本は保存時に `schema: 1` へ更新する。
- `schema > 1` や非整数など未知の schema は読み込み・保存の全 API 経路で HTTP 422（`error: "unsupported_schema"`、schema 値をメッセージに含む）。

### 捨てた理由
- SQLite: 単一ユーザーの読み書きには十分だが、台本をそのまま Git 管理・エディタで閲覧・コピーする現在のワークフローと衝突する。
  スキーマ移行と履歴二重管理の複雑さが現時点の同時編集規模（1 台本に人 1 + エージェント数体）に見合わない。
- クラウド DB: ローカル完結・秘密を外部に出さない前提に反する。

### 再検討トリガー
- 台本サイズ/履歴検索/多数行（数千行）での読み書き性能や破損復旧が問題になったとき。
- 複数ユーザー・複数デバイスで同時編集し、ファイルロックで調停できなくなったとき（SQLite WAL + トランザクションへ移行）。
- schema 2 以降の破壊的変更が必要になり、移行ツールを実装するとき。

---

## ADR-004 レンダー: ffmpeg filtergraph（`make_longform.py`）

### 制約
- 字幕焼き込み・BGM・ダッキング・部分書き出し（`length`）を再現可能に、ローカルで完結して実行する。
- 入力はユーザーの mp4、出力は H.264/AAC の mp4 が中心。GPU は必須にしない。
- 実行時間は「数十秒〜数分」で、進捗とログを UI がポーリングできる必要がある。

### 候補
1. ffmpeg + filtergraph を直接組み立てる Python スクリプト（**採用**）
2. Remotion（React で動画を組み立てる）
3. MoviePy（Python の動画編集ライブラリ）

### 採用
- `server/make_longform.py` が ffmpeg の `-filter_complex` で、映像・字幕 ASS・ナレーション・BGM・ダッキングを合成する。
- レンダーは `POST /api/render` でバックグラウンド起動し、`render-<job_id>.log` を `GET /api/job/{job_id}` が tail する。
- 行音声キャッシュ `lines/NNN-<hash>.wav` の hash はテキスト + providerId + TTS 設定 revision + モデル + 声 + 速度 + 形式から作る。
- 音声・字幕の変更で再レンダーが必要な旨を UI に表示し、`voice.meta.json` で `voice.wav` の再利用可否を判定する。

### 捨てた理由
- Remotion: Node + Chromium の実行環境とバンドルが必須になり、プラグインに重いツールチェーンを追加することになる。
  字幕中心の合成に対して過剰で、レンダー結果の再現性確認も難しい。
- MoviePy: Python オブジェクトでフレームを扱うためメモリ・速度面で不利で、ffmpeg filtergraph を直接書くより
  処理がブラックボックス化する。結局 ffmpeg 依存は残る。

### 再検討トリガー
- テンプレート的なモーショングラフィックス・アニメーション・多層トランジションが主要件になったとき（Remotion を検討）。
- 分散レンダー／クラウドレンダーや、ffmpeg 非依存の配布要件が出たとき。
- filtergraph の可読性が限界になり、中間表現または別レンダラーが必要になったとき。

---

## ADR-005 プレビュー/音声: Web Audio + rAF 同期・行音声キャッシュ・TTS HTTP アダプタ

### 制約
- ブラウザ内で元動画の音と、行ごとに合成されたナレーション・BGM を即時に重ねて確認したい。
- TTS は GPU を要するモデルや複数種類があり、Cutline にモデルを同梱できない。秘密・鍵もサーバー環境に置く。
- 行のテキストや声設定を変えたら、古い音声を誤って使わない（stale 音声の防止）。

### 候補
1. Web Audio API（`AudioContext` + GainNode）+ `requestAnimationFrame` 同期 + 行音声 WAV キャッシュ（**採用**）
2. ブラウザでサーバー側レンダーのたびに mp4 を作り直してプレビュー
3. TTS モデルを Python プロセス内に直接ロード
4. クラウド TTS のみを利用

### 採用
- 初回 `play()` のユーザー操作内で `AudioContext` を生成し、`<video>`・行音声 `<audio>`・ライブ BGM を
  1 回だけ `createMediaElementSource` → GainNode へ接続。ダッキングは `setTargetAtTime` で近似し、
  クロスオリジン等では `HTMLAudioElement.volume` にフォールバックする。
- `requestAnimationFrame` で `video.currentTime` を監視し、行の `at` を跨いだ時に offset=0 で行音声を開始する
  （`timeupdate` の約 4Hz 遅延による行頭欠けを防ぐ。rAF の無い環境では `timeupdate` にフォールバック）。
- 行音声は `lines/NNN-<hash>.wav`。hash は現在のテキスト + TTS 設定から導出し、一致しない WAV は参照しない。
  生成はプロジェクトごとに 1 本のワーカースレッドが直列実行し、原子書き込みと旧 WAV 整理を行う。
- TTS は `tts.json` のプロバイダ登録簿 + 台本の `meta.tts` の二層。HTTP アダプタは
  `irodori-openai`（OpenAI 互換）/ `irodori-cpu`（内蔵 Irodori CPU）/ `qwen3tts` / `openai`（VOICEVOX は表示のみ）。
- 内蔵 `irodori-cpu` は `server/tts_cpu.py` が `nyosegawa/irodori-cpu` v0.2.0 バイナリ（Apache-2.0）と
  モデル `irodori-tts-v5-mf`（MIT）の配置・初回取得・声ファイル生成・loopback 動的ポートの serve・health 待ち・
  アイドル停止・`serve.log` を管理する。モデルは約 1.7GB を初回のみ取得し、ミニ PC（Ryzen 5 7640HS）で 14.34 倍速
  （18 行・合計 114.4 秒を 8.0 秒）。既存の `ensure_ready` / `start` 非同期フロー / `lifecycle_tick` に統合し、
  `base_url` と起動・停止コマンドはユーザー入力ではなく内部管理にする。
  `start_command` / `stop_command` は許可された argv の範囲でオンデマンド起動・アイドル自動停止を行う。
- 秘密は環境変数名（`api_key_env`）だけを保存し、`api_key_env_set` で設定有無のみ返す。
  起動/停止コマンドの内容はログ・エラー応答に出さない。URL は http/https のみ・userinfo/制御文字禁止・
  クラウドメタデータ IP 拒否・リダイレクト非追従。`ref_wav` は `CUTLINE_TTS_REF_ROOTS` 配下に限定できる。

### 捨てた理由
- プレビューをレンダー mp4 で代替: 1 回の確認に数十秒かかり、タイムライン編集の反復速度が致命的に落ちる。
- モデル同梱: GPU/モデルサイズ・ライセンス・OS 依存がプラグイン配布に載らない。TTS サーバーは別プロセスとして利用者が選べる方がよい。
  内蔵 CPU もバイナリ・モデルを同梱せず初回取得にすることで配布サイズとライセンス条件を分離した。
- クラウド TTS のみ: オフライン/ローカル完結の要件と秘密管理の前提に反する。プロバイダとして選べる形には残す。

### 再検討トリガー
- 複数トラックのサンプル精度同期や大規模な波形表示が必要になったとき（AudioWorklet / WebCodecs / 専用波形ライブラリを検討）。
- 行数・プロジェクト数が増えて 1.5 秒ポーリングや単一ワーカーがボトルネックになったとき。
- TTS のストリーミングやマルチテナント認証が必要になったとき。

---

## ADR-006 テスト/CI: pytest + 実ブラウザ probe + clean_install E2E + freshness

### 制約
- Hermes Desktop プラグインの実体は、生成済み `plugin.js` をホストが必要な import だけで読み込む点にあり、
  モックだけでは import 解決・CSS 計算値・a11y・レイアウト崩れを検証できない。
- 実データ・個人パス・稼働中の 8770・GPU・外部ネットワークに依存せず、クリーンな CI で再現できる必要がある。
- 生成物（`plugin.js`, `api/openapi.json`, `api-types.ts`）とソースの乖離を防ぐ必要がある。

### 候補
1. pytest + node probes（実 Chromium）+ clean_install E2E + freshness テスト + GitHub Actions（**採用**）
2. pytest のユニットテストのみ
3. Playwright Test ランナーへの全面移行

### 採用
- Python: `uv sync --dev` → `uv run pytest tests -q`（CI matrix は Python 3.12 / 3.13、ffmpeg を apt 導入）。
- フロント: `npm ci` → `npm run typecheck` → `npm run build` → `git diff --exit-code -- desktop/plugin.js`。
  OpenAPI は `scripts/export_openapi.py` → `npm run gen:api` → `git diff --exit-code -- api/openapi.json desktop/src/api-types.ts`。
  node probe（`plugin_probe.mjs` / `plugin_render_probe.mjs`）と実 Chromium の `ui_browser_probe.mjs`（153 checks）。
- テストヘルパーは fastapi が入った Python を自動探索する。node/npm/`node_modules` が無い環境では、
  freshness テストは理由を明示して skip する。
- `tests/e2e/clean_install.sh` は一時 HOME / `CUTLINE_DATA_DIR`、動的ポート、ローカルモック TTS、ffmpeg のダミー動画だけで、
  自動起動→ health → save → add_lines → render → ffprobe → 200 系（403 なし）→ 停止・片付けまで実行する。
- 公開リポジトリには `tests/test_public_hygiene.py` と同期スクリプトの禁止パターン検査を置き、個人情報の混入を防ぐ。

### 捨てた理由
- ユニットのみ: `desktop/plugin.js` の ESM import 制約、`jsx()` 出力、Dialog/CSS の実計算値、TTS ビューの狭幅レイアウトなどは
  実ブラウザでないと検出できないリグレッションが多い。
- Playwright Test 全面移行: 既存の node probe 群が既に Chromium で検証しており、移行コストに対して追加の検出力が小さい。
  pytest から probe を呼ぶ構成の方が Python 側の検証と同じレポートに統合できる。

### 再検討トリガー
- CI の実ブラウザ job が不安定または時間超過になったとき（flaky の隔離・シャーディング・コンポーネントテスト化）。
- OpenAPI にレスポンスモデルを追加して契約テストを強化するとき。
- Python 3.14 を CI の正式対象にするとき（現状はローカル動作確認扱い、CI 対象は 3.12 / 3.13）。

---

## ADR-007 セキュリティ既定値と運用（起動一本化）

### 制約
- ローカル単一ユーザー前提だが、エディタは HTTP サーバーとして起動し、任意パスの読み書き・ffmpeg 実行・TTS 秘密を扱う。
- Hermes gateway はプロファイル環境や systemd で動くことがあり、自動起動と既存プロセスの競合（ポート 8770）を避ける必要がある。
- 秘密（API キー・起動コマンド）をログ・エラー・台本・応答に漏らさない。

### 候補
1. loopback 既定 + パス allowlist + 秘密は環境変数名のみ + 起動一本化（**採用**）
2. 最初からトークン認証・TLS・RBAC を組み込む
3. 外部公開を前提にリバースプロキシへ委譲し、エディタは認証なしで待ち受ける

### 採用
- `server/app.py` の待ち受け既定は `EDITOR_HOST=127.0.0.1` / `EDITOR_PORT=8770`。LAN/Tailscale へ公開する場合のみ
  `EDITOR_HOST=0.0.0.0` 等を明示する（個人の systemd unit の設定はそのまま尊重し、稼働中サービスは再起動しない）。
- パスは `CUTLINE_MEDIA_ROOTS` / `CUTLINE_PROJECT_ROOTS` / `CUTLINE_AUDIO_ROOTS`（既定は `CUTLINE_DATA_DIR` 配下）で allowlist し、
  範囲外は 403。パス結合前に正規化・解決し、未知パスを拒否する。
- 自動起動の環境変数は `_editor_env()` が `CUTLINE_DATA_DIR` から自己完結で導出（`CUTLINE_PROJECTS_DIR` / roots /
  `CUTLINE_MEDIA_BASE=http://127.0.0.1:<port>` / `EDITOR_HOST=127.0.0.1` / `EDITOR_PORT`）。既存の明示 env は上書きしない。
- 多重起動防止は health 確認 → `<DATA_DIR>/editor.autostart.lock` の `flock` → `<DATA_DIR>/editor.pid` の生死確認 →
  ポート listen 確認の順。healthy な既存プロセスがあれば spawn しない。ポートが別プロセスに掴まれていれば spawn せず healthy を待つ。
- TTS API キーは `api_key_env`（変数名）と `api_key_env_set`（有無）のみ保存・応答し、キー本体は保存も応答もしない。
  URL 検証（http/https・userinfo/制御文字/メタデータ IP 拒否・リダイレクト非追従）、`ref_wav` の `CUTLINE_TTS_REF_ROOTS` 制限、
  `start_command` / `stop_command` は許可 argv のみでログ・エラー応答に出さない。
- 未知の schema は 422、不正な TTS 入力は 400/422 で拒否し、エラーメッセージに秘密を含めない。

### 捨てた理由
- 初期から認証/RBAC/TLS: 単一ユーザー・loopback 前提では UX（ブラウザの `<video>`/`<audio>` 直参照）と運用の複雑さが増す。
  ローカル信頼境界の外へ出す要件が現時点でない。
- エディタを認証なしでグローバル公開: 任意パス読み取りとプロセス起動権限を持つため危険。公開が必要なら明示的な opt-in と
  リバースプロキシ側の認証を必須にすべきであり、既定値で公開しない。

### 再検討トリガー
- 複数ユーザー / リモート共有 / インターネット公開が必要になったとき（トークン認証・TLS・CSRF/Origin 検証・監査ログ）。
- マルチテナントで台本の分離が必要になったとき（allowlist をユーザー単位に）。
- 起動競合や systemd 併用で新たな問題が出たとき（起動方式の一本化・管理 API の追加）。

---

## 既知の制約・残課題

- **フロントの単一ファイル**: `desktop/src/plugin.ts` は約 8,400 行（8,448 行）。機能追加ごとに見通しが悪化するため、
  コンポーネント/フック/純粋関数の分割や TSX 化は今後の課題（生成物契約と probe を維持したまま段階移行する）。
- **スレッド併用**: FastAPI の同期エンドポイント（threadpool）、行音声の `synth_worker` スレッド、TTS lifecycle モニタ、
  保存の `threading.Lock` + `fcntl.flock` が併存する。単一プロセス内の調停はテスト済みだが、複数ワーカー/複数ホストへ水平展開する設計ではない。
- **ジョブ状態はメモリ**: レンダーの `JOBS` はプロセス内 dict。再起動するとジョブ一覧は失われ、ログと成果物はディスクに残る。
- **Python 3.14**: ローカル動作確認は行っているが、CI の正式対象は 3.12 / 3.13（`pyproject.toml` の `requires-python = ">=3.12"`）。
  3.14 での一部依存（pydantic_core 等）は環境の site-packages 混在に注意が必要。
- **OpenAPI のレスポンス型**: FastAPI エンドポイントが dict を返すため、OpenAPI 上のレスポンスは汎用 object になる。
  リクエスト契約は生成型を利用しているが、レスポンスの厳密型はレスポンスモデル導入時の課題。
- **単一利用者向けの認証**: `by` は自己申告の監査用で認証境界ではない（127.0.0.1 / tailnet の単一利用者前提）。
- **外部依存**: `ffmpeg` / `ffprobe` が必要。TTS は別プロセスの HTTP サーバー、または内蔵 `irodori-cpu`（初回のみバイナリと約 1.7GB モデルのネットワーク取得が必要。オフライン時は事前配置/キャッシュが必要）が必要で、実際の GPU 環境での挙動は環境依存。
- **内蔵 CPU TTS の制約**: `irodori-cpu` は登録済み声（`voices/*.wav` から生成）の id 指定のみ対応し、`voice_caption` / `ref_wav` は使えない。初回取得に約 1.7GB の空き容量とネットワークを要し、`SHA256SUMS` 照合に失敗した場合は利用しない。
- **公開同期**: private → public は `scripts/sync_cutline_public.py` による同期＋手動コミット。同期対象外の public 専用 docs は手動管理。
