"""ナレーション・ゲーム音・BGM のミックス設定と ffmpeg フィルタ組み立て（純粋ロジック）。

台本JSONの meta.audio に保存する値の正規化と、make_longform.py が使う filter_complex を
組み立てる。既定値は従来のミックス（ナレーション 0dB・ゲーム 0.30・ダッキングあり・BGMなし）
と同じで、BGM が無いときのフィルタ文字列は従来と完全に一致する。
"""
from __future__ import annotations

import math

VOICE_DB_MIN, VOICE_DB_MAX = -24.0, 12.0
GAME_VOL_MIN, GAME_VOL_MAX = 0.0, 2.0
BGM_VOL_MIN, BGM_VOL_MAX = 0.0, 2.0
FADE_MIN, FADE_MAX = 0.0, 30.0
MASTER_DB = 4.5
LIMITER = 0.95
DUCK_FILTER = "sidechaincompress=threshold=0.02:ratio=8:attack=10:release=350"
VOICE_FORMAT = "aresample=48000,aformat=channel_layouts=stereo"


def _num(value, default: float, lo: float, hi: float) -> float:
    try:
        f = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(f):
        return default
    return max(lo, min(hi, f))


def _bool(value, default: bool) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() not in ("", "0", "false", "no", "off")
    return default


def normalize_audio(raw: dict | None) -> dict:
    """meta.audio を既定値で埋め、型と範囲を揃える。"""
    raw = raw if isinstance(raw, dict) else {}
    bgm_raw = raw.get("bgm") if isinstance(raw.get("bgm"), dict) else {}
    path = bgm_raw.get("path")
    path = path.strip() if isinstance(path, str) else ""
    return {
        "voice_db": round(_num(raw.get("voice_db"), 0.0, VOICE_DB_MIN, VOICE_DB_MAX), 3),
        "game_volume": round(_num(raw.get("game_volume"), 0.30, GAME_VOL_MIN, GAME_VOL_MAX), 4),
        "ducking": _bool(raw.get("ducking"), True),
        "bgm": {
            "path": path or None,
            "volume": round(_num(bgm_raw.get("volume"), 0.15, BGM_VOL_MIN, BGM_VOL_MAX), 4),
            "loop": _bool(bgm_raw.get("loop"), True),
            "fade_in": round(_num(bgm_raw.get("fade_in"), 1.5, FADE_MIN, FADE_MAX), 3),
            "fade_out": round(_num(bgm_raw.get("fade_out"), 1.5, FADE_MIN, FADE_MAX), 3),
        },
    }


def resolve_audio(meta: dict | None, overrides: dict | None = None) -> dict:
    """meta.audio に CLI/リクエストの上書き（None でないキーだけ）を重ねる。"""
    meta_d = meta if isinstance(meta, dict) else {}
    audio = normalize_audio(meta_d.get("audio"))
    ov = overrides if isinstance(overrides, dict) else {}
    if ov.get("voice_db") is not None:
        audio["voice_db"] = round(_num(ov["voice_db"], audio["voice_db"], VOICE_DB_MIN, VOICE_DB_MAX), 3)
    if ov.get("game_volume") is not None:
        audio["game_volume"] = round(_num(ov["game_volume"], audio["game_volume"], GAME_VOL_MIN, GAME_VOL_MAX), 4)
    if ov.get("ducking") is not None:
        audio["ducking"] = _bool(ov["ducking"], audio["ducking"])
    bgm = audio["bgm"]
    if ov.get("bgm") is not None:  # {"path": "..."} もしくは文字列
        raw_bgm = ov["bgm"]
        path = raw_bgm.get("path") if isinstance(raw_bgm, dict) else raw_bgm
        bgm["path"] = (path or "").strip() or None
    if ov.get("bgm_volume") is not None:
        bgm["volume"] = round(_num(ov["bgm_volume"], bgm["volume"], BGM_VOL_MIN, BGM_VOL_MAX), 4)
    if ov.get("bgm_loop") is not None:
        bgm["loop"] = _bool(ov["bgm_loop"], bgm["loop"])
    if ov.get("bgm_fade_in") is not None:
        bgm["fade_in"] = round(_num(ov["bgm_fade_in"], bgm["fade_in"], FADE_MIN, FADE_MAX), 3)
    if ov.get("bgm_fade_out") is not None:
        bgm["fade_out"] = round(_num(ov["bgm_fade_out"], bgm["fade_out"], FADE_MIN, FADE_MAX), 3)
    return audio


def bgm_input_args(audio: dict) -> list[str]:
    """BGM 入力を ffmpeg の入力引数にする。BGM 無しなら空。"""
    bgm = (audio or {}).get("bgm") or {}
    path = bgm.get("path")
    if not path:
        return []
    args: list[str] = []
    if bgm.get("loop", True):
        args += ["-stream_loop", "-1"]
    args += ["-i", str(path)]
    return args


def bgm_chain(audio: dict, duration: float) -> str:
    """BGM を動画尺に合わせ、音量とフェードを付けるフィルタ列（入力は [2:a]）。"""
    bgm = audio["bgm"]
    dur = max(0.05, float(duration))
    chain = f"{VOICE_FORMAT},atrim=0:{dur:.3f},asetpts=PTS-STARTPTS,volume={bgm['volume']:g}"
    fade_in = float(bgm.get("fade_in") or 0.0)
    fade_out = float(bgm.get("fade_out") or 0.0)
    if fade_in > 0:
        chain += f",afade=t=in:st=0:d={min(fade_in, dur):.3f}"
    if fade_out > 0:
        chain += f",afade=t=out:st={max(0.0, dur - fade_out):.3f}:d={min(fade_out, dur):.3f}"
    return chain


def build_filter_complex(audio: dict, duration: float | None = None) -> str:
    """[game(duck)][voice][bgm] → amix → alimiter のフィルタグラフ。"""
    voice_chain = VOICE_FORMAT
    if abs(audio["voice_db"]) > 1e-9:
        voice_chain += f",volume={audio['voice_db']:g}dB"
    parts = [f"[0:a:0]volume={audio['game_volume']:g}[game]"]
    if audio["ducking"]:
        parts.append(f"[1:a]{voice_chain},asplit=2[voice][sc]")
        parts.append(f"[game][sc]{DUCK_FILTER}[duck]")
        mix_in = "[duck][voice]"
    else:
        parts.append(f"[1:a]{voice_chain}[voice]")
        mix_in = "[game][voice]"
    inputs = 2
    if audio["bgm"].get("path"):
        parts.append(f"[2:a]{bgm_chain(audio, duration or 0.0)}[bgmv]")
        mix_in += "[bgmv]"
        inputs += 1
    parts.append(
        f"{mix_in}amix=inputs={inputs}:duration=first:normalize=0,"
        f"volume={MASTER_DB}dB,alimiter=limit={LIMITER}[a]"
    )
    return ";".join(parts)
