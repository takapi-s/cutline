# Contributing to Cutline

Issue・Pull Request を歓迎します。まずは [`README.md`](README.md) と [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) を確認してください。

## 開発の流れ

1. リポジトリを clone し、依存を導入する。

   ```bash
   uv sync --dev
   npm ci
   ```

2. 変更に対応するテストを追加・更新する（挙動を変える修正は再現テストを先に用意する）。
3. 生成物を更新して freshness を保つ。

   ```bash
   npm run typecheck
   npm run build                 # desktop/plugin.js
   uv run python scripts/export_openapi.py   # api/openapi.json（サーバー API を変えた場合）
   npm run gen:api               # desktop/src/api-types.ts
   ```

4. 検証コマンドを実行する（詳細は [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)）。

   ```bash
   uv run pytest tests -q
   node tests/helpers/plugin_probe.mjs
   node tests/helpers/plugin_render_probe.mjs
   node tests/helpers/ui_browser_probe.mjs   # Chromium が必要
   bash tests/e2e/clean_install.sh            # クリーンインストール E2E
   ```

5. コミットは日本語または英語で、変更理由と検証結果を簡潔に書く。秘密情報・個人パス・実データ（`scripts/*.json`、`projects/` 等）はコミットしない。

## セキュリティ・衛生

- API キー等の秘密はコード・台本・ログ・応答に書かない。TTS の秘密は環境変数名（`api_key_env`）だけを保存する。
- エディタの待ち受け既定は `127.0.0.1`。公開範囲を広げる変更は明示的な opt-in とドキュメント更新を伴うこと。
- public リポジトリの変更は `tests/test_public_hygiene.py` と同期スクリプトの禁止パターン検査を通すこと。
- 生成物（`desktop/plugin.js`, `api/openapi.json`, `desktop/src/api-types.ts`）は手編集せず、生成コマンドで更新してコミットする。

## ライセンス

コントリビューションは [MIT License](LICENSE) の下で公開されることに同意したものとみなします。
