"""字幕エディタのタイムライン座標変換（px↔秒）と音声ファイル解決の単体テスト。

座標変換は同梱 server/static/timeline.js にあり、ブラウザとテストで同じコードを使う。
ここでは node でそのモジュールを直接呼び出して検証する（node が無い環境ではスキップ）。
"""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import wave
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
_PKG = ROOT / "hermes-plugin" / "cutline"
if not (_PKG / "plugin.yaml").is_file() and (ROOT / "plugin.yaml").is_file():
    _PKG = ROOT  # public 構成（リポジトリルート = プラグインパッケージ）

SERVER_DIR = _PKG / "server"
TIMELINE_JS = SERVER_DIR / "static" / "timeline.js"
PROJECT_FILES = SERVER_DIR / "project_files.py"

NODE = shutil.which("node")


def _load_project_files():
    spec = importlib.util.spec_from_file_location("editor_project_files", PROJECT_FILES)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_js(expr: str):
    """timeline.js を node で読み込み、式を評価して JSON で返す。"""
    if NODE is None:
        pytest.skip("node が見つからないため JS の座標変換テストを実行できません")
    script = (
        f"const T = require({json.dumps(str(TIMELINE_JS))});\n"
        f"const value = ({expr});\n"
        f"process.stdout.write(JSON.stringify(value));\n"
    )
    proc = subprocess.run([NODE, "-e", script], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


@pytest.mark.parametrize("seconds,px_per_sec", [(0, 2.5), (2, 2.5), (9.5, 3.2), (221.2, 0.4), (1234.56, 12.0)])
def test_seconds_and_pixels_roundtrip(seconds, px_per_sec):
    """秒→px→秒 が元に戻る。"""
    px = run_js(f"T.secondsToPx({seconds}, {px_per_sec})")
    back = run_js(f"T.pxToSeconds({px}, {px_per_sec})")
    assert px == pytest.approx(seconds * px_per_sec)
    assert back == pytest.approx(seconds, abs=1e-9)


def test_px_to_seconds_guards_non_positive_scale():
    assert run_js("T.pxToSeconds(100, 0)") == 0


def test_snap_to_default_grid_is_005_seconds():
    assert run_js("T.snapTo(1.03)") == 1.05
    assert run_js("T.snapTo(1.02)") == 1.0
    assert run_js("T.snapTo(7.126)") == 7.15


def test_move_clip_start_snaps_to_grid_and_never_goes_negative():
    # 4 px 右へ、2px/秒 → +2秒
    assert run_js("T.moveClipStart(2.0, 4, 2)") == 4.0
    # 端数は 0.05 秒へスナップ（2px/秒で 1px = 0.5秒 → 0.05 の倍数）
    assert run_js("T.moveClipStart(2.0, 1, 3)") == pytest.approx(2.35, abs=1e-9)
    # 左へ大きく動かしても 0 未満にならない
    assert run_js("T.moveClipStart(1.0, -10000, 2)") == 0


def test_nudge_moves_by_tenth_second_on_grid():
    assert run_js("T.nudgeSeconds(2.0, 0.1)") == pytest.approx(2.1)
    assert run_js("T.nudgeSeconds(2.0, -0.1)") == pytest.approx(1.9)
    assert run_js("T.nudgeSeconds(0.05, -0.1)") == 0
    assert run_js("T.nudgeSeconds(2.0, 1.0)") == 3.0


def test_clip_width_is_duration_times_scale_with_minimum():
    assert run_js("T.clipWidthPx(4.16, 2.5)") == pytest.approx(10.4)
    assert run_js("T.clipWidthPx(4.16, 10)") == pytest.approx(41.6)
    assert run_js("T.clipWidthPx(0.01, 1)") == 2  # 最小幅


def test_timeline_duration_uses_longest_of_video_and_clips():
    clips = json.dumps([{"at": 2.0, "dur": 4.0}, {"at": 216.0, "dur": 5.2}])
    assert run_js(f"T.timelineDuration(100, {clips})") == pytest.approx(221.2)
    assert run_js(f"T.timelineDuration(300, {clips})") == 300
    assert run_js("T.timelineDuration(0, [])") == 1


def test_fit_scale_maps_whole_span_into_viewport():
    px_per_sec = run_js("T.fitPxPerSec(225.6, 640, 28)")
    assert px_per_sec * 225.6 == pytest.approx(640 - 28)


def test_zoom_multiplies_fit_scale_and_is_clamped():
    assert run_js("T.zoomPxPerSec(2.0, 1)") == 2.0
    assert run_js("T.zoomPxPerSec(2.0, 4)") == 8.0
    assert run_js("T.zoomPxPerSec(2.0, 1000)") == 128.0  # 上限 ×64
    assert run_js("T.zoomPxPerSec(2.0, 0.1)") == 2.0     # 下限 ×1


def test_zoom_around_cursor_keeps_same_time_under_pointer():
    # 旧 2px/秒・スクロール 100px・カーソル 40px → 時刻は (100+40)/2 = 70 秒
    # 新 4px/秒なら 70 秒は 280px → カーソル 40px を保つスクロール左は 240px
    assert run_js("T.zoomAround(100, 40, 2, 4)") == pytest.approx(240)
    # 先頭付近で負にならない
    assert run_js("T.zoomAround(0, 0, 1, 8)") == 0


def test_tick_step_gets_coarser_when_zoomed_out():
    steps = run_js("[T.tickStep(0.4), T.tickStep(3), T.tickStep(20), T.tickStep(200)]")
    assert steps[0] >= steps[1] >= steps[2] >= steps[3]
    assert steps[0] > steps[1]


def test_ticks_are_evenly_spaced_and_cover_from_zero():
    ticks = run_js("T.ticks(10, 20)")
    assert ticks[0] == 0
    assert ticks[-1] <= 10
    gaps = {round(ticks[i + 1] - ticks[i], 6) for i in range(len(ticks) - 1)}
    assert len(gaps) == 1


def test_seek_seconds_converts_pixel_offset_and_clamps():
    assert run_js("T.seekSeconds(100, 2, 225.6)") == 50
    assert run_js("T.seekSeconds(-50, 2, 225.6)") == 0
    assert run_js("T.seekSeconds(9999, 2, 225.6)") == 225.6


def test_active_index_at_uses_start_and_end_inclusive():
    clips = json.dumps([{"at": 2.0, "dur": 4.16}, {"at": 9.0, "dur": 3.12}])
    assert run_js(f"T.activeIndexAt({clips}, 1.99)") == -1
    assert run_js(f"T.activeIndexAt({clips}, 2.0)") == 0
    assert run_js(f"T.activeIndexAt({clips}, 6.16)") == 0
    assert run_js(f"T.activeIndexAt({clips}, 6.17)") == -1
    assert run_js(f"T.activeIndexAt({clips}, 10.0)") == 1


def test_layout_clips_positions_and_widths_follow_at_and_duration():
    clips = json.dumps([{"at": 2.0, "dur": 4.0}, {"at": 9.0, "dur": 2.0}])
    layout = run_js(f"T.layoutClips({clips}, 2)")
    by_index = {item["index"]: item for item in layout["items"]}
    assert by_index[0]["left"] == pytest.approx(4.0)
    assert by_index[0]["width"] == pytest.approx(8.0)
    assert by_index[1]["left"] == pytest.approx(18.0)
    assert by_index[1]["width"] == pytest.approx(4.0)
    assert layout["laneCount"] == 1


def test_layout_clips_puts_overlapping_clips_into_separate_lanes():
    # 3件：0-3秒、2-4秒（重なる）、5-6秒（空くのでレーン0へ戻る）
    clips = json.dumps([{"at": 0.0, "dur": 3.0}, {"at": 2.0, "dur": 2.0}, {"at": 5.0, "dur": 1.0}])
    layout = run_js(f"T.layoutClips({clips}, 10)")
    by_index = {item["index"]: item for item in layout["items"]}
    assert layout["laneCount"] == 2
    assert by_index[0]["lane"] == 0
    assert by_index[1]["lane"] == 1
    assert by_index[2]["lane"] == 0


def test_fit_box_keeps_video_aspect_within_stage():
    # 1720x720 (2.3889)。横長枠では高さ制約、縦長枠では幅制約
    wide = run_js("T.fitBox(1000, 300, 1720/720)")
    assert wide["h"] == pytest.approx(300)
    assert wide["w"] == pytest.approx(300 * 1720 / 720)
    tall = run_js("T.fitBox(800, 900, 1720/720)")
    assert tall["w"] == pytest.approx(800)
    assert tall["h"] == pytest.approx(800 * 720 / 1720)


def test_fit_box_returns_zero_for_empty_box():
    assert run_js("T.fitBox(0, 300, 2)") == {"w": 0, "h": 0}
    assert run_js("T.fitBox(300, 0, 2)") == {"w": 0, "h": 0}


def test_default_top_height_fits_preview_width_and_caps_ratio():
    # 1440x900: 作業高 854、プレビュー幅 1044、1720x720
    top = run_js("T.defaultTopHeight({workH: 854, paneW: 1044, aspect: 1720/720, pad: 16, transportH: 40, minTop: 190, maxRatio: 0.72})")
    expected_natural = (1044 - 16) / (1720 / 720) + 16 + 40
    assert top == pytest.approx(round(expected_natural), abs=1)
    # 1920x1080: プレビュー幅 1524 → 自然高さ 687、上限 0.72*1034=744 なので自然高さ採用
    top2 = run_js("T.defaultTopHeight({workH: 1034, paneW: 1524, aspect: 1720/720, pad: 16, transportH: 40, minTop: 190, maxRatio: 0.72})")
    assert top2 == pytest.approx(round((1524 - 16) / (1720 / 720) + 56), abs=1)
    # 上限が効くケース（作業高が小さい）
    capped = run_js("T.defaultTopHeight({workH: 400, paneW: 1044, aspect: 1720/720, pad: 16, transportH: 40, minTop: 190, maxRatio: 0.72})")
    assert capped == pytest.approx(288, abs=1)
    # 下限で下支え
    tiny = run_js("T.defaultTopHeight({workH: 300, paneW: 1044, aspect: 1720/720, pad: 16, transportH: 40, minTop: 190, maxRatio: 0.5})")
    assert tiny == 190


def test_clamp_split_keeps_value_within_bounds():
    assert run_js("T.clampSplit(500, 190, 800)") == 500
    assert run_js("T.clampSplit(100, 190, 800)") == 190
    assert run_js("T.clampSplit(900, 190, 800)") == 800
    assert run_js("T.clampSplit(500, 300, 200)") == 300  # 上限<下限でも壊れない


def test_timeline_geometry_fills_viewport_and_caps_clip_height():
    # 1440x900: タイムライン表示高 250、固定分 62 → 188 のレーン、クリップは上限 120
    g = run_js("T.timelineGeometry(250, 62, 1, 54, 8, 120)")
    assert g == {"lanesHeight": 188, "laneHeight": 188, "clipHeight": 120}
    # 3レーンなら各 122、クリップ 114
    g3 = run_js("T.timelineGeometry(430, 62, 3, 54, 8, 120)")
    assert g3["laneHeight"] == 122
    assert g3["clipHeight"] == 114
    assert g3["lanesHeight"] == 366
    # 狭いときは最小レーン高を確保してスクロールになる
    gmin = run_js("T.timelineGeometry(100, 62, 2, 54, 8, 120)")
    assert gmin["lanesHeight"] == 108
    assert gmin["clipHeight"] == 46


def test_format_helpers_for_ruler_and_playhead():
    assert run_js("T.formatRulerLabel(0)") == "0:00"
    assert run_js("T.formatRulerLabel(65.9)") == "1:05"
    assert run_js("T.formatRulerLabel(3661)") == "1:01:01"
    assert run_js("T.formatTime(75.5)") == "1:15.50"
    assert run_js("T.formatTime(0)") == "0:00.00"


# ---------------- 音声ファイル解決 ----------------

def _write_wav(path: Path, seconds: float, rate: int = 24000) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"\x00\x00" * int(seconds * rate))


def _expected_line_path(pf, project_dir: Path, script: dict, index: int) -> Path:
    """現在のテキスト＋TTS設定から期待される行 wav のパス（存在しなくても返す）。"""
    cfg = pf.lac.line_tts_cfg(script)
    assert cfg is not None
    speaker, instruct = pf.lac.line_audio_params(script)
    line = script["lines"][index]
    return Path(project_dir) / "lines" / pf.lac.line_wav_name(cfg, line, index, speaker=speaker, instruct=instruct)


def test_line_audio_path_finds_numbered_wav(tmp_path):
    pf = _load_project_files()
    _write_wav(tmp_path / "lines" / "001-aaaa.wav", 1.0)
    _write_wav(tmp_path / "lines" / "002-bbbb.wav", 1.0)
    assert pf.line_audio_path(tmp_path, 0).name == "001-aaaa.wav"
    assert pf.line_audio_path(tmp_path, 1).name == "002-bbbb.wav"


def test_line_audio_path_returns_none_when_missing_or_invalid(tmp_path):
    pf = _load_project_files()
    assert pf.line_audio_path(tmp_path, 0) is None  # lines/ が無い
    (tmp_path / "lines").mkdir()
    assert pf.line_audio_path(tmp_path, 0) is None
    assert pf.line_audio_path(tmp_path, -1) is None
    _write_wav(tmp_path / "lines" / "001-aaaa.wav", 1.0)
    assert pf.line_audio_path(tmp_path, 6) is None


def test_line_durations_reads_wav_length_and_falls_back_to_estimate(tmp_path):
    pf = _load_project_files()
    script = {"lines": [{"at": 0, "text": "あいうえお"}, {"at": 3, "text": "かきくけこ"}]}
    _write_wav(_expected_line_path(pf, tmp_path, script, 0), 2.5)
    durations = pf.line_durations(tmp_path, script)
    assert durations[0] == pytest.approx(2.5, abs=1e-3)
    assert durations[1] == pytest.approx(pf.estimate_duration("かきくけこ"))


def test_line_audio_path_prefers_newest_mtime_when_old_and_new_coexist(tmp_path):
    pf = _load_project_files()
    lines_dir = tmp_path / "lines"
    lines_dir.mkdir()
    old = lines_dir / "001-aaaa.wav"
    new = lines_dir / "001-zzzz.wav"
    _write_wav(old, 1.0)
    _write_wav(new, 2.5)
    os.utime(old, ns=(1_000_000_000, 1_000_000_000))
    os.utime(new, ns=(2_000_000_000, 2_000_000_000))
    # script 無しの互換参照: 名前順では old が先だが、mtime が新しい new を返す
    assert pf.line_audio_path(tmp_path, 0) == new
    # script ありの厳密参照: 現在のテキストの期待ハッシュと一致する wav だけを返す
    script = {"lines": [{"at": 0, "text": "新しい文面"}]}
    expected = _expected_line_path(pf, tmp_path, script, 0)
    _write_wav(expected, 2.5)
    assert pf.line_audio_path(tmp_path, 0, script) == expected
    assert pf.line_audio_ready(tmp_path, script) == [True]
    assert pf.line_durations(tmp_path, script)[0] == pytest.approx(2.5, abs=1e-3)


def test_line_audio_ready_detects_generated_wavs_per_line(tmp_path):
    pf = _load_project_files()
    script = {"lines": [{"at": 0, "text": "ある行"}, {"at": 3, "text": "ない行"}]}
    assert pf.line_audio_ready(tmp_path, script) == [False, False]
    (tmp_path / "lines").mkdir()
    _write_wav(_expected_line_path(pf, tmp_path, script, 0), 1.0)
    assert pf.line_audio_ready(tmp_path, script) == [True, False]


def test_line_audio_ignores_stale_wav_for_changed_text(tmp_path):
    """旧テキスト/旧TTS設定の wav が残っていても、今の台本の期待ハッシュと不一致なら未生成扱い。"""
    pf = _load_project_files()
    script = {"meta": {"tts": None}, "lines": [{"at": 0, "text": "新しいテキスト"}]}
    lines_dir = tmp_path / "lines"
    stale = lines_dir / "001-deadbeef.wav"
    _write_wav(stale, 2.5)
    assert pf.line_audio_path(tmp_path, 0, script) is None
    assert pf.line_audio_ready(tmp_path, script) == [False]
    assert pf.line_durations(tmp_path, script)[0] == pytest.approx(pf.estimate_duration("新しいテキスト"))
    assert pf.line_peaks(tmp_path, script, 8) == [[]]
    # 期待ハッシュの wav を追加すれば一致する（古い wav が残っていてもOK）
    good = _expected_line_path(pf, tmp_path, script, 0)
    _write_wav(good, 1.25)
    assert pf.line_audio_path(tmp_path, 0, script) == good
    assert pf.line_audio_ready(tmp_path, script) == [True]
    assert pf.line_durations(tmp_path, script)[0] == pytest.approx(1.25, abs=1e-3)


def test_line_audio_stale_after_tts_meta_change(tmp_path):
    pf = _load_project_files()
    tts_cfg = {"providerId": "irodori-openai", "model": "irodori-tts", "voice_mode": "id", "voice": "none"}
    old_script = {"meta": {"tts": {**tts_cfg, "style_caption": "ゆっくり"}}, "lines": [{"at": 0, "text": "同じ文面"}]}
    new_script = {"meta": {"tts": {**tts_cfg, "style_caption": "早口"}}, "lines": [{"at": 0, "text": "同じ文面"}]}
    # llm音声設定の解決には登録済みプロバイダが必要なので、登録簿を用意してから比較する
    import json as _json
    store = tmp_path / "tts.json"
    store.write_text(_json.dumps({"schema": 1, "revision": 1, "providers": {
        "irodori-openai": {"id": "irodori-openai", "kind": "irodori-openai", "name": "Irodori",
                           "base_url": "http://127.0.0.1:1", "model": "irodori-tts", "enabled": True}
    }}), encoding="utf-8")
    import os as _os
    old_env = _os.environ.get("CUTLINE_DATA_DIR")
    _os.environ["CUTLINE_DATA_DIR"] = str(tmp_path)
    try:
        assert pf.lac.line_tts_cfg(old_script) is not None
        assert pf.lac.line_tts_cfg(new_script) is not None
        old_path = _expected_line_path(pf, tmp_path, old_script, 0)
        new_path = _expected_line_path(pf, tmp_path, new_script, 0)
        assert old_path.name != new_path.name
        _write_wav(old_path, 2.0)
        assert pf.line_audio_ready(tmp_path, new_script) == [False], 'tts設定が変わったら旧hashのwavは一致しない'
        _write_wav(new_path, 1.0)
        assert pf.line_audio_ready(tmp_path, new_script) == [True]
    finally:
        if old_env is None:
            _os.environ.pop("CUTLINE_DATA_DIR", None)
        else:
            _os.environ["CUTLINE_DATA_DIR"] = old_env


def test_wav_peaks_normalizes_each_line_by_its_own_max(tmp_path):
    import struct
    pf = _load_project_files()
    path = tmp_path / "tone.wav"
    n = 2400
    # 前半は振幅 16384、後半は 4096（行内最大で正規化されるはず）
    frames = b"".join(
        struct.pack("<h", (16384 if i % 2 else -16384) if i < n // 2 else (4096 if i % 2 else -4096))
        for i in range(n)
    )
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(24000)
        w.writeframes(frames)
    peaks = pf.wav_peaks(path, 4)
    assert len(peaks) == 4
    assert peaks[0] == 1.0 and peaks[1] == 1.0
    assert peaks[2] == pytest.approx(0.25, abs=0.02)
    assert peaks[3] == pytest.approx(0.25, abs=0.02)


def test_wav_peaks_silent_file_gives_zeroes(tmp_path):
    pf = _load_project_files()
    path = tmp_path / "silence.wav"
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000); w.writeframes(b"\x00\x00" * 800)
    assert pf.wav_peaks(path, 4) == [0.0, 0.0, 0.0, 0.0]


def test_wav_peaks_returns_empty_for_missing_or_bad_file(tmp_path):
    pf = _load_project_files()
    assert pf.wav_peaks(tmp_path / "none.wav", 8) == []
    bad = tmp_path / "bad.wav"
    bad.write_bytes(b"not a wav")
    assert pf.wav_peaks(bad, 8) == []


def test_line_peaks_maps_each_line_and_misses_empty(tmp_path):
    pf = _load_project_files()
    script = {"lines": [{"at": 0, "text": "a"}, {"at": 1, "text": "b"}]}
    _write_wav(_expected_line_path(pf, tmp_path, script, 0), 0.5)
    peaks = pf.line_peaks(tmp_path, script, 8)
    assert len(peaks) == 2
    assert len(peaks[0]) == 8
    assert peaks[1] == []


def test_estimate_duration_has_floor_of_08_seconds():
    pf = _load_project_files()
    assert pf.estimate_duration("") == 0.8
    assert pf.estimate_duration("x" * 10) == pytest.approx(3.47)
