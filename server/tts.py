"""Cutline の TTS（音声合成）プロバイダ登録簿とアダプタ。

設計:
- TTS モデルは同梱しない。HTTP 接続先（プロバイダ設定）を ``tts.json`` に保存し、
  台本ごとに使う声は台本 JSON の ``meta.tts`` に保存する。
- 秘密値（API キー本体）は保存・応答・ログに出さない。認証は「環境変数名」だけを保存し、
  リクエスト時に ``os.environ`` から読む。
- プロバイダ種類: irodori-openai / qwen3tts / openai（voicevox は今後対応予定・保存不可）。
- ``make_longform.py`` と ``app.py`` の双方から使う。
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import math
import os
import re
import socket
import struct
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import wave
from pathlib import Path

SCHEMA_VERSION = 1
TTS_SR = 24000
LEGACY_QWEN_URL = os.environ.get("CUTLINE_QWEN_TTS_URL") or "http://127.0.0.1:8140/v1/tts"
PREVIEW_TEXT = "これは音声の試聴です。"
TEST_TIMEOUT = float(os.environ.get("CUTLINE_TTS_TEST_TIMEOUT") or 5.0)
SYNTH_TIMEOUT = float(os.environ.get("CUTLINE_TTS_SYNTH_TIMEOUT") or 150.0)
PREVIEW_TIMEOUT = float(os.environ.get("CUTLINE_TTS_PREVIEW_TIMEOUT") or 60.0)

_MSG_UNAUTHORIZED = "認証に失敗しました。環境変数名とサーバー側のキーを確認してください"
_MSG_UNREACHABLE = "接続できません。URLとサーバーの起動状態を確認してください"
_MSG_TIMEOUT = "接続がタイムアウトしました"
_MSG_OK_TEST = "接続OK・合成未確認"


def data_dir() -> Path:
    return Path(os.environ.get("CUTLINE_DATA_DIR") or (Path.home() / ".hermes" / "cutline")).expanduser()


def store_path() -> Path:
    return data_dir() / "tts.json"


# 固定プロバイダ ID とテンプレート（id == kind）
TEMPLATES: dict[str, dict] = {
    "irodori-openai": {
        "id": "irodori-openai",
        "kind": "irodori-openai",
        "name": "Irodori-TTS",
        "base_url": "http://127.0.0.1:8088",
        "model": "irodori-tts",
        "api_key_env": "",
        "enabled": True,
        "coming_soon": False,
    },
    "qwen3tts": {
        "id": "qwen3tts",
        "kind": "qwen3tts",
        "name": "Qwen3-TTS（ローカル）",
        "base_url": "http://127.0.0.1:8140/v1/tts",
        "model": "",
        "api_key_env": "",
        "enabled": True,
        "coming_soon": False,
    },
    "openai": {
        "id": "openai",
        "kind": "openai",
        "name": "OpenAI互換カスタム",
        "base_url": "http://127.0.0.1:8000/v1",
        "model": "tts-1",
        "api_key_env": "",
        "enabled": True,
        "coming_soon": False,
    },
    "voicevox": {
        "id": "voicevox",
        "kind": "voicevox",
        "name": "VOICEVOX",
        "base_url": "",
        "model": "",
        "api_key_env": "",
        "enabled": False,
        "coming_soon": True,
    },
}
ORDER = ["irodori-openai", "qwen3tts", "openai", "voicevox"]
ALLOWED_IDS = ("irodori-openai", "qwen3tts", "openai")


class TtsError(Exception):
    def __init__(self, state: str, message: str, http_status: int | None = None, detail: str = ""):
        super().__init__(message)
        self.state = state
        self.message = message
        self.http_status = http_status
        self.detail = detail

    def as_dict(self) -> dict:
        out = {"ok": False, "state": self.state, "message": self.message}
        if self.http_status is not None:
            out["http_status"] = self.http_status
        if self.detail:
            out["detail"] = self.detail[:300]
        return out


class TtsConfigError(Exception):
    pass


# ---------------------------------------------------------------- store


def _atomic_write_json(path: Path, obj: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp, path)
    finally:
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except OSError:
            pass


def load_store(path: Path | None = None) -> dict:
    p = path or store_path()
    doc = {"schema": SCHEMA_VERSION, "revision": 0, "providers": {}}
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            if isinstance(raw.get("revision"), int):
                doc["revision"] = raw["revision"]
            provs = raw.get("providers")
            if isinstance(provs, dict):
                doc["providers"] = {k: v for k, v in provs.items() if k in ALLOWED_IDS and isinstance(v, dict)}
            elif isinstance(provs, list):
                doc["providers"] = {v["id"]: v for v in provs if isinstance(v, dict) and v.get("id") in ALLOWED_IDS}
    except (OSError, ValueError):
        pass
    return doc


def _clean_base_url(url: str) -> str:
    s = str(url or "").strip()
    if not s:
        raise ValueError("ベースURLを入力してください")
    if any(ord(c) < 32 or ord(c) == 127 for c in s):
        raise ValueError("ベースURLに制御文字は使えません")
    try:
        u = urllib.parse.urlsplit(s)
    except ValueError:
        raise ValueError("ベースURLの形式が不正です") from None
    if u.scheme not in ("http", "https") or not u.hostname:
        raise ValueError("ベースURLは http:// または https:// で始まる URL を指定してください")
    if u.username or u.password:
        raise ValueError("ベースURLにユーザー名・パスワードを含めないでください（認証は環境変数名で指定）")
    return s.rstrip("/")


def _validate_env_name(name: str) -> str:
    s = str(name or "").strip()
    if not s:
        return ""
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", s):
        raise ValueError("認証用の環境変数名は英字/数字/アンダースコアで指定してください（APIキー本体は入力しません）")
    return s


def _clean_ref_wav(path: str) -> str:
    s = str(path or "").strip()
    if not s:
        return ""
    if any(ord(c) < 32 or ord(c) == 127 for c in s) or "\x00" in s:
        raise ValueError("参照音声パスに制御文字は使えません")
    if ".." in re.split(r"[\\/]+", s):
        raise ValueError("参照音声パスに '..' は使えません")
    if not (s.startswith("/") or re.match(r"^[A-Za-z]:[\\/]", s)):
        raise ValueError("参照音声はサーバーから見える絶対パスで指定してください")
    roots = os.environ.get("CUTLINE_TTS_REF_ROOTS")
    if roots:
        allowed = [Path(r).expanduser().resolve() for r in roots.split(os.pathsep) if r]
        try:
            rp = Path(s).expanduser().resolve()
        except OSError:
            raise ValueError("参照音声パスの解決に失敗しました") from None
        if not any(str(rp) == str(r) or str(rp).startswith(str(r) + os.sep) for r in allowed):
            raise ValueError("参照音声パスが許可されたディレクトリの外です")
    if len(s) > 1000:
        raise ValueError("参照音声パスが長すぎます")
    return s


def sanitize_provider(raw: dict, *, require_id: bool = True) -> dict:
    """入力プロバイダ設定を検証して正規化する（秘密値は扱わない）。"""
    if not isinstance(raw, dict):
        raise ValueError("プロバイダ設定が不正です")
    pid = str(raw.get("id") or raw.get("kind") or "").strip()
    if not pid:
        raise ValueError("プロバイダIDが必要です")
    if pid == "voicevox":
        raise ValueError("VOICEVOX は今後対応予定のため選択・保存できません")
    if pid not in ALLOWED_IDS:
        raise ValueError(f"不明なプロバイダIDです: {pid}")
    tpl = TEMPLATES[pid]
    kind = str(raw.get("kind") or tpl["kind"]).strip()
    if kind != tpl["kind"]:
        raise ValueError("プロバイダの種類とIDが一致しません")
    name = str(raw.get("name") or tpl["name"]).strip()
    if not name:
        name = tpl["name"]
    if any(ord(c) < 32 for c in name):
        raise ValueError("表示名に制御文字は使えません")
    name = name[:80]
    base_url = _clean_base_url(raw.get("base_url", tpl["base_url"]))
    api_key_env = _validate_env_name(raw.get("api_key_env", ""))
    if pid == "qwen3tts":
        model = ""
    else:
        model = str(raw.get("model") if raw.get("model") is not None else tpl["model"]).strip()[:120]
        if not model:
            raise ValueError("モデル名を入力してください")
    enabled = raw.get("enabled")
    enabled = True if enabled is None else bool(enabled)
    return {
        "id": pid,
        "kind": kind,
        "name": name,
        "base_url": base_url,
        "model": model,
        "api_key_env": api_key_env,
        "enabled": enabled,
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }


def _public_provider(pid: str, saved: dict | None) -> dict:
    tpl = TEMPLATES[pid]
    if saved:
        return {
            "id": pid,
            "kind": tpl["kind"],
            "name": saved.get("name") or tpl["name"],
            "base_url": saved.get("base_url") or tpl["base_url"],
            "model": saved.get("model") or "",
            "api_key_env": saved.get("api_key_env") or "",
            "api_key_env_set": bool(saved.get("api_key_env") and os.environ.get(str(saved.get("api_key_env") or ""))),
            "enabled": bool(saved.get("enabled", True)),
            "configured": True,
            "coming_soon": bool(tpl["coming_soon"]),
            "updated_at": saved.get("updated_at") or "",
        }
    return {
        "id": pid,
        "kind": tpl["kind"],
        "name": tpl["name"],
        "base_url": tpl["base_url"],
        "model": tpl["model"],
        "api_key_env": "",
        "api_key_env_set": False,
        "enabled": False if tpl["coming_soon"] else bool(tpl["enabled"]),
        "configured": False,
        "coming_soon": bool(tpl["coming_soon"]),
        "updated_at": "",
    }


def list_providers(path: Path | None = None) -> dict:
    doc = load_store(path)
    return {
        "ok": True,
        "schema": SCHEMA_VERSION,
        "revision": doc["revision"],
        "providers": [_public_provider(pid, doc["providers"].get(pid)) for pid in ORDER],
    }


def save_providers(payload: dict, path: Path | None = None) -> dict:
    """プロバイダ設定を保存する。``{providers:[...]}`` または単一 ``{id,...}`` / ``{provider:{...}}`` を受ける。"""
    if not isinstance(payload, dict):
        raise ValueError("リクエスト形式が不正です")
    doc = load_store(path)
    saved = dict(doc["providers"])
    items: list[dict] = []
    if isinstance(payload.get("providers"), list):
        items = payload["providers"]
    elif isinstance(payload.get("provider"), dict):
        items = [payload["provider"]]
    elif payload.get("id") or payload.get("kind"):
        items = [payload]
    else:
        raise ValueError("providers が必要です")
    touched = False
    for raw in items:
        cfg = sanitize_provider(raw)
        saved[cfg["id"]] = cfg
        touched = True
    if not touched:
        raise ValueError("保存するプロバイダがありません")
    out = {"schema": SCHEMA_VERSION, "revision": int(doc.get("revision") or 0) + 1, "providers": saved}
    _atomic_write_json(path or store_path(), out)
    return {
        "ok": True,
        "schema": SCHEMA_VERSION,
        "revision": out["revision"],
        "providers": [_public_provider(pid, saved.get(pid)) for pid in ORDER],
    }


# ---------------------------------------------------------------- HTTP helpers


def _auth_headers(provider: dict) -> dict[str, str]:
    headers = {"Content-Type": "application/json"}
    env_name = str(provider.get("api_key_env") or "").strip()
    if env_name:
        token = os.environ.get(env_name, "")
        if token:
            headers["Authorization"] = f"Bearer {token}"
    return headers


def _classify_http_error(code: int, body: str = "") -> TtsError:
    if code in (401, 403):
        return TtsError("unauthorized", _MSG_UNAUTHORIZED, http_status=code, detail=body)
    if code >= 500:
        return TtsError("server_error", f"サーバーエラー (HTTP {code})", http_status=code, detail=body)
    return TtsError("server_error", f"サーバーエラー (HTTP {code})", http_status=code, detail=body)


def _open(req: urllib.request.Request, timeout: float) -> tuple[int, dict, bytes]:
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as exc:
        body = b""
        try:
            body = exc.read()
        except Exception:  # noqa: BLE001
            pass
        code = int(exc.code)
        raise _classify_http_error(code, body.decode("utf-8", "replace")[:500]) from None
    except (socket.timeout, TimeoutError):
        raise TtsError("timeout", _MSG_TIMEOUT) from None
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", None)
        if isinstance(reason, (socket.timeout, TimeoutError)):
            raise TtsError("timeout", _MSG_TIMEOUT) from None
        raise TtsError("unreachable", _MSG_UNREACHABLE, detail=str(reason)) from None
    except ValueError as exc:
        raise TtsError("invalid_config", f"接続先URLが不正です: {exc}") from None
    except OSError as exc:
        raise TtsError("unreachable", _MSG_UNREACHABLE, detail=str(exc)) from None


def _speech_url(base_url: str) -> str:
    b = str(base_url or "").rstrip("/")
    if b.endswith("/audio/speech"):
        return b
    if b.endswith("/v1"):
        return b + "/audio/speech"
    return b + "/v1/audio/speech"


def _voices_url(base_url: str) -> str:
    b = str(base_url or "").rstrip("/")
    if b.endswith("/voices"):
        return b
    if b.endswith("/v1"):
        return b + "/voices"
    return b + "/v1/voices"


# ---------------------------------------------------------------- adapters


def _synthesize_qwen3(provider: dict, tts: dict, text: str, timeout: float) -> bytes:
    body = {
        "text": text,
        "language": "Japanese",
        "speaker": str(tts.get("voice") or "Ono_Anna"),
        "non_streaming_mode": True,
    }
    instruct = str(tts.get("instruct") or "").strip()
    if instruct:
        body["instruct"] = instruct
    endpoint = str(provider.get("base_url") or LEGACY_QWEN_URL).strip()
    req = urllib.request.Request(
        endpoint,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers=_auth_headers(provider),
        method="POST",
    )
    _status, _headers, raw = _open(req, timeout)
    try:
        payload = json.loads(raw.decode("utf-8"))
        audio = base64.b64decode(payload["audio"])
    except Exception:  # noqa: BLE001
        raise TtsError("bad_response", "音声プロバイダの応答を解釈できません（audio がありません）") from None
    return audio


def _openai_body(provider: dict, tts: dict, text: str, kind: str) -> dict:
    mode = str(tts.get("voice_mode") or "id")
    voice = str(tts.get("voice") or "")
    if kind == "irodori-openai":
        if mode == "caption":
            voice = "none"
        elif mode == "ref":
            voice = voice or "none"
        else:
            voice = voice or "none"
        body: dict = {
            "model": str(tts.get("model") or provider.get("model") or "irodori-tts"),
            "input": text,
            "voice": voice,
            "response_format": "wav",
            "irodori": {},
        }
        try:
            speed = float(str(tts.get("speed") if tts.get("speed") is not None else 1.0))
        except (TypeError, ValueError):
            speed = 1.0
        if math.isfinite(speed) and abs(speed - 1.0) > 1e-9:
            body["speed"] = speed
        iro: dict = {}
        if mode == "caption":
            iro["voice_caption"] = str(tts.get("voice_caption") or "")
        if str(tts.get("style_caption") or "").strip():
            iro["style_caption"] = str(tts.get("style_caption")).strip()
        if mode == "ref" and str(tts.get("ref_wav") or "").strip():
            iro["ref_wav"] = str(tts.get("ref_wav")).strip()
        if iro:
            body["irodori"] = iro
        return body
    # openai 互換カスタム
    body = {
        "model": str(tts.get("model") or provider.get("model") or "tts-1"),
        "input": text,
        "voice": voice or "alloy",
        "response_format": "wav",
    }
    if tts.get("speed") is not None:
        try:
            speed = float(str(tts.get("speed")))
            if math.isfinite(speed) and abs(speed - 1.0) > 1e-9:
                body["speed"] = speed
        except (TypeError, ValueError):
            pass
    return body


def _synthesize_openai_like(provider: dict, tts: dict, text: str, timeout: float, kind: str) -> bytes:
    body = _openai_body(provider, tts, text, kind)
    req = urllib.request.Request(
        _speech_url(str(provider.get("base_url") or "")),
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers=_auth_headers(provider),
        method="POST",
    )
    _status, headers, raw = _open(req, timeout)
    ctype = ""
    for k, v in headers.items():
        if k.lower() == "content-type":
            ctype = str(v).lower()
            break
    if not raw:
        raise TtsError("bad_response", "音声プロバイダから空の応答が返りました")
    if "json" in ctype or raw.lstrip()[:1] in (b"{", b"["):
        try:
            payload = json.loads(raw.decode("utf-8"))
            if isinstance(payload, dict) and isinstance(payload.get("audio"), str):
                return base64.b64decode(payload["audio"])
        except Exception:  # noqa: BLE001
            pass
        raise TtsError("bad_response", "音声プロバイダの応答を解釈できません")
    return raw


def _normalize_wav(raw: bytes) -> bytes:
    """WAV を 24kHz mono PCM16 に正規化する（既にそうならそのまま）。"""
    if len(raw) < 12:
        raise TtsError("bad_response", "音声プロバイダの応答が WAV ではありません")
    if raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        # OpenAI 系で mp3 が返る設定は今回 wav 固定のため非対応
        raise TtsError("bad_response", "音声プロバイダの応答が WAV ではありません（response_format=wav が必要です）")
    try:
        with wave.open(io.BytesIO(raw), "rb") as w:
            ch, width, rate, nframes = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
            frames = w.readframes(nframes)
    except Exception:  # noqa: BLE001
        raise TtsError("bad_response", "音声プロバイダの WAV を読めませんでした") from None
    if ch == 1 and width == 2 and rate == TTS_SR:
        return raw
    # サンプル列に展開（-1..1 の float）
    if width == 1:
        samples = [(b - 128) / 128.0 for b in frames]
        step = ch
    elif width == 2:
        vals = struct.unpack("<" + "h" * (len(frames) // 2), frames[: (len(frames) // 2) * 2])
        samples = [v / 32768.0 for v in vals]
        step = ch
    elif width == 3:
        samples = []
        for i in range(0, len(frames) - 2, 3):
            v = int.from_bytes(frames[i : i + 3], "little", signed=True)
            samples.append(v / 8388608.0)
        step = ch
    elif width == 4:
        vals = struct.unpack("<" + "i" * (len(frames) // 4), frames[: (len(frames) // 4) * 4])
        samples = [v / 2147483648.0 for v in vals]
        step = ch
    else:
        raise TtsError("bad_response", "音声プロバイダの WAV サンプル形式に対応していません")
    if ch > 1:
        mono = []
        for i in range(0, len(samples) - ch + 1, ch):
            mono.append(sum(samples[i : i + ch]) / ch)
        samples = mono
    # 線形補間で 24kHz にリサンプル
    if rate != TTS_SR and samples:
        ratio = TTS_SR / float(rate)
        out_len = max(1, int(round(len(samples) * ratio)))
        out = []
        last = len(samples) - 1
        for i in range(out_len):
            pos = i / ratio
            a = int(pos)
            frac = pos - a
            if a >= last:
                out.append(samples[-1])
            else:
                out.append(samples[a] * (1.0 - frac) + samples[a + 1] * frac)
        samples = out
    pcm = bytearray()
    for s in samples:
        v = int(max(-1.0, min(1.0, s)) * 32767)
        pcm += struct.pack("<h", v)
    bio = io.BytesIO()
    with wave.open(bio, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(TTS_SR)
        w.writeframes(bytes(pcm))
    return bio.getvalue()


def synthesize(provider: dict, tts: dict, text: str, *, timeout: float | None = None) -> bytes:
    """プロバイダ設定と声設定で 1 文を合成し、24kHz mono PCM16 WAV を返す。"""
    kind = str(provider.get("kind") or "")
    tmo = SYNTH_TIMEOUT if timeout is None else timeout
    if kind == "voicevox":
        raise TtsError("unsupported", "VOICEVOX は今後対応予定です")
    if kind == "qwen3tts":
        raw = _synthesize_qwen3(provider, tts, text, tmo)
        if raw[:4] != b"RIFF":
            return raw  # 既存 Qwen 応答（WAV）はそのまま build_voice_track へ
        return _normalize_wav(raw)
    if kind in ("irodori-openai", "openai"):
        raw = _synthesize_openai_like(provider, tts, text, tmo, kind)
        return _normalize_wav(raw)
    raise TtsError("invalid_config", f"未対応のプロバイダ種類です: {kind}")


def test_provider(raw: dict, *, timeout: float | None = None) -> dict:
    """保存前の入力でも実行できる接続テスト（合成はしない）。"""
    try:
        if raw.get("id") in (None, "") and raw.get("kind") in ALLOWED_IDS:
            raw = {**raw, "id": raw.get("kind")}
        # テンプレート既定値を補って検証（未保存フォームでも base_url は必須）
        base = TEMPLATES.get(str(raw.get("id") or ""), {})
        merged = {**base, **raw} if base else dict(raw)
        if merged.get("id") == "voicevox":
            raise ValueError("VOICEVOX は今後対応予定です")
        if merged.get("id") not in ALLOWED_IDS:
            raise ValueError("プロバイダを選択してください")
        if "base_url" not in raw or not str(raw.get("base_url") or "").strip():
            raise ValueError("ベースURLを入力してください")
        provider = sanitize_provider(merged)
    except ValueError as exc:
        return {"ok": False, "state": "invalid_config", "message": str(exc)}
    timeout = TEST_TIMEOUT if timeout is None else timeout
    req = urllib.request.Request(provider["base_url"], headers=_auth_headers(provider), method="GET")
    try:
        status, _headers, _raw = _open(req, timeout)
        return {"ok": True, "state": "ok", "http_status": status, "message": _MSG_OK_TEST}
    except TtsError as exc:
        out = exc.as_dict()
        out["ok"] = False
        return out


def list_voices(provider: dict, *, timeout: float | None = None) -> dict:
    """声一覧（対応プロバイダのみ）。irodori-openai は /v1/voices を読む。"""
    kind = str(provider.get("kind") or "")
    if kind not in ("irodori-openai",):
        return {"ok": True, "supported": False, "voices": [], "providerId": provider.get("id")}
    base = str(provider.get("base_url") or "")
    if not base:
        return {"ok": False, "supported": True, "voices": [], "state": "invalid_config", "message": "ベースURLが未設定です"}
    timeout = TEST_TIMEOUT if timeout is None else timeout
    req = urllib.request.Request(_voices_url(base), headers=_auth_headers(provider), method="GET")
    try:
        _status, _headers, raw = _open(req, timeout)
        data = json.loads(raw.decode("utf-8"))
        items = data
        if isinstance(data, dict):
            items = data.get("voices") or data.get("data") or data.get("items") or []
        voices = []
        for it in items or []:
            if isinstance(it, str):
                voices.append({"id": it, "name": it})
            elif isinstance(it, dict):
                vid = it.get("id") or it.get("voice_id") or it.get("name")
                if vid:
                    voices.append({"id": str(vid), "name": str(it.get("name") or it.get("display_name") or vid)})
        return {"ok": True, "supported": True, "voices": voices, "providerId": provider.get("id")}
    except TtsError as exc:
        out = exc.as_dict()
        out.update({"supported": True, "voices": [], "providerId": provider.get("id")})
        return out
    except Exception:  # noqa: BLE001
        return {"ok": False, "supported": True, "voices": [], "providerId": provider.get("id"),
                "state": "bad_response", "message": "声一覧を解釈できませんでした"}


def preview(raw_provider: dict, raw_tts: dict, *, timeout: float | None = None) -> bytes:
    """保存前の入力でも実行できる試聴（短い固定例文。台本文は送らない）。"""
    base = TEMPLATES.get(str(raw_provider.get("id") or raw_provider.get("kind") or ""), {})
    merged = {**base, **raw_provider} if base else dict(raw_provider)
    if merged.get("id") in (None, ""):
        merged["id"] = merged.get("kind")
    provider = sanitize_provider(merged)
    mode = str(raw_tts.get("voice_mode") or "id")
    tts = {
        "providerId": provider["id"],
        "model": str(raw_tts.get("model") or provider.get("model") or ""),
        "voice_mode": mode,
        "voice": str(raw_tts.get("voice") or ""),
        "voice_caption": str(raw_tts.get("voice_caption") or ""),
        "style_caption": str(raw_tts.get("style_caption") or ""),
        "speed": raw_tts.get("speed"),
        "ref_wav": _clean_ref_wav(str(raw_tts.get("ref_wav") or "")) if mode == "ref" else "",
        "instruct": str(raw_tts.get("instruct") or ""),
    }
    if mode == "caption" and not tts["voice_caption"].strip():
        raise TtsError("invalid_config", "声の特徴を文章で入力してください")
    if mode == "ref" and not tts["ref_wav"]:
        raise TtsError("invalid_config", "参照音声のパスを入力してください")
    if provider["kind"] != "qwen3tts" and mode == "id" and not tts["voice"].strip():
        raise TtsError("invalid_config", "声IDを入力してください")
    raw = synthesize(provider, tts, PREVIEW_TEXT, timeout=timeout if timeout is not None else PREVIEW_TIMEOUT)
    if raw[:4] != b"RIFF":
        raw = _normalize_wav(raw)
    return raw


# ---------------------------------------------------------------- meta.tts


def sanitize_tts_meta(raw) -> dict | None:
    """台本 meta.tts を検証して既知フィールドだけの辞書にする。"""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("meta.tts はオブジェクトである必要があります")
    pid = str(raw.get("providerId") or "").strip()
    if pid not in ALLOWED_IDS:
        raise ValueError("meta.tts.providerId が不正です（対応プロバイダを指定してください）")
    mode = str(raw.get("voice_mode") or "id").strip()
    if mode not in ("id", "caption", "ref"):
        raise ValueError("meta.tts.voice_mode は id/caption/ref のいずれかです")
    out: dict = {"providerId": pid, "voice_mode": mode}
    model = str(raw.get("model") or "").strip()
    if model:
        out["model"] = model[:120]
    voice = str(raw.get("voice") or "").strip()
    if voice:
        out["voice"] = voice[:200]
    vc = str(raw.get("voice_caption") or "").strip()
    if vc:
        out["voice_caption"] = vc[:1000]
    sc = str(raw.get("style_caption") or "").strip()
    if sc:
        out["style_caption"] = sc[:1000]
    if raw.get("speed") is not None and raw.get("speed") != "":
        try:
            speed = float(raw.get("speed"))
        except (TypeError, ValueError):
            raise ValueError("meta.tts.speed は数値で指定してください") from None
        if not math.isfinite(speed) or speed <= 0:
            raise ValueError("meta.tts.speed は正の数値で指定してください")
        out["speed"] = round(max(0.25, min(4.0, speed)), 3)
    if str(raw.get("ref_wav") or "").strip():
        out["ref_wav"] = _clean_ref_wav(str(raw.get("ref_wav")))
    instruct = str(raw.get("instruct") or "").strip()
    if instruct:
        out["instruct"] = instruct[:1000]
    if mode == "caption" and not out.get("voice_caption"):
        raise ValueError("meta.tts.voice_caption が必要です（声の特徴を文章で指定）")
    if mode == "ref" and not out.get("ref_wav"):
        raise ValueError("meta.tts.ref_wav が必要です（参照音声）")
    if pid == "qwen3tts":
        out.pop("voice_caption", None)
        out.pop("style_caption", None)
        out.pop("speed", None)
        out.pop("ref_wav", None)
        out["voice"] = out.get("voice") or "Ono_Anna"
    else:
        out.pop("instruct", None)
        if mode == "ref":
            out["voice"] = out.get("voice") or "none"
        elif mode == "caption":
            out["voice"] = "none"
        elif not out.get("voice"):
            raise ValueError("meta.tts.voice が必要です（声ID）")
    out["model"] = out.get("model", "")
    return out


def _resolve_provider_for_meta(provider_id: str, store: dict) -> dict:
    tpl = TEMPLATES.get(provider_id)
    if not tpl:
        raise TtsConfigError(f"音声プロバイダが見つかりません: {provider_id}")
    if tpl.get("coming_soon"):
        raise TtsConfigError(f"音声プロバイダ（{tpl['name']}）は今後対応予定です")
    saved = store["providers"].get(provider_id)
    if not saved:
        raise TtsConfigError(
            f"この台本の音声プロバイダ（{tpl['name']}）は未設定です。音声設定でプロバイダを設定してください"
        )
    try:
        cfg = sanitize_provider(saved)
    except ValueError as exc:
        raise TtsConfigError(f"音声プロバイダ設定が不正です: {exc}") from None
    if not cfg["enabled"]:
        raise TtsConfigError(
            f"この台本の音声プロバイダ（{cfg['name']}）は無効です。有効化するか、別の声を選び直してください"
        )
    return cfg


def resolve_for_script(meta: dict, *, store_file: Path | None = None) -> dict:
    """レンダー開始時に声設定を確定する。戻り値:
    {legacy, provider, tts, digest, signature_label}。
    meta.tts が無ければ旧 meta.voice/meta.instruct の Qwen3 経路（互換）。
    meta.tts のプロバイダが未設定・無効・消失なら TtsConfigError（無断で別の声へ切り替えない）。
    """
    meta = meta if isinstance(meta, dict) else {}
    raw_tts = meta.get("tts")
    if raw_tts is None:
        speaker = str(meta.get("voice") or "Ono_Anna")
        instruct = meta.get("instruct")
        provider = {
            "id": "qwen3tts",
            "kind": "qwen3tts",
            "name": "Qwen3-TTS（ローカル）",
            "base_url": LEGACY_QWEN_URL,
            "model": "",
            "api_key_env": "",
            "enabled": True,
        }
        tts = {"providerId": "qwen3tts", "voice_mode": "id", "voice": speaker, "instruct": instruct or ""}
        digest_raw = f"legacy|{speaker}|{instruct or ''}"
        digest = hashlib.sha256(digest_raw.encode("utf-8")).hexdigest()[:24]
        return {
            "legacy": True,
            "provider": provider,
            "tts": tts,
            "digest": digest,
            "cache_legacy": True,
            "label": "Qwen3-TTS（ローカル）",
        }
    if not isinstance(raw_tts, dict):
        raise TtsConfigError("台本の meta.tts がオブジェクトではありません")
    try:
        tts = sanitize_tts_meta(raw_tts)
    except ValueError as exc:
        raise TtsConfigError(f"台本の音声設定（meta.tts）が不正です: {exc}") from None
    assert tts is not None
    store = load_store(store_file)
    provider = _resolve_provider_for_meta(str(tts["providerId"]), store)
    ref_version = ""
    ref_path = str(tts.get("ref_wav") or "")
    if ref_path:
        try:
            st = Path(ref_path).stat()
            ref_version = f"{st.st_mtime_ns}:{st.st_size}"
        except OSError:
            ref_version = ""
    payload = {
        "v": "meta.tts.v1",
        "providerId": provider["id"],
        "providerUpdatedAt": provider.get("updated_at") or "",
        "settingsRevision": int(store.get("revision") or 0),
        "base_url": provider["base_url"],
        "api_key_env": provider.get("api_key_env") or "",
        "providerModel": provider.get("model") or "",
        "tts": {k: v for k, v in tts.items()},
        "ref_wav_version": ref_version,
        "audio_format": "wav",
    }
    digest = hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()[:24]
    return {
        "legacy": False,
        "provider": provider,
        "tts": tts,
        "digest": digest,
        "cache_legacy": False,
        "label": provider.get("name") or provider["id"],
    }
