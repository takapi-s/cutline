"""字幕エディタが使う作業ディレクトリ内のファイル解決（FastAPI非依存の純粋関数）。

app.py から呼ぶほか、テストから直接 import できるようここへ切り出している。
"""
from __future__ import annotations

from array import array
from pathlib import Path
import sys
import wave


def _mtime_key(path: Path) -> tuple[int, str]:
    try:
        return (path.stat().st_mtime_ns, path.name)
    except OSError:
        return (-1, path.name)


def line_audio_path(project_dir: Path, index: int) -> Path | None:
    """行 index（0始まり）の音声 wav を lines/NNN-*.wav から探す。無ければ None。

    テキスト変更や voice 設定変更で同 index に旧・新のハッシュ違い wav が併存し得るため、
    名前順ではなく **mtime が最新のもの**を返す（古い音声を再生/計測しない）。
    """
    if index < 0:
        return None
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
    """行ごとの音声 wav（lines/NNN-*.wav）が生成済みかどうか。UI の同期再生・未生成注記用。"""
    out: list[bool] = []
    for i in range(len(script.get("lines", []))):
        path = line_audio_path(project_dir, i)
        out.append(bool(path and path.is_file()))
    return out


def line_durations(project_dir: Path, script: dict) -> list[float]:
    """台本の行ごとの実尺（秒）。lines/ の wav を優先し、無ければ推定。"""
    out: list[float] = []
    for i, line in enumerate(script.get("lines", [])):
        path = line_audio_path(project_dir, i)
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
    """台本の行ごとの波形ピーク。音声が無い行は空リスト。"""
    out: list[list[float]] = []
    for i in range(len(script.get("lines", []))):
        path = line_audio_path(project_dir, i)
        out.append(wav_peaks(path, buckets) if path else [])
    return out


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
