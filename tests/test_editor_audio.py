"""音量調整・BGMミックスの単体テスト（フィルタ構成・設定の正規化・音声候補列挙）。"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT  # public 構成（リポジトリルート = プラグインパッケージ）

_SERVER = str(_PKG / "server")
if _SERVER not in sys.path:
    sys.path.insert(0, _SERVER)

import audio_settings  # noqa: E402
import make_longform  # noqa: E402

PROJECT_FILES = _PKG / "server" / "project_files.py"

# 変更前の make_longform.mix() が組み立てていたフィルタ（BGMなし・既定設定の基準）
LEGACY_FILTER = (
    "[0:a:0]volume=0.3[game];"
    "[1:a]aresample=48000,aformat=channel_layouts=stereo,asplit=2[voice][sc];"
    "[game][sc]sidechaincompress=threshold=0.02:ratio=8:attack=10:release=350[duck];"
    "[duck][voice]amix=inputs=2:duration=first:normalize=0,"
    "volume=4.5dB,alimiter=limit=0.95[a]"
)


def _load_project_files():
    spec = importlib.util.spec_from_file_location("editor_project_files_audio", PROJECT_FILES)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_default_settings_reproduce_legacy_filter_graph():
    audio = audio_settings.normalize_audio(None)
    assert audio_settings.build_filter_complex(audio) == LEGACY_FILTER


def test_voice_db_adds_volume_before_voice_split():
    audio = audio_settings.resolve_audio({"audio": {"voice_db": 6}})
    graph = audio_settings.build_filter_complex(audio)
    assert "aformat=channel_layouts=stereo,volume=6dB,asplit=2[voice][sc]" in graph
    assert "volume=0.3[game]" in graph


def test_ducking_off_skips_sidechain_and_mixes_two_inputs():
    audio = audio_settings.resolve_audio({"audio": {"ducking": False, "game_volume": 0.5}})
    graph = audio_settings.build_filter_complex(audio)
    assert "sidechaincompress" not in graph
    assert "asplit" not in graph
    assert "volume=0.5[game]" in graph
    assert "[game][voice]amix=inputs=2:duration=first" in graph


def test_bgm_adds_third_input_with_trim_and_fades():
    audio = audio_settings.resolve_audio({"audio": {"bgm": {"path": "/x/song.mp3", "volume": 0.2}}})
    graph = audio_settings.build_filter_complex(audio, duration=20.0)
    assert "[2:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:20.000,asetpts=PTS-STARTPTS,volume=0.2" in graph
    assert "afade=t=in:st=0:d=1.500" in graph
    assert "afade=t=out:st=18.500:d=1.500" in graph
    assert "[duck][voice][bgmv]amix=inputs=3:duration=first:normalize=0" in graph


def test_bgm_fades_are_clamped_to_clip_duration():
    audio = audio_settings.resolve_audio({"audio": {"bgm": {"path": "/x/song.mp3", "fade_in": 5, "fade_out": 5}}})
    graph = audio_settings.build_filter_complex(audio, duration=2.0)
    assert "atrim=0:2.000" in graph
    assert "afade=t=in:st=0:d=2.000" in graph
    assert "afade=t=out:st=0.000:d=2.000" in graph


def test_zero_fade_omits_afade_filters():
    audio = audio_settings.resolve_audio({"audio": {"bgm": {"path": "/x/song.mp3", "fade_in": 0, "fade_out": 0}}})
    graph = audio_settings.build_filter_complex(audio, duration=10.0)
    assert "afade" not in graph
    assert "atrim=0:10.000" in graph


def test_bgm_input_args_respect_loop_flag():
    looped = audio_settings.resolve_audio({"audio": {"bgm": {"path": "/x/a.mp3", "loop": True}}})
    once = audio_settings.resolve_audio({"audio": {"bgm": {"path": "/x/a.mp3", "loop": False}}})
    none = audio_settings.normalize_audio(None)
    assert audio_settings.bgm_input_args(looped) == ["-stream_loop", "-1", "-i", "/x/a.mp3"]
    assert audio_settings.bgm_input_args(once) == ["-i", "/x/a.mp3"]
    assert audio_settings.bgm_input_args(none) == []


def test_normalize_audio_fills_defaults_and_clamps_values():
    a = audio_settings.normalize_audio({"voice_db": 99, "game_volume": -5, "ducking": "false",
                                        "bgm": {"path": "  /x/a.mp3  ", "volume": 9, "fade_in": -1, "fade_out": "abc", "loop": 0}})
    assert a == {
        "voice_db": 12.0,
        "game_volume": 0.0,
        "ducking": False,
        "bgm": {"path": "/x/a.mp3", "volume": 2.0, "loop": False, "fade_in": 0.0, "fade_out": 1.5},
    }
    d = audio_settings.normalize_audio({"bgm": {"path": "   "}})
    assert d["bgm"]["path"] is None
    assert d["voice_db"] == 0.0 and d["game_volume"] == 0.3 and d["ducking"] is True
    assert a == audio_settings.normalize_audio(a)  # 冪等


def test_resolve_audio_overrides_only_non_none_keys():
    meta = {"audio": {"voice_db": 3, "game_volume": 0.4, "ducking": True,
                      "bgm": {"path": "/x/a.mp3", "volume": 0.2, "loop": True, "fade_in": 1.0, "fade_out": 2.0}}}
    a = audio_settings.resolve_audio(meta, {"voice_db": None, "game_volume": 0.25, "bgm": {"path": ""},
                                            "bgm_volume": 0.3, "bgm_loop": False, "bgm_fade_out": 0})
    assert a["voice_db"] == 3
    assert a["game_volume"] == 0.25
    assert a["bgm"]["path"] is None  # 空文字でBGM解除
    assert a["bgm"]["volume"] == 0.3
    assert a["bgm"]["loop"] is False
    assert a["bgm"]["fade_in"] == 1.0
    assert a["bgm"]["fade_out"] == 0.0
    assert a["ducking"] is True


def test_list_audio_files_filters_extensions_sorts_and_dedupes(tmp_path):
    pf = _load_project_files()
    a = tmp_path / "a"; b = tmp_path / "b"
    a.mkdir(); b.mkdir()
    (a / "zeta.mp3").write_bytes(b"z")
    (a / "alpha.WAV").write_bytes(b"a")
    (a / "note.txt").write_text("x")
    (a / ".hidden.mp3").write_bytes(b"h")
    (b / "beta.m4a").write_bytes(b"b")
    (b / "alpha.WAV").write_bytes(b"dup")  # 同じ名前でも別パスは別項目
    (b / "nested").mkdir()
    (b / "nested" / "deep.ogg").write_bytes(b"d")  # 直下のみ
    files = pf.list_audio_files([a, b])
    assert [f["name"] for f in files] == ["alpha.WAV", "alpha.WAV", "beta.m4a", "zeta.mp3"]
    assert all(f["path"].endswith((".mp3", ".wav", ".m4a", ".WAV")) for f in files)
    assert pf.list_audio_files([tmp_path / "missing"]) == []


def test_list_audio_files_dedupes_same_path_across_roots(tmp_path):
    pf = _load_project_files()
    (tmp_path / "one.ogg").write_bytes(b"o")
    files = pf.list_audio_files([tmp_path, tmp_path])
    assert len(files) == 1


def test_mix_command_without_bgm_keeps_two_inputs(monkeypatch, tmp_path):
    seen = {}
    monkeypatch.setattr(make_longform.subprocess, "run", lambda cmd, **kw: seen.setdefault("cmd", cmd))
    audio = audio_settings.normalize_audio(None)
    make_longform.mix(Path("/s.mp4"), Path("/v.wav"), tmp_path / "o.mp4", audio=audio,
                      burn=None, start=0.0, length=None, duration=10.0)
    cmd = seen["cmd"]
    assert cmd.count("-i") == 2  # ソースと声だけ
    assert "-stream_loop" not in cmd
    fc = cmd[cmd.index("-filter_complex") + 1]
    assert fc == LEGACY_FILTER


def test_mix_command_with_bgm_adds_loop_input_before_filter(monkeypatch, tmp_path):
    seen = {}
    monkeypatch.setattr(make_longform.subprocess, "run", lambda cmd, **kw: seen.setdefault("cmd", cmd))
    audio = audio_settings.resolve_audio({"audio": {"bgm": {"path": "/x/song.mp3", "loop": True}}})
    make_longform.mix(Path("/s.mp4"), Path("/v.wav"), tmp_path / "o.mp4", audio=audio,
                      burn=None, start=0.0, length=None, duration=12.5)
    cmd = seen["cmd"]
    idx = cmd.index("-stream_loop")
    assert cmd[idx:idx + 4] == ["-stream_loop", "-1", "-i", "/x/song.mp3"]
    assert cmd.index("-i", cmd.index("/v.wav")) > 0  # 声の後ろにBGM入力
    fc = cmd[cmd.index("-filter_complex") + 1]
    assert "atrim=0:12.500" in fc
    assert "amix=inputs=3" in fc
