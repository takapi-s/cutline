"""字幕エディタが使う作業ディレクトリ内のファイル解決（FastAPI非依存の純粋関数）。

app.py から呼ぶほか、テストから直接 import できるようここへ切り出している。
"""
from __future__ import annotations

from array import array
from pathlib import Path
import sys
import wave

_SERVER_DIR = Path(__file__).resolve().parent
if str(_SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(_SERVER_DIR))
try:  # パッケージとして import された場合
    from . import line_audio_cache as lac
except ImportError:  # 単体ロード（テスト・CLI）時
    import line_audio_cache as lac

# 参照側からも共有ヘルパを直接使えるように再公開（make_longform と同じ関数）
line_tts_cfg = lac.line_tts_cfg
line_audio_params = lac.line_audio_params
line_cache_key = lac.line_cache_key
line_wav_name = lac.line_wav_name


def _mtime_key(path: Path) -> tuple[int, str]:
    try:
        return (path.stat().st_mtime_ns, path.name)
    except OSError:
        return (-1, path.name)


def line_audio_path(project_dir: Path, index: int, script: dict | None = None) -> Path | None:
    """行 index（0始まり）の音声 wav を lines/NNN-*.wav から探す。無ければ None。

    - script が渡された場合: 現在の行テキスト＋TTS設定から期待されるハッシュの wav **だけ**を返す。
      一致しなければ None（旧テキスト・旧設定の wav は無視して再生/計測しない）。
    - script が None の場合（互換）: 従来どおり同 index の最新 mtime wav を返す。
    """
    if index < 0:
        return None
    if script is not None:
        return lac.expected_line_wav(Path(project_dir), script, index)
    lines_dir = Path(project_dir) / "lines"
    if not lines_dir.is_dir():
        return None
    matches = list(lines_dir.glob(f"{index + 1:03d}-*.wav"))
    return max(matches, key=_mtime_key) if matches else None


def wav_seconds(path: Path) -> float | None:
    """wav の長さ（秒）。読めないファイルは None。"""
    try:
        with wave.open(str(path), "rb") as w:
            return w.getnframes() / w.getframerate()
    except Exception:
        return None


def estimate_duration(text: str) -> float:
    """音声キャッシュが無い行の長さ推定（既存の係数）。"""
    return max(0.8, len(text) * 0.347)


def line_audio_ready(project_dir: Path, script: dict) -> list[bool]:
    """行ごとの音声 wav が **現在のテキスト/TTS設定に一致して** 生成済みかどうか。"""
    return [bool(p) for p in lac.expected_line_wavs(Path(project_dir), script)]


def line_durations(project_dir: Path, script: dict) -> list[float]:
    """台本の行ごとの実尺（秒）。現在のテキストに一致する wav を優先し、無ければ推定。"""
    expected = lac.expected_line_wavs(Path(project_dir), script)
    out: list[float] = []
    for i, line in enumerate(script.get("lines", [])):
        path = expected[i] if i < len(expected) else None
        dur = wav_seconds(path) if path else None
        out.append(dur if dur else estimate_duration(line.get("text", "")))
    return out


def wav_peaks(path: Path, buckets: int = 40) -> list[float]:
    """波形表示用の正規化ピーク（0..1）。16bit PCM 以外や読めないファイルは空リスト。"""
    try:
        with wave.open(str(path), "rb") as w:
            channels, width = w.getnchannels(), w.getsampwidth()
            frames = w.readframes(w.getnframes())
    except Exception:
        return []
    if width != 2 or not frames:
        return []
    samples = array("h")
    samples.frombytes(frames)
    if sys.byteorder == "big":
        samples.byteswap()
    if channels > 1:
        samples = samples[::channels]
    total = len(samples)
    if total == 0:
        return []
    raw: list[float] = []
    for i in range(buckets):
        start = i * total // buckets
        end = max(start + 1, (i + 1) * total // buckets)
        chunk = samples[start:end]
        raw.append(float(max(max(chunk), -min(chunk))))
    top = max(raw)
    if top <= 0:
        return [0.0] * len(raw)
    # 行ごとの最大ピークで 0..1 に正規化（行音声は実振幅が小さいので波形表示に合わせる）
    return [round(v / top, 3) for v in raw]


def line_peaks(project_dir: Path, script: dict, buckets: int = 40) -> list[list[float]]:
    """台本の行ごとの波形ピーク（現在のテキストに一致する wav のみ）。無い行は空リスト。"""
    expected = lac.expected_line_wavs(Path(project_dir), script)
    return [wav_peaks(p, buckets) if p else [] for p in expected]


AUDIO_EXTS = (".mp3", ".wav", ".m4a", ".ogg")


def list_audio_files(roots: list[Path], exts: tuple[str, ...] = AUDIO_EXTS, limit: int = 200) -> list[dict]:
    """BGM候補の音声ファイルを集める（名前順・重複なし）。"""
    seen: set[str] = set()
    out: list[dict] = []
    for root in roots:
        root = Path(root)
        if not root.is_dir():
            continue
        # 直下だけを見る（ネストした大量のファイルを拾わない）
        for p in sorted(root.iterdir()):
            if not p.is_file() or p.name.startswith("."):
                continue
            if p.suffix.lower() not in exts:
                continue
            key = str(p.resolve())
            if key in seen:
                continue
            seen.add(key)
            try:
                st = p.stat()
            except OSError:
                continue
            out.append({"path": key, "name": p.name, "size": st.st_size, "mtime": st.st_mtime})
    out.sort(key=lambda x: x["name"].lower())
    return out[:limit]
