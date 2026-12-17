"""行音声 wav のキャッシュキー・ファイル名・旧ファイル整理の共有ヘルパ。

make_longform（レンダー時の生成）と project_files / synth_worker（参照・順次生成）で
同じハッシュ規則を使う。テキストや TTS 設定（meta.tts）が変わるとハッシュが変わるため、
参照側は「現在の台本から期待される file 名」だけを一致とみなす。
"""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path

_SERVER_DIR = Path(__file__).resolve().parent
if str(_SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(_SERVER_DIR))

import tts as tts_registry  # noqa: E402


def line_cache_key(cfg: dict, text: str, speaker: str | None = None,
                   instruct: str | None = None) -> str:
    """行音声キャッシュのキー。

    - 旧台本（meta.tts なし）は従来式 speaker|instruct|text（既存キャッシュ互換）。
    - meta.tts ありは provider/設定リビジョン/モデル/声/速度/形式を含む digest + text。
    """
    if cfg.get("cache_legacy"):
        sp = speaker if speaker is not None else (cfg.get("tts") or {}).get("voice", "Ono_Anna")
        ins = instruct if instruct is not None else ((cfg.get("tts") or {}).get("instruct") or None)
        return hashlib.sha1(f"{sp}|{ins}|{text}".encode("utf-8")).hexdigest()[:16]
    return hashlib.sha1(f"{cfg['digest']}|{text}".encode("utf-8")).hexdigest()[:16]


def line_tts_cfg(script: dict | None) -> dict | None:
    """台本から TTS 設定を解決する。設定が不正・プロバイダ消失などは None（参照側は未生成扱い）。"""
    meta = script.get("meta") if isinstance(script, dict) else None
    if not isinstance(meta, dict):
        meta = {}
    try:
        return tts_registry.resolve_for_script(meta)
    except Exception:  # noqa: BLE001
        return None


def line_audio_params(script: dict | None) -> tuple[str, str | None]:
    """旧 Qwen 互換キー用の speaker / instruct（make_longform の既定と同じ規則）。"""
    meta = script.get("meta") if isinstance(script, dict) else None
    if not isinstance(meta, dict):
        meta = {}
    return str(meta.get("voice") or "Ono_Anna"), meta.get("instruct")


def line_wav_name(cfg: dict, line: dict | None, index: int, *,
                  speaker: str | None = None, instruct: str | None = None) -> str:
    """0始まり index の行音声ファイル名（`NNN-<hash>.wav`）。"""
    text = str((line or {}).get("text") or "") if isinstance(line, dict) else str(line or "")
    key = line_cache_key(cfg, text, speaker=speaker, instruct=instruct)
    return f"{index + 1:03d}-{key}.wav"


def expected_line_wav(project_dir: Path, script: dict, index: int,
                      cfg: dict | None = None) -> Path | None:
    """現在の台本の行 index から期待される wav パス。一致するファイルが無ければ None。"""
    if index < 0 or not isinstance(script, dict):
        return None
    lines = script.get("lines")
    if not isinstance(lines, list) or index >= len(lines):
        return None
    c = cfg if cfg is not None else line_tts_cfg(script)
    if not c:
        return None
    speaker, instruct = line_audio_params(script)
    name = line_wav_name(c, lines[index], index, speaker=speaker, instruct=instruct)
    p = Path(project_dir) / "lines" / name
    return p if p.is_file() else None


def expected_line_wavs(project_dir: Path, script: dict,
                       cfg: dict | None = None) -> list[Path | None]:
    """全行の期待 wav（無ければ None）。cfg は1回だけ解決する。"""
    if not isinstance(script, dict):
        return []
    lines = script.get("lines")
    if not isinstance(lines, list):
        return []
    c = cfg if cfg is not None else line_tts_cfg(script)
    if not c:
        return [None] * len(lines)
    speaker, instruct = line_audio_params(script)
    lines_dir = Path(project_dir) / "lines"
    out: list[Path | None] = []
    for i, line in enumerate(lines):
        name = line_wav_name(c, line, i, speaker=speaker, instruct=instruct)
        p = lines_dir / name
        out.append(p if p.is_file() else None)
    return out


def prune_stale_line_audio(lines_dir: Path, index: int, keep: Path) -> list[Path]:
    """同 index（1始まり）の行音声 wav を keep の1本だけにする（旧テキスト/旧 voice を削除）。"""
    removed: list[Path] = []
    try:
        keep_resolved = keep.resolve()
    except OSError:
        keep_resolved = keep
    for cand in lines_dir.glob(f"{index:03d}-*.wav"):
        try:
            if cand == keep or cand.resolve() == keep_resolved:
                continue
            cand.unlink()
            removed.append(cand)
        except OSError:
            pass
    return removed
