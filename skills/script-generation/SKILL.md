---
name: script-generation
description: "Use when writing Cutline script lines from a video."
version: "1.0.0"
author: Hermes Agent
license: MIT
metadata:
  hermes:
    tags: [cutline, video, script, tts]
    category: operations
---

# Cutline 台本生成（動画の流れ → セリフ草案 → 配置）

## When to use

「台本を作って」「セリフを考えて配置して」と頼まれたとき。Cutline プロジェクトの台本 JSON に、動画の流れに沿った `lines[{at,text}]` を書き込む。文体・裏取りルールは依頼元プロファイルの運用スキル（あれば）に従う。

## 前提（実測で分かっていること）

- 台本は `at`（連続時間）+ `text`。1 行 30–40 字。読み上げ速度の目安は **約 0.347 秒/字**（文字数×0.347s が 1 行の尺）。次の行と被らないよう間隔を取る
- 全体の目安: 1 分あたり 100–130 字（沈黙ギャップ多め）。冒頭の説明パートだけは濃く（1 分 200 字超も可）
- `cutline_*` ツールは 7 本（open／list／update／move／save／render／job_status）のみ。**「行追加」「フレーム取得」「台本生成」専用ツールは無い** → 行の新規追加は台本 JSON を編集して `POST /api/save` に `base_revision` 付きで送るか、直接ファイルを書く（ただし必ず最新 revision を読んでから）
- 台本は `revision` つき。保存は `base_revision` を送る。409 が返ったら `cutline_list_lines` で読み直してから再適用。`locked: true` の行には触らない
- エディタサーバーは Cutline プラグインのバックエンドが自動起動する。`cutline_*` ツールか HTTP（`CUTLINE_EDITOR_BASE`、既定 `http://127.0.0.1:8770`）で操作する

## 手順

### 1. プロジェクトを開いて現状確認

`cutline_open_project(script_path, project_dir, source_video)` → `cutline_list_lines` で revision・既存行・locked を確認。ユーザーが UI で編集している可能性があるので、**必ず最新を読んでから**書く。

### 2. 動画を下調べ（粗く → 細かく）

```bash
# 全体の長さ
ffprobe -v error -show_entries format=duration -of csv=p=0 "$VIDEO"
# 一定間隔で 1 コマずつ（同梱の scripts/sample_video.sh <video> <outdir> [step_seconds]）
# 個別シークで 1 枚
ffmpeg -v error -ss <T> -i "$VIDEO" -frames:v 1 -vf "scale=320:-1" -q:v 4 -y "$OUT/f_<T>.jpg"
```

- **長い区間の一括デコードでサムネを作らない**（`-vf fps=1/30,...,tile` は遅い／タイムアウトしやすい）。`-ss <T> -frames:v 1` の個別シークは速い → 時刻を指定して 1 枚ずつ抜き、重要な数枚に絞って vision に渡す
- ファイル名が分かっているならパスを直接渡す（巨大ディレクトリの一覧は詰まることがある）
- 第一遍で「ゲーム開始はどこか」「大きな区切り（集団戦・目標・デス/リコール等）」を目次にする
- **vision への質問は日本語で明記**「日本語で答えて」— 言語未指定だと別言語で返ることがある
- 同じ画像を何度も読み直さない。数枚なら 1 枚に縦積みして 1 回で読む
- 数字（時計・KDA・CS・スコア）は**サンプルした瞬間の値だけ**を断定する。サンプル間は数字を書かない

### 3. 構成（目次）を先に提示

台本を書き始める前に、10–20 行の目次（時刻 → 内容）をユーザーに出す。初回は構成の合意を取る。

### 4. 冒頭ブロックから試作（1ブロック = 2–5 分）

- まず **冒頭 0:00–3:00** を作る（ここが一番濃い）
- 1 行 30–40 字、`at` は実際の画面に合わせる
- 数字を言う行は、その `at` のフレームを切り出して HUD 等を読んでから書く
- 試合の意図・反省（なぜその判断をしたか）は映像から分からない。**ユーザーに一言もらうか、一般的なプレイ論に留める**。どちらかにしたと明記する
- ゲーム音声・アナウンスをナレーターの台詞として書かない

### 5. 台本 JSON へ配置 → 保存 → 検証

- 既存行への反映は `cutline_update_line` → `cutline_save_project`（base_revision はサーバ側で処理）
- 行の新規一括は: 最新 `GET /api/project` で meta と revision を取り、lines を時刻順に並べて `POST /api/save`（`script_path`, `project_dir`, `source_video`, `meta`, `lines`, `base_revision`, `by: "model:script-gen"`）。409 なら読み直してやり直す
- 行には `at`/`text` のほか、既存行があれば `id`/`locked`/`pos`/`size`/`color` を壊さずに保つ
- 保存後に `cutline_list_lines` で読み戻し、件数・先頭数行・revision を確認。代表 1–2 箇所は描画後のフレームで字幕と HUD の整合を目視確認

### 6. 区間ごとに量産（ユーザー確認を挟む）

1 ブロック（例: 5 分 = 600 字前後 = 15–25 行）を作っては保存→報告→OK なら次のブロック。長時間の動画を一気に生成しない（確認なしに全面置換しない）。

## ユーザーに最初に聞くと良いこと

- この試合の意図・反省（一言でもあると数字以外の説得力が増す）
- 動画の型: 解説寄り（仕組み・立ち回り）か、実況寄りか
- 挨拶・締めの定型があるか（無ければ定型で仮置き）
- どのブロックから見るか（まず冒頭 3 分を推奨）

## Pitfalls

- `at` を適当に置いた数字は画面とズレる。必ずその秒のフレームを読む
- 別台本の行を流用しない（時刻が合わない）
- 字幕が 40 字を超えると 1 画面に収まらない。長文は 2 行に分ける
- 409/locked を無視した上書きはしない（人の編集を壊す）。必ず読み直す
- ユーザーが UI で編集中の台本を勝手に全面置換しない（区間ごとに確認）

## 配布メモ

- このスキルは Cutline プラグインに同梱（`skills/script-generation/SKILL.md`）。プラグイン有効時のみ `cutline:script-generation` として見える（読み取り専用、プロファイルの skills/ にはコピーされない）
- `server/mcp_server.py` はプラグインの `cutline_*` 7 ツールと実体を共有しているので、Hermes の `mcp_servers` には登録しない（二重表示になる）
