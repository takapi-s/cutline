"""長尺（横動画）向けのTTS雑談を載せる。

台本JSON（at/text）を読み、Qwen3-TTSで各行を音声化してから
元録画の上に配置し、ゲーム音とミックスする。映像は再エンコードしない
（--burn を付けたときだけ字幕焼き込みのため再エンコードする）。

台本は「録画から取れていない出来事を断定しない」前提で書く。
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
import wave
from pathlib import Path

import audio_settings
import subtitle_style
import tts as tts_registry

TTS_URL = os.environ.get("CUTLINE_QWEN_TTS_URL") or "http://127.0.0.1:8140/v1/tts"
SR = 24000  # Qwen3-TTS の出力は 24kHz/mono/pcm_s16le


def tts(text: str, *, speaker: str, instruct: str | None,
        timeout: int = 150, retries: int = 3) -> bytes:
    """1行を音声化する。固着したサーバーで無限に待たないよう短いtimeoutで再試行する。"""
    last: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            return _tts_once(text, speaker=speaker, instruct=instruct, timeout=timeout)
        except Exception as exc:  # ネットワーク断もサーバー固着も同じ扱い
            last = exc
            print(f"    tts retry {attempt}/{retries}: {type(exc).__name__}", flush=True)
            time.sleep(3 * attempt)
    raise RuntimeError(f"TTS failed after {retries} attempts: {last}")


def _tts_once(text: str, *, speaker: str, instruct: str | None, timeout: int) -> bytes:
    body = {
        "text": text,
        "language": "Japanese",
        "speaker": speaker,
        "non_streaming_mode": True,
    }
    if instruct:
        body["instruct"] = instruct
    req = urllib.request.Request(
        TTS_URL, data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    return base64.b64decode(payload["audio"])


def wav_seconds(raw: bytes, path: Path) -> float:
    path.write_bytes(raw)
    with wave.open(str(path), "rb") as w:
        return w.getnframes() / w.getframerate()


def prune_stale_line_audio(lines_dir: Path, index: int, keep: Path) -> list[Path]:
    """同 index の行音声 wav を keep の1本だけにする（旧テキスト/旧 voice の古い wav を削除）。

    テキスト・voice 設定を変えて再レンダーすると、ハッシュ違いのファイルが同 index に
    併存し得る。古いファイルが残っても line_audio_path は最新 mtime を返すが、
    キャッシュを増やさず一意にするため、新 wav を書いた側で他の同 index を片付ける。
    """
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


def configured_tts(text: str, cfg: dict, *, timeout: int = 150, retries: int = 3) -> bytes:
    """プロバイダ設定（meta.tts / 旧 Qwen 互換）で 1 行を音声化する。"""
    last: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            return tts_registry.synthesize(cfg["provider"], cfg["tts"], text, timeout=timeout)
        except tts_registry.TtsError as exc:
            last = exc
            if exc.state in ("unauthorized", "invalid_config", "unsupported", "bad_response"):
                break
            print(f"    tts retry {attempt}/{retries}: {exc.state}", flush=True)
            time.sleep(3 * attempt)
        except Exception as exc:  # noqa: BLE001
            last = exc
            print(f"    tts retry {attempt}/{retries}: {type(exc).__name__}", flush=True)
            time.sleep(3 * attempt)
    raise RuntimeError(f"TTS failed after {retries} attempts: {last}")


def line_cache_key(cfg: dict, text: str, speaker: str | None = None,
                   instruct: str | None = None) -> str:
    """行音声キャッシュのキー。

    - 旧台本（meta.tts なし）は従来式 speaker|instruct|text（既存キャッシュ互換）。
    - meta.tts ありは provider/設定リビジョン/モデル/声（ID・キャプション・参照音声）/速度/形式を含む digest + text。
    """
    if cfg.get("cache_legacy"):
        sp = speaker if speaker is not None else (cfg.get("tts") or {}).get("voice", "Ono_Anna")
        ins = instruct if instruct is not None else ((cfg.get("tts") or {}).get("instruct") or None)
        return hashlib.sha1(f"{sp}|{ins}|{text}".encode("utf-8")).hexdigest()[:16]
    return hashlib.sha1(f"{cfg['digest']}|{text}".encode("utf-8")).hexdigest()[:16]


def build_voice_track(lines: list[dict], out: Path, *, speaker: str,
                      instruct: str | None, tmpdir: Path,
                      tts_cfg: dict | None = None) -> list[dict]:
    """各行を音声化して、無音トラックの上に at 秒で置いていく。

    tts_cfg（tts.resolve_for_script の戻り値）があればプロバイダアダプタで合成する。
    """
    cfg = tts_cfg or tts_registry.resolve_for_script({"voice": speaker, "instruct": instruct})
    legacy = bool(cfg.get("cache_legacy"))
    total = max(l["at"] for l in lines) + 30
    cache = out.parent / "lines"
    cache.mkdir(parents=True, exist_ok=True)
    rendered: list[dict] = []
    failures = 0
    for i, line in enumerate(lines, 1):
        key = line_cache_key(cfg, line["text"], speaker=speaker, instruct=instruct)
        p = cache / f"{i:03d}-{key}.wav"
        if p.is_file():
            dur = wav_seconds(p.read_bytes(), p)
            prune_stale_line_audio(cache, i, p)
            print(f"  [{i:02d}/{len(lines)}] {dur:5.2f}s  (cache) {line['text'][:30]}", flush=True)
        else:
            try:
                if legacy:
                    raw = tts(line["text"], speaker=speaker, instruct=instruct)
                else:
                    raw = configured_tts(line["text"], cfg)
            except RuntimeError as exc:
                failures += 1
                print(f"  [{i:02d}/{len(lines)}] SKIP {exc}", flush=True)
                if failures >= 2:
                    if legacy:
                        msg = (
                            "TTSが連続で応答しません。qwen3-tts サービスを再起動してから再実行してください"
                            "（この実行ぶんの生成済み音声は lines/ に残るので、再実行時は自動で再利用されます）。"
                        )
                    else:
                        msg = (
                            f"音声プロバイダ（{cfg.get('label') or cfg['provider'].get('id')}）が連続で応答しません。"
                            "接続先とサーバーの起動状態を確認してから再実行してください"
                            "（この実行ぶんの生成済み音声は lines/ に残るので、再実行時は自動で再利用されます）。"
                        )
                    raise SystemExit(msg)
                continue
            failures = 0
            dur = wav_seconds(raw, p)
            prune_stale_line_audio(cache, i, p)
            print(f"  [{i:02d}/{len(lines)}] {dur:5.2f}s  {line['text'][:34]}", flush=True)
        rendered.append({**line, "wav": p, "dur": dur})
    total = max(r["at"] + r["dur"] for r in rendered) + 5
    with wave.open(str(out), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        buf = bytearray(int(total * SR) * 2)
        for r in rendered:
            with wave.open(str(r["wav"]), "rb") as src:
                if (src.getnchannels(), src.getframerate(), src.getsampwidth()) != (1, SR, 2):
                    raise SystemExit(f"unexpected wav format: {src.getparams()}")
                data = src.readframes(src.getnframes())
            off = int(r["at"] * SR) * 2
            buf[off:off + len(data)] = data
        w.writeframes(bytes(buf))
    return rendered


def peak_normalize(path: Path, target_dbfs: float = -3.0) -> float:
    """音声トラック全体をピーク基準で持ち上げる。

    loudnorm は無音区間を含む統合ラウドネスを見るため、台本のように
    発話と無音が混在する素材だと発話が逆に小さくなる。ピーク基準で揃える。
    """
    with wave.open(str(path), "rb") as w:
        params = w.getparams()
        data = w.readframes(w.getnframes())
    samples = memoryview(data).cast("h")
    peak = max((abs(s) for s in samples), default=0)
    if peak == 0:
        return 0.0
    target = int(32767 * (10 ** (target_dbfs / 20.0)))
    gain = target / peak
    out = bytearray(len(data))
    mv = memoryview(out).cast("h")
    for i, s in enumerate(samples):
        v = int(s * gain)
        mv[i] = 32767 if v > 32767 else (-32768 if v < -32768 else v)
    with wave.open(str(path), "wb") as w:
        w.setparams(params)
        w.writeframes(bytes(out))
    return 20 * (gain and __import__("math").log10(gain))


def probe_size(path: Path) -> tuple[int, int]:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0",
                        "-show_entries", "stream=width,height", "-of", "csv=p=0", str(path)],
                       capture_output=True, text=True, timeout=120)
    try:
        w, h = (int(x) for x in r.stdout.strip().split(",")[:2])
        return w, h
    except Exception:
        return 1920, 1080


def probe_wav_seconds(lines_dir: Path, line: dict, index: int, preferred_key: str | None = None) -> float:
    """lines/ キャッシュから、その行の実際の音声長を返す（無ければ文字数から推定）"""
    cands: list[Path] = []
    if preferred_key:
        direct = lines_dir / f"{index:03d}-{preferred_key}.wav"
        if direct.is_file():
            cands.append(direct)
    cands.extend(sorted(lines_dir.glob(f"{index:03d}-*.wav"),
                        key=lambda p: (p.stat().st_mtime_ns if p.exists() else -1, p.name), reverse=True))
    for cand in cands:
        try:
            with wave.open(str(cand), "rb") as w:
                return w.getnframes() / w.getframerate()
        except Exception:
            continue
    return max(0.8, len(line["text"]) * 0.347)


def write_srt(rendered: list[dict], out: Path) -> None:
    def ts(t: float) -> str:
        h, rem = divmod(t, 3600)
        m, s = divmod(rem, 60)
        return f"{int(h):02d}:{int(m):02d}:{s:06.3f}".replace(".", ",")
    rows = []
    for i, r in enumerate(rendered, 1):
        rows.append(f"{i}\n{ts(r['at'])} --> {ts(r['at'] + r['dur'])}\n{r['text']}\n")
    out.write_text("\n".join(rows), encoding="utf-8")


def probe_duration(path: Path) -> float:
    """動画・音声の長さ（秒）。取れなければ 0。"""
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                        "-of", "csv=p=0", str(path)],
                       capture_output=True, text=True, timeout=120)
    try:
        return float(r.stdout.strip().splitlines()[0])
    except Exception:
        return 0.0


def mix(source: Path, voice: Path, out: Path, *, audio: dict,
        burn: Path | None, start: float, length: float | None, duration: float) -> None:
    vf = []
    if burn:
        vf.append(f"subtitles={subtitle_style.ffmpeg_filter_path(burn)}")
    cmd = ["ffmpeg", "-hide_banner", "-y", "-ss", str(start)]
    if length:
        cmd += ["-t", str(length)]
    cmd += ["-i", str(source), "-i", str(voice)] + audio_settings.bgm_input_args(audio)
    cmd += ["-filter_complex", audio_settings.build_filter_complex(audio, duration),
            "-map", "0:v:0", "-map", "[a]"]
    if vf:
        cmd += ["-vf", ",".join(vf), "-c:v", "libx264", "-preset", "veryfast",
                "-crf", "20", "-pix_fmt", "yuv420p"]
    else:
        cmd += ["-c:v", "copy"]
    cmd += ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(out)]
    print("  ffmpeg:", " ".join(cmd[4:12]), "...", flush=True)
    subprocess.run(cmd, check=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("source", type=Path)
    ap.add_argument("script_path", type=Path)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--outdir", type=Path, default=None, help="voice/srt の出力先")
    ap.add_argument("--start", type=float, default=0.0)
    ap.add_argument("--length", type=float, default=None)
    ap.add_argument("--game-volume", type=float, default=None, help="ゲーム音の音量（既定: meta.audio か 0.30）")
    ap.add_argument("--voice-db", type=float, default=None, help="ナレーションの音量（dB、既定0）")
    ap.add_argument("--ducking", dest="ducking", action="store_true", default=None, help="自動ダッキング（既定ON）")
    ap.add_argument("--no-ducking", dest="ducking", action="store_false", help="自動ダッキングをOFF")
    ap.add_argument("--bgm", default=None, help="BGMファイル（空文字でBGMなし）")
    ap.add_argument("--bgm-volume", type=float, default=None, help="BGM音量（既定0.15）")
    ap.add_argument("--bgm-loop", dest="bgm_loop", action="store_true", default=None, help="BGMをループ（既定ON）")
    ap.add_argument("--no-bgm-loop", dest="bgm_loop", action="store_false", help="BGMをループしない")
    ap.add_argument("--bgm-fade-in", type=float, default=None, help="BGMフェードイン秒（既定1.5）")
    ap.add_argument("--bgm-fade-out", type=float, default=None, help="BGMフェードアウト秒（既定1.5）")
    ap.add_argument("--speaker", default=None)
    ap.add_argument("--instruct", default=None)
    ap.add_argument("--burn", action="store_true")
    ap.add_argument("--mix-only", action="store_true", help="voice.wav と srt を再利用してミックスだけやり直す")
    args = ap.parse_args()

    spec = json.loads(args.script_path.read_text(encoding="utf-8"))
    meta = spec.get("meta", {})
    lines = spec["lines"]
    speaker = args.speaker or meta.get("voice") or "Ono_Anna"
    instruct = args.instruct if args.instruct is not None else meta.get("instruct")
    # 声設定をレンダー開始時に確定する（meta.tts が無ければ旧 Qwen 互換。無効・消失なら明示エラーで停止）
    try:
        tts_cfg = tts_registry.resolve_for_script(
            meta if meta.get("tts") is not None else {"voice": speaker, "instruct": instruct}
        )
    except tts_registry.TtsConfigError as exc:
        raise SystemExit(f"音声設定エラー: {exc}")

    outdir = args.outdir or args.out.parent
    outdir.mkdir(parents=True, exist_ok=True)
    voice = outdir / "voice.wav"
    srt = outdir / "commentary.srt"
    voice_meta_path = outdir / "voice.meta.json"

    def _lines_digest(cfg_digest: str) -> str:
        h = hashlib.sha256(cfg_digest.encode("utf-8"))
        for l in lines:
            h.update(json.dumps({"at": l.get("at"), "text": l.get("text")}, ensure_ascii=False, sort_keys=True).encode("utf-8"))
        return h.hexdigest()

    want_signature = _lines_digest(tts_cfg["digest"])
    cached_meta: dict = {}
    if voice_meta_path.is_file():
        try:
            cached_meta = json.loads(voice_meta_path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            cached_meta = {}
    meta_matches = isinstance(cached_meta, dict) and cached_meta.get("signature") == want_signature
    # 旧台本で voice.meta.json が無い既存プロジェクトは従来どおり再利用（互換）。
    can_reuse = voice.is_file() and (meta_matches or (not voice_meta_path.is_file() and bool(tts_cfg.get("cache_legacy"))))
    if args.mix_only and can_reuse:
        print(f"mix-only: {voice} を再利用", flush=True)
    else:
        if args.mix_only and not can_reuse:
            print("mix-only: 声設定または台本が変わったため音声を再生成します", flush=True)
        with tempfile.TemporaryDirectory() as td:
            rendered = build_voice_track(lines, voice, speaker=speaker,
                                        instruct=instruct, tmpdir=Path(td), tts_cfg=tts_cfg)
        write_srt(rendered, srt)
        try:
            voice_meta_path.write_text(json.dumps({
                "signature": want_signature,
                "config_digest": tts_cfg["digest"],
                "providerId": tts_cfg["provider"].get("id"),
                "settingsRevision": int(tts_registry.load_store().get("revision") or 0),
            }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        except OSError:
            pass
        print(f"voice: {voice}  srt: {srt}", flush=True)

    gain = peak_normalize(voice)
    print(f"peak normalize: {gain:+.1f} dB", flush=True)

    # 字幕は位置を持つASSで焼く（台本の pos/size/color を反映）
    style = subtitle_style.Style.from_meta(meta)
    width, height = probe_size(args.source)
    ass = outdir / "commentary.ass"
    ass_lines = [
        {**line,
         "dur": probe_wav_seconds(
             outdir / "lines", line, i + 1,
             line_cache_key(tts_cfg, line["text"], speaker=speaker, instruct=instruct),
         )}
        for i, line in enumerate(lines)
    ]
    subtitle_style.write_ass(ass_lines, ass, style=style, width=width, height=height)
    placed = sum(1 for l in lines if (l.get("pos") or {}).get("y") is not None)
    print(f"台本 {len(lines)}行 / 位置指定 {placed}行 / ASS {ass.name} ({width}x{height})", flush=True)

    overrides = {
        "voice_db": args.voice_db,
        "game_volume": args.game_volume,
        "ducking": args.ducking,
        "bgm": {"path": args.bgm} if args.bgm is not None else None,
        "bgm_volume": args.bgm_volume,
        "bgm_loop": args.bgm_loop,
        "bgm_fade_in": args.bgm_fade_in,
        "bgm_fade_out": args.bgm_fade_out,
    }
    audio = audio_settings.resolve_audio(meta, overrides)
    if audio["bgm"]["path"] and not Path(audio["bgm"]["path"]).is_file():
        raise SystemExit(f"BGMファイルが見つかりません: {audio['bgm']['path']}")
    total = probe_duration(args.source)
    duration = args.length if args.length else max(0.05, total - args.start)
    bgm_desc = (f"{Path(audio['bgm']['path']).name} vol {audio['bgm']['volume']:g} "
                f"loop={'on' if audio['bgm']['loop'] else 'off'} "
                f"fade {audio['bgm']['fade_in']:g}/{audio['bgm']['fade_out']:g}s") if audio["bgm"]["path"] else "none"
    print(f"audio: voice {audio['voice_db']:g}dB / game {audio['game_volume']:g} / "
          f"ducking {'on' if audio['ducking'] else 'off'} / bgm {bgm_desc} / {duration:.2f}s", flush=True)

    mix(args.source, voice, args.out, audio=audio,
        burn=(ass if args.burn else None), start=args.start, length=args.length, duration=duration)
    print(f"done: {args.out} ({args.out.stat().st_size/1024/1024:.1f} MiB)", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
