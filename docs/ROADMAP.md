# ロードマップ（未着手・保留）

## 動画編集（Cutline / エディタ）
- **BGM の複数トラックをタイムライン上に配置**（2026-12-16 要望）
  - 複数の BGM 候補／区間ごとの BGM をタイムライン上に置けるようにする（レーン追加・クリップの横ドラッグ・クロスフェード等）
  - 現状: 音声ミックスパネルで BGM 1曲・音量・ループ・フェードイン/アウトのみ指定可能（`meta.audio.bgm`）
  - 初期の対象動画では BGM は使わないため後回し

## Hermes Desktop 連携
- hermes-agent 本体パッチ「+ → Open in this panel にプラグイン提供ペインを出す」の upstream 対応
  - ローカルブランチ `feat/desktop-panel-menu-plugin-panes`（`477874ff84`）のみ・未 push
  - ストア版 Hermes Agent には未搭載のため、ストア版では右パネルメニューに Cutline が出ない（タブ / ⌘K / ステータスバーは可）

## 配布・OSS 化する場合の宿題（未着手）
- `CUTLINE_*` 環境変数の既定値（media base の IP・リポジトリパス）の設定化
- エディタサーバー（FastAPI :8770）の同梱／別ホスト接続設定・認証（現在は認証なし 0.0.0.0 バインド）
- LICENSE の選定、.gitignore 済みの秘密ファイル・個人素材（台本 JSON、BGM/音楽ファイル等）の棚卸し、git 履歴のチェック
- Git リポジトリ公開と `hermes plugins install` で入る形の整備
