# 技術スタックと選定理由

## 1. プロダクトの概要

ローカルで使っている Hermes から動画編集を自動化し、AI が作った字幕を人が同じ画面で直せるようにすることが目的です。

## 2. 技術選定の方針

動画編集のたびに、普段使っている Hermes から別のアプリへ切り替えるのが手間でした。Hermes の公式ツールを調べても、この作業に合うものが見つけにくかったため、プラグインとして開発しました。AI に字幕を作らせ、人が時刻や表現を直して書き出すところまでを Hermes 内で完結できるようにしました。

動画のある環境で Hermes も動くため、編集から音声合成までを手元で完結させる方針です。台本は AI が直接読み書きでき、人が画面から修正できる形式にします。

## 3. 技術スタック一覧

| 技術 | 選定理由・役割 |
| --- | --- |
| JavaScript・React | Hermes Desktop が直接読み込む JavaScript で、字幕や再生位置に応じて画面を更新する。 |
| Python・FastAPI | 手元の動画を扱う処理と編集画面をローカル API でつなぐ。 |
| Pydantic | API に渡されたデータの形式を検査する。 |
| JSON | AI が台本の時刻や文言を直接読み書きできるようにする。 |
| Qwen3-TTS | 手元で音声を合成し、外部の音声合成 API の従量課金を避ける。 |
| FFmpeg | 元の映像に音声を合わせ、必要に応じて字幕を焼き込む。 |
| MCP・Hermes ツール | AI から字幕の編集やレンダーを呼び出せるようにする。 |

## 4. 各技術の選定理由

### JavaScript と React

Hermes 内で字幕を表示し、修正できるところまでを早く形にするには、変更した画面をすぐに試せることが重要です。JavaScript なら、ビルド環境を準備せずに編集したファイルをそのまま Hermes で試せます。

[Desktop 版の入口](../desktop/plugin.js)は JavaScript の ES モジュールです。React のフックで画面の状態を扱い、JSX 構文を変換する代わりに `react/jsx-runtime` の `jsx()` と `jsxs()` を直接呼びます。そのため、このファイルは配布前に JSX を変換せずに配置できます。

TypeScript や JSX で開発して、配布前に JavaScript に変換する方法もあります。[Hermes Marketplace の Cartridge](https://hermes-agent.nousresearch.com/marketplace/cartridge) はビルド済みの単一ファイルを配布する例です。どちらの方式でも、利用者側でのビルドは省けます。

### Python・FastAPI と JavaScript の境界

[Hermes の起動処理](../dashboard/plugin_api.py)から[ローカルサーバー](../server/app.py)を起動する。[タイムライン](../server/static/timeline.js)はブラウザで入力を扱い、ファイル操作は Python 側に置く。Uvicorn が HTTP を受け、FastAPI がルートに振り分け、Pydantic モデルを指定した入力は型と制約を検査する。入力形式が正しくても、許可されたディレクトリ内かは別途確認が必要になる。

Node.js に統一すれば UI と変換処理を共有しやすい。一方、現構成では既存の Python レンダー処理を直接利用できる。Flask でも同じ API を作れるが、入力モデルの検証をどこで行うか決める必要がある。UI を TypeScript 化すると行データの変更を追いやすくなる分、配布前の変換工程が増える。

### JSON の台本

[台本](../server/cutline_collab.py)では字幕の開始時刻を `at`、文言を `text` に分けています。AI は時刻を維持したまま文言を更新でき、人は同じ内容を編集画面で確認できます。台本をまたぐ検索が増えたら SQLite と比較する余地があります。

### 音声と映像の処理

[長尺レンダー](../server/make_longform.py)は台本の時刻に Qwen3-TTS の音声を配置して元音声と混ぜる。通常は映像ストリームをコピーできる。字幕を焼き込むと画素が変わるため再エンコードする。別字幕ファイルなら再圧縮を避けられるが、見た目が再生環境に依存する。[MCP](../server/mcp_server.py) と [Hermes ツール](../tools.py) はエージェント側の入口になる。

Qwen3-TTS はローカルの音声合成サービスに接続します。外部サービスの従量課金を避けられる一方、手元でモデルの実行環境を用意する必要があります。

## 5. 技術選定の振り返り

### TypeScript への移行予定

Desktop 版の UI は JavaScript から TypeScript に移行する予定です。例えば字幕の開始時刻や文言に型を付けると、AI が生成した編集処理と画面側で想定するデータの食い違いを実行前に検出しやすくなります。配布時に JavaScript へ変換すれば、利用者はこれまでどおりビルドせずに導入できます。

移行時には、Hermes からプラグインを読み込み、字幕の表示・修正・保存が従来どおり動作するかを確認します。

## 直接依存の一覧

依存定義ごとの宣言です。開発用・任意のものを含み、実行時の利用を保証しません。バージョンはリンク先を参照してください。

### [requirements.txt](../requirements.txt)

- pip · `fastapi`, `httpx`, `pydantic`, `pytest`, `uvicorn`

## 比較に使った公式資料

- [fastapi.tiangolo.com — body](https://fastapi.tiangolo.com/tutorial/body/)
- [ffmpeg.org — ffmpeg.html](https://ffmpeg.org/ffmpeg.html)
- [docs.python.org — sqlite3.html](https://docs.python.org/3/library/sqlite3.html)
