# 技術選定

Python のローカル API と JavaScript のタイムラインで台本を編集し、FFmpeg で音声と映像を合成します。共同編集は台本の版と行単位のロックで管理します。

**記録の読み方**　実装の説明はリンク先のコードに基づきます。別途根拠を示した箇所以外、採用理由と当時の比較の有無は不明です。代替案・制約・見直し条件は現行実装を基にした事後評価です。

## 処理の流れと事後比較

### Python・FastAPI と JavaScript の境界

[Hermes の起動処理](../dashboard/plugin_api.py)から[ローカルサーバー](../server/app.py)を起動する。[タイムライン](../server/static/timeline.js)はブラウザで入力を扱い、ファイル操作は Python 側に置く。Uvicorn が HTTP を受け、FastAPI がルートに振り分け、Pydantic モデルを指定した入力は型と制約を検査する。入力形式が正しくても、許可されたディレクトリ内かは別途確認が必要になる。

Node.js に統一すれば UI と変換処理を共有しやすい。一方、現構成では既存の Python レンダー処理を直接利用できる。Flask でも同じ API を作れるが、入力モデルの検証をどこで行うか決める必要がある。UI を TypeScript 化すると行データの変更を追いやすくなる分、配布前の変換工程が増える。

### JSON と競合制御

[共同編集処理](../server/cutline_collab.py)は台本全体の revision と行 ID を分けて管理する。編集開始時の版と保存時の版が違えば、古い画面からの上書きを検出できる。行ロックは未編集の行を残したまま特定行を保護する。JSON は台本を単体で持ち運べる一方、複数ファイルにまたがる更新は自前で調整する。台本横断検索や一括更新が増えれば SQLite のトランザクションと比較したい。

### 音声と映像の処理

[長尺レンダー](../server/make_longform.py)は台本の時刻に Qwen3-TTS の音声を配置して元音声と混ぜる。通常は映像ストリームをコピーできる。字幕を焼き込むと画素が変わるため再エンコードする。別字幕ファイルなら再圧縮を避けられるが、見た目が再生環境に依存する。[MCP](../server/mcp_server.py) と [Hermes ツール](../tools.py) はエージェント側の入口になる。

## 直接依存の一覧

依存定義ごとの宣言です。開発用・任意のものを含み、実行時の利用を保証しません。バージョンはリンク先を参照してください。

### [requirements.txt](../requirements.txt)

- pip · `fastapi`, `httpx`, `pydantic`, `pytest`, `uvicorn`

## 比較に使った公式資料

- [fastapi.tiangolo.com — body](https://fastapi.tiangolo.com/tutorial/body/)
- [ffmpeg.org — ffmpeg.html](https://ffmpeg.org/ffmpeg.html)
- [docs.python.org — sqlite3.html](https://docs.python.org/3/library/sqlite3.html)
