"""Cutline の TTS（音声合成）プロバイダ登録簿とアダプタ。

設計:
- TTS モデルは同梱しない。HTTP 接続先（プロバイダ設定）を ``tts.json`` に保存し、
  台本ごとに使う声は台本 JSON の ``meta.tts`` に保存する。
- 秘密値（API キー本体）は保存・応答・ログに出さない。認証は「環境変数名」だけを保存し、
  リクエスト時に ``os.environ`` から読む。
- プロバイダ種類: irodori-openai / irodori-cpu（内蔵・irodori-openai と同プロトコル） / qwen3tts / openai（voicevox は今後対応予定・保存不可）。
- ``make_longform.py`` と ``app.py`` の双方から使う。
"""
from __future__ import annotations

import base64
import hashlib
import io
import ipaddress
import json
import math
import os
import re
import shlex
import socket
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import wave
from pathlib import Path

import tts_cpu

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
_MSG_REACHABLE = "サーバーに到達・合成未確認"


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
        "supports_speed": True,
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
        "supports_speed": False,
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
        "supports_speed": False,
        "coming_soon": False,
    },
    "irodori-cpu": {
        "id": "irodori-cpu",
        "kind": "irodori-openai",  # 同じ /v1/audio/speech 互換プロトコル。id で内蔵管理を識別する
        "name": "Irodori CPU（内蔵）",
        "base_url": "",  # 内部管理（serve の loopback ポートを実行時に解決）
        "model": "irodori-tts-v5-mf",
        "api_key_env": "",
        "enabled": True,
        "supports_speed": True,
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
ORDER = ["irodori-openai", "qwen3tts", "openai", "irodori-cpu", "voicevox"]
ALLOWED_IDS = ("irodori-openai", "qwen3tts", "openai", "irodori-cpu")
# オンデマンド起動・自動停止（lifecycle）の既定値
DEFAULT_START_TIMEOUT = 300   # 1〜600 秒
DEFAULT_IDLE_STOP = 600       # 0（自動停止なし）または 60〜7200 秒
DEFAULT_LIFECYCLE_CMD_TIMEOUT = 20.0
POLL_INTERVAL_IDLE_HEALTH = 2.0
LIFECYCLE_ALLOWED_FIRST = ("ssh", "powershell", "pwsh", "cmd", "bash")
for _tpl in TEMPLATES.values():
    _tpl.setdefault("start_command", [])
    _tpl.setdefault("stop_command", [])
    _tpl.setdefault("start_timeout_seconds", DEFAULT_START_TIMEOUT)
    _tpl.setdefault("idle_stop_seconds", DEFAULT_IDLE_STOP)


class TtsError(Exception):
    def __init__(self, state: str, message: str, http_status: int | None = None, detail: str = "", extra: dict | None = None):
        super().__init__(message)
        self.state = state
        self.message = message
        self.http_status = http_status
        self.detail = detail
        self.extra = dict(extra or {})

    def as_dict(self) -> dict:
        out = {"ok": False, "state": self.state, "message": self.message}
        if self.http_status is not None:
            out["http_status"] = self.http_status
        if self.detail:
            out["detail"] = self.detail[:300]
        if self.extra:
            out.update(self.extra)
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


def _split_command_string(text: str) -> list[str]:
    """1本のコマンド文字列を argv に分解する（Windows のドライブパスは posix=False で保持）。"""
    txt = str(text or "").strip()
    if not txt:
        return []
    if txt.startswith("["):
        try:
            arr = json.loads(txt)
            if isinstance(arr, list):
                if not all(isinstance(x, str) for x in arr):
                    raise ValueError("argv の要素はすべて文字列にしてください")
                return arr
        except ValueError:
            pass  # JSON でなければ通常のコマンド文字列として扱う
    try:
        if re.search(r"[A-Za-z]:[\\/]", txt):
            parts = shlex.split(txt, posix=False)
            out = []
            for tok in parts:
                if len(tok) >= 2 and tok[0] == tok[-1] and tok[0] in ("\"", "'"):
                    tok = tok[1:-1]
                out.append(tok)
            return out
        return shlex.split(txt)
    except ValueError as exc:
        raise ValueError("コマンド文字列を解釈できません（引用符を確認してください）") from None


def _clean_command(raw, field: str) -> list[str]:
    """起動/停止コマンドを argv の配列に正規化し、危険な実行ファイル・制御文字を拒否する。"""
    if raw is None:
        return []
    if isinstance(raw, (list, tuple)):
        if not all(isinstance(x, str) for x in raw):
            raise ValueError(f"{field} の argv は文字列の配列で指定してください")
        argv = [x for x in raw]
    elif isinstance(raw, str):
        if not raw.strip() or raw.strip() == "[]":
            return []
        argv = _split_command_string(raw)
    else:
        raise ValueError(f"{field} はコマンド文字列または argv の配列で指定してください")
    if not argv:
        return []
    if len(argv) > 40:
        raise ValueError(f"{field} の引数が多すぎます（最大40個）")
    for tok in argv:
        if not isinstance(tok, str):
            raise ValueError(f"{field} の argv 要素は文字列にしてください")
        if not tok:
            raise ValueError(f"{field} の argv に空の要素は使えません")
        if any(ord(c) < 32 or ord(c) == 127 for c in tok):
            raise ValueError(f"{field} に制御文字は使えません")
        if len(tok) > 2000:
            raise ValueError(f"{field} の引数が長すぎます")
    first = argv[0].strip()
    base = re.split(r"[\\/]", first)[-1].lower()
    if base.endswith(".exe"):
        base = base[:-4]
    if base not in LIFECYCLE_ALLOWED_FIRST:
        raise ValueError(
            f"{field} の実行ファイルは {' / '.join(LIFECYCLE_ALLOWED_FIRST)} のいずれかにしてください"
        )
    return [str(x) for x in argv]


def _clean_timeout_setting(raw, default: int, lo: int, hi: int, field: str) -> int:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return default
    try:
        val = int(str(raw).strip())
    except (TypeError, ValueError):
        raise ValueError(f"{field} は整数（{lo}〜{hi}）で指定してください") from None
    if val < lo or val > hi:
        raise ValueError(f"{field} は {lo}〜{hi} の範囲で指定してください")
    return val


def _clean_idle_stop(raw) -> int:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return DEFAULT_IDLE_STOP
    try:
        val = int(str(raw).strip())
    except (TypeError, ValueError):
        raise ValueError("idle_stop_seconds は 0 または 60〜7200 の整数で指定してください") from None
    if val == 0:
        return 0
    if val < 60 or val > 7200:
        raise ValueError("idle_stop_seconds は 0（自動停止なし）または 60〜7200 の範囲で指定してください")
    return val


def _stored_command(saved: dict, key: str) -> list[str]:
    try:
        return _clean_command(saved.get(key), key)
    except ValueError:
        return []


def _stored_int(saved: dict, key: str, default: int) -> int:
    try:
        val = int(str(saved.get(key))) if saved.get(key) is not None else default
    except (TypeError, ValueError):
        return default
    return val


_METADATA_HOSTNAMES = {
    "metadata", "metadata.google.internal", "metadata.goog", "instance-data",
    "metadata.azure.internal", "metadata.tencentyun.com", "metadata.google.internal.",
}
_METADATA_IPS = {
    "169.254.169.254", "169.254.169.253", "169.254.170.2", "100.100.100.200", "fd00:ec2::254",
}


def _is_blocked_metadata_host(host: str) -> bool:
    h = str(host or "").strip().lower().rstrip(".")
    if not h:
        return False
    if h in _METADATA_HOSTNAMES:
        return True
    ip = None
    try:
        ip = ipaddress.ip_address(h.strip("[]"))
    except ValueError:
        # 10進/16進/短縮表記の IPv4（169.254.169.254 -> 2852039166 / 0xa9fea9fe 等）も正規化して判定
        try:
            ip = ipaddress.ip_address(socket.inet_aton(h))
        except OSError:
            return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if str(ip) in _METADATA_IPS:
        return True
    return bool(ip.is_link_local)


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
    if _is_blocked_metadata_host(u.hostname or ""):
        raise ValueError("クラウドのメタデータ用IP/ホストには接続できません（http://127.0.0.1 や通常のローカルURLを指定してください）")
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
    if pid == "irodori-cpu":
        if kind not in ("irodori-openai", "irodori-cpu"):
            raise ValueError("プロバイダの種類とIDが一致しません")
        kind = tpl["kind"]
    elif kind != tpl["kind"]:
        raise ValueError("プロバイダの種類とIDが一致しません")
    name = str(raw.get("name") or tpl["name"]).strip()
    if not name:
        name = tpl["name"]
    if any(ord(c) < 32 for c in name):
        raise ValueError("表示名に制御文字は使えません")
    name = name[:80]
    if pid == "irodori-cpu":
        base_url = ""
        api_key_env = ""
    else:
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
    if pid in ("irodori-openai", "irodori-cpu"):
        supports_speed = True
    else:
        default_speed = bool(tpl.get("supports_speed", False))
        supports_speed = bool(raw.get("supports_speed", default_speed))
    if pid == "irodori-cpu":
        # 起動・停止は tts_cpu が管理する（ユーザー指定のコマンドは使わない）
        start_command = []
        stop_command = []
    else:
        start_command = _clean_command(raw.get("start_command", []), "start_command")
        stop_command = _clean_command(raw.get("stop_command", []), "stop_command")
    start_timeout = _clean_timeout_setting(
        raw.get("start_timeout_seconds"), DEFAULT_START_TIMEOUT, 1, 600, "start_timeout_seconds"
    )
    idle_stop = _clean_idle_stop(raw.get("idle_stop_seconds"))
    return {
        "id": pid,
        "kind": kind,
        "name": name,
        "base_url": base_url,
        "model": model,
        "api_key_env": api_key_env,
        "enabled": enabled,
        "supports_speed": supports_speed,
        "start_command": start_command,
        "stop_command": stop_command,
        "start_timeout_seconds": start_timeout,
        "idle_stop_seconds": idle_stop,
        # 保存済み設定の解決時は保存時の updated_at を保つ（キャッシュ digest を安定させる）。
        # 新規保存・更新時は save_providers 側で現在時刻に更新する。
        "updated_at": str(raw.get("updated_at") or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())),
    }


def _public_provider(pid: str, saved: dict | None) -> dict:
    tpl = TEMPLATES[pid]
    if pid == "irodori-cpu":
        st = tts_cpu.status()
        if saved:
            start_timeout = _stored_int(saved, "start_timeout_seconds", DEFAULT_START_TIMEOUT)
            idle_stop = _stored_int(saved, "idle_stop_seconds", DEFAULT_IDLE_STOP)
            running = bool(st.get("running"))
            starting = bool(st.get("starting"))
            start_error = str(st.get("start_error") or "")
            lifecycle = {
                "configured": True,
                "has_start_command": True,
                "has_stop_command": True,
                "start_timeout_seconds": start_timeout,
                "idle_stop_seconds": idle_stop,
                "running": running,
                "starting": starting,
                "start_error": start_error,
                "started_by_us": bool(st.get("started_by_us")),
                "last_used": st.get("last_used"),
            }
            return {
                "id": pid,
                "kind": tpl["kind"],
                "name": saved.get("name") or tpl["name"],
                "base_url": str(st.get("base_url") or "") if running else "",
                "model": saved.get("model") or tpl["model"],
                "api_key_env": "",
                "api_key_env_set": False,
                "enabled": bool(saved.get("enabled", True)),
                "supports_speed": True,
                "start_command": [],
                "stop_command": [],
                "start_timeout_seconds": start_timeout,
                "idle_stop_seconds": idle_stop,
                "running": running,
                "starting": starting,
                "start_error": start_error,
                "lifecycle": lifecycle,
                "configured": True,
                "coming_soon": False,
                "updated_at": saved.get("updated_at") or "",
            }
        # 未設定テンプレート（管理画面から追加・保存できる）
        return {
            "id": pid,
            "kind": tpl["kind"],
            "name": tpl["name"],
            "base_url": "",
            "model": tpl["model"],
            "api_key_env": "",
            "api_key_env_set": False,
            "enabled": True,
            "supports_speed": True,
            "start_command": [],
            "stop_command": [],
            "start_timeout_seconds": DEFAULT_START_TIMEOUT,
            "idle_stop_seconds": DEFAULT_IDLE_STOP,
            "running": False,
            "starting": False,
            "start_error": "",
            "lifecycle": {
                "configured": False,
                "has_start_command": False,
                "has_stop_command": False,
                "start_timeout_seconds": DEFAULT_START_TIMEOUT,
                "idle_stop_seconds": DEFAULT_IDLE_STOP,
                "running": False,
                "starting": False,
                "start_error": "",
                "started_by_us": False,
                "last_used": None,
            },
            "configured": False,
            "coming_soon": False,
            "updated_at": "",
        }
    if saved:
        start_cmd = _stored_command(saved, "start_command")
        stop_cmd = _stored_command(saved, "stop_command")
        start_timeout = _stored_int(saved, "start_timeout_seconds", DEFAULT_START_TIMEOUT)
        idle_stop = _stored_int(saved, "idle_stop_seconds", DEFAULT_IDLE_STOP)
        cfg = {**tpl, **saved, "start_command": start_cmd, "stop_command": stop_cmd,
               "start_timeout_seconds": start_timeout, "idle_stop_seconds": idle_stop}
        st = _state_snapshot(pid)
        has_lifecycle = bool(start_cmd or stop_cmd)
        if has_lifecycle:
            # 起動スレッド実行中は追加の health 確認をせず、スレッドが記録した状態を返す（GET を軽量に保つ）
            if st.get("starting"):
                running = bool(st.get("running"))
            else:
                running = _cached_running(pid, cfg)
        else:
            running = _recent_running(pid)
        lifecycle = {
            "configured": has_lifecycle,
            "has_start_command": bool(start_cmd),
            "has_stop_command": bool(stop_cmd),
            "start_timeout_seconds": start_timeout,
            "idle_stop_seconds": idle_stop,
            "running": running,
            "starting": bool(st.get("starting")),
            "start_error": str(st.get("start_error") or ""),
            "started_by_us": bool(st.get("started_by_us")),
            "last_used": st.get("last_used"),
        }
        return {
            "id": pid,
            "kind": tpl["kind"],
            "name": saved.get("name") or tpl["name"],
            "base_url": saved.get("base_url") or tpl["base_url"],
            "model": saved.get("model") or "",
            "api_key_env": saved.get("api_key_env") or "",
            "api_key_env_set": bool(saved.get("api_key_env") and os.environ.get(str(saved.get("api_key_env") or ""))),
            "enabled": bool(saved.get("enabled", True)),
            "supports_speed": bool(saved.get("supports_speed", tpl.get("supports_speed", False))),
            "start_command": start_cmd,
            "stop_command": stop_cmd,
            "start_timeout_seconds": start_timeout,
            "idle_stop_seconds": idle_stop,
            "running": running,
            "starting": bool(st.get("starting")),
            "start_error": str(st.get("start_error") or ""),
            "lifecycle": lifecycle,
            "configured": True,
            "coming_soon": bool(tpl["coming_soon"]),
            "updated_at": saved.get("updated_at") or "",
        }
    st_u = _state_snapshot(pid)
    running_u = _recent_running(pid)
    starting_u = bool(st_u.get("starting"))
    serr_u = str(st_u.get("start_error") or "")
    return {
        "id": pid,
        "kind": tpl["kind"],
        "name": tpl["name"],
        "base_url": tpl["base_url"],
        "model": tpl["model"],
        "api_key_env": "",
        "api_key_env_set": False,
        "enabled": False if tpl["coming_soon"] else bool(tpl["enabled"]),
        "supports_speed": bool(tpl.get("supports_speed", False)),
        "start_command": [],
        "stop_command": [],
        "start_timeout_seconds": DEFAULT_START_TIMEOUT,
        "idle_stop_seconds": DEFAULT_IDLE_STOP,
        "running": running_u,
        "starting": starting_u,
        "start_error": serr_u,
        "lifecycle": {
            "configured": False,
            "has_start_command": False,
            "has_stop_command": False,
            "start_timeout_seconds": DEFAULT_START_TIMEOUT,
            "idle_stop_seconds": DEFAULT_IDLE_STOP,
            "running": running_u,
            "starting": starting_u,
            "start_error": serr_u,
            "started_by_us": bool(st_u.get("started_by_us")),
            "last_used": st_u.get("last_used"),
        },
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
        cfg["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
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


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """リダイレクトを自動追従しない（メタデータIP等への誘導を防ぐ）。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        return None


_HTTP_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def _extract_error_detail(body: str) -> str:
    """プロバイダのエラー本文から人間向けメッセージを取り出す（OpenAI 互換 error.message 等）。"""
    text = str(body or "").strip()
    if not text:
        return ""
    try:
        obj = json.loads(text)
    except ValueError:
        return text[:500]
    if isinstance(obj, dict):
        err = obj.get("error")
        if isinstance(err, dict) and err.get("message"):
            return str(err.get("message"))[:500]
        if isinstance(err, str) and err.strip():
            return err.strip()[:500]
        for key in ("message", "detail", "reason"):
            val = obj.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()[:500]
    return text[:500]


def _classify_http_error(code: int, body: str = "") -> TtsError:
    detail = _extract_error_detail(body)
    if code in (401, 403):
        return TtsError("unauthorized", _MSG_UNAUTHORIZED, http_status=code, detail=detail)
    if 300 <= code < 400:
        return TtsError(
            "invalid_config",
            f"接続先がリダイレクトを返しました（HTTP {code}）。自動追従しないため、最終的なURLを直接指定してください",
            http_status=code, detail=detail,
        )
    if code >= 500:
        return TtsError("server_error", f"サーバーエラー (HTTP {code})", http_status=code, detail=detail)
    return TtsError("server_error", f"サーバーエラー (HTTP {code})", http_status=code, detail=detail)


def _open(req: urllib.request.Request, timeout: float) -> tuple[int, dict, bytes]:
    try:
        with _HTTP_OPENER.open(req, timeout=timeout) as resp:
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
    """Irodori-TTS-Server の声一覧エンドポイント（GET /v1/audio/voices）。"""
    b = str(base_url or "").rstrip("/")
    if b.endswith("/audio/voices"):
        return b
    if b.endswith("/v1"):
        return b + "/audio/voices"
    return b + "/v1/audio/voices"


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
    if str(provider.get("id") or "") == "irodori-cpu":
        body: dict = {
            "model": str(tts.get("model") or provider.get("model") or "irodori-tts-v5-mf"),
            "input": text,
            "voice": voice or "none",
            "response_format": "wav",
        }
        try:
            speed = float(str(tts.get("speed") if tts.get("speed") is not None else 1.0))
        except (TypeError, ValueError):
            speed = 1.0
        if math.isfinite(speed) and abs(speed - 1.0) > 1e-9:
            body["speed"] = speed
        return body
    if kind == "irodori-openai":
        if mode == "caption":
            voice = "none"
        elif mode == "ref":
            voice = "none"  # 声の指定は択一: 参照音声モードでは声IDを送らない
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


def synthesize(provider: dict, tts: dict, text: str, *, timeout: float | None = None, _skip_ready: bool = False) -> bytes:
    """プロバイダ設定と声設定で 1 文を合成し、24kHz mono PCM16 WAV を返す。"""
    kind = str(provider.get("kind") or "")
    tmo = SYNTH_TIMEOUT if timeout is None else timeout
    if not _skip_ready:
        ready = _ensure_ready_or_raise(provider, "render")
        if str(provider.get("id") or "") == "irodori-cpu" and isinstance(ready, dict) and ready.get("base_url"):
            provider = {**provider, "base_url": ready["base_url"]}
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


def _probe_provider(provider: dict, *, timeout: float | None = None) -> dict:
    """lifecycle を一切起動せずに接続確認だけ行う（内部用）。"""
    timeout = TEST_TIMEOUT if timeout is None else timeout
    if str(provider.get("id") or "") == "irodori-cpu":
        if tts_cpu.is_healthy(timeout=min(float(timeout), 1.0)):
            return {"ok": True, "state": "ok", "http_status": 200, "message": _MSG_OK_TEST}
        return {"ok": False, "state": "unreachable", "message": _MSG_UNREACHABLE}
    # 種類別の確認先:
    # - Irodori: GET /health → /v1/models（実サーバは /health, /v1/models を提供。base ルートは 404 のため使わない）
    # - OpenAI 互換カスタム: /v1/models → base
    # - Qwen3-TTS: 設定 URL 自体（POST 専用なら 405 が返る）
    base = str(provider["base_url"]).rstrip("/")
    if provider["kind"] == "qwen3tts":
        urls = [base]
    elif provider["kind"] == "irodori-openai":
        root = base[:-3] if base.endswith("/v1") else base
        urls = [root + "/health", (base + "/models") if base.endswith("/v1") else (base + "/v1/models")]
    else:
        urls = [base + "/models" if base.endswith("/v1") else base + "/v1/models", base]
    last_status: int | None = None
    for url in urls:
        req = urllib.request.Request(url, headers=_auth_headers(provider), method="GET")
        try:
            status, _headers, _raw = _open(req, timeout)
            return {"ok": True, "state": "ok", "http_status": status, "message": _MSG_OK_TEST}
        except TtsError as exc:
            out = exc.as_dict()
            out["ok"] = False
            if exc.state in ("unauthorized", "timeout", "unreachable", "invalid_config"):
                return out
            if exc.http_status is None or exc.http_status >= 500:
                return out
            # 404/405（POST 専用 URL 等）やその他 4xx は「サーバーには到達した」扱い。次の確認先があれば試す
            last_status = exc.http_status
            continue
    return {"ok": True, "state": "reachable", "http_status": last_status, "message": _MSG_REACHABLE}


# ---------------------------------------------------------------- lifecycle（オンデマンド起動・自動停止）

# テストから注入できる時刻・sleep・ポーリング間隔
_clock = time.time
_sleep = time.sleep
_POLL_INTERVAL = POLL_INTERVAL_IDLE_HEALTH  # 既定 2.0 秒
_RUNNING_CACHE_TTL = 3.0

_lifecycle_guard = threading.RLock()
_lifecycle_state: dict[str, dict] = {}
_provider_locks: dict[str, threading.Lock] = {}
_monitor_guard = threading.Lock()
_monitor_event: threading.Event | None = None
_monitor_thread: threading.Thread | None = None
_start_threads: dict[str, threading.Thread] = {}


def _now() -> float:
    try:
        return float(_clock())
    except Exception:  # noqa: BLE001
        return time.time()


def _state_snapshot(pid: str) -> dict:
    with _lifecycle_guard:
        st = _lifecycle_state.get(pid) or {}
        return {
            "last_used": st.get("last_used"),
            "started_by_us": bool(st.get("started_by_us")),
            "running": st.get("running"),
            "running_checked_at": st.get("running_checked_at"),
            "starting": bool(st.get("starting")),
            "start_error": str(st.get("start_error") or ""),
            "started_at": st.get("started_at"),
            "stopped_at": st.get("stopped_at"),
            "last_probe_ok": st.get("last_probe_ok"),
            "last_start_error": str(st.get("last_start_error") or ""),
            "last_stop_error": str(st.get("last_stop_error") or ""),
        }


def _update_lifecycle(pid: str, **patch) -> dict:
    with _lifecycle_guard:
        st = _lifecycle_state.setdefault(pid, {})
        st.update(patch)
        return _state_snapshot(pid)


def reset_lifecycle_state() -> None:
    """テスト用: lifecycle の状態・キャッシュをリセットする（実行中プロセスは停止しない）。"""
    with _lifecycle_guard:
        _lifecycle_state.clear()
        _provider_locks.clear()


def _provider_lock(pid: str) -> threading.Lock:
    with _lifecycle_guard:
        lock = _provider_locks.get(pid)
        if lock is None:
            lock = threading.Lock()
            _provider_locks[pid] = lock
        return lock


def _probe_timeout() -> float:
    try:
        base = float(TEST_TIMEOUT)
    except Exception:  # noqa: BLE001
        base = 2.0
    return max(0.2, min(base, 2.0))


def _recent_running(pid: str) -> bool | None:
    st = _state_snapshot(pid)
    checked = st.get("running_checked_at")
    if checked is None or st.get("running") is None:
        return None
    if _now() - float(checked) < _RUNNING_CACHE_TTL:
        return bool(st["running"])
    return None


def _cached_running(pid: str, cfg: dict) -> bool:
    st = _state_snapshot(pid)
    now = _now()
    checked = st.get("running_checked_at")
    if checked is not None and st.get("running") is not None and now - float(checked) < _RUNNING_CACHE_TTL:
        return bool(st["running"])
    try:
        probe = _probe_provider(cfg, timeout=_probe_timeout())
        ok = bool(probe.get("ok"))
    except Exception:  # noqa: BLE001
        ok = False
    _update_lifecycle(pid, running=ok, running_checked_at=now, last_probe_ok=ok)
    return ok


def _run_command(argv: list[str], timeout: float = DEFAULT_LIFECYCLE_CMD_TIMEOUT) -> tuple[int, str, str]:
    """argv のみで実行する（shell=True は禁止）。コマンド内容はログに出さない。"""
    cp = subprocess.run(
        list(argv),
        shell=False,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout,
        check=False,
    )
    return int(cp.returncode or 0), str(cp.stdout or "")[-2000:], str(cp.stderr or "")[-2000:]


def ensure_ready(provider: dict, purpose: str = "unknown", *, probe_timeout: float | None = None) -> dict:
    """合成・接続テストの前にプロバイダを ready にする。

    health が OK なら last_used を更新して返す。NG かつ start_command があれば
    argv 実行（20秒タイムアウト）→ start_timeout まで 2 秒間隔で health をポーリング。
    戻り値: {ok, started, start_attempted, waited_seconds, check, running, started_by_us, ...}
    """
    pid = str(provider.get("id") or provider.get("kind") or "unknown")
    if pid == "irodori-cpu":
        return tts_cpu.ensure_running(provider, purpose)
    lock = _provider_lock(pid)
    try:
        pt = _probe_timeout() if probe_timeout is None else max(0.05, min(float(probe_timeout), 10.0))
    except (TypeError, ValueError):
        pt = _probe_timeout()
    with lock:
        started_at = _now()
        probe = _probe_provider(provider, timeout=pt)
        if probe.get("ok"):
            st = _update_lifecycle(
                pid, last_used=_now(), running=True, running_checked_at=_now(),
                last_probe_ok=True, last_start_error="",
            )
            return {
                "ok": True, "started": False, "start_attempted": False, "waited_seconds": 0.0,
                "check": probe, "running": True, "started_by_us": bool(st.get("started_by_us")),
                "purpose": purpose,
            }
        start_cmd = provider.get("start_command") or []
        if not start_cmd:
            prev = _state_snapshot(pid)
            _update_lifecycle(pid, last_used=_now(), running=False, running_checked_at=_now(), last_probe_ok=False)
            return {
                "ok": False, "started": False, "start_attempted": False, "waited_seconds": 0.0,
                "check": probe, "running": False, "started_by_us": bool(prev.get("started_by_us")),
                "has_start_command": False, "purpose": purpose,
                "state": probe.get("state") or "unreachable",
                "message": probe.get("message") or _MSG_UNREACHABLE,
                "http_status": probe.get("http_status"),
                "detail": probe.get("detail") or "",
            }
        start_timeout = _stored_int(
            {"start_timeout_seconds": provider.get("start_timeout_seconds")},
            "start_timeout_seconds", DEFAULT_START_TIMEOUT,
        )
        if not (1 <= start_timeout <= 600):
            start_timeout = DEFAULT_START_TIMEOUT
        cmd_error = ""
        try:
            rc, _out, _err = _run_command(list(start_cmd), timeout=DEFAULT_LIFECYCLE_CMD_TIMEOUT)
            if rc != 0:
                cmd_error = f"起動コマンドが終了コード {rc} を返しました"
        except subprocess.TimeoutExpired:
            cmd_error = "起動コマンドがタイムアウトしました（20秒）"
        except OSError:
            cmd_error = "起動コマンドを実行できませんでした"
        deadline = _now() + start_timeout
        last_probe = probe
        while True:
            last_probe = _probe_provider(provider, timeout=pt)
            if last_probe.get("ok"):
                break
            now = _now()
            if now >= deadline:
                break
            _sleep(max(0.0, min(_POLL_INTERVAL, deadline - now)))
        if last_probe.get("ok"):
            now = _now()
            elapsed = round(max(0.0, now - started_at), 3)
            st = _update_lifecycle(
                pid, last_used=now, running=True, running_checked_at=now,
                started_by_us=True, started_at=started_at, last_start_error="", last_probe_ok=True,
            )
            return {
                "ok": True, "started": True, "start_attempted": True, "waited_seconds": elapsed,
                "check": last_probe, "running": True, "started_by_us": bool(st.get("started_by_us")),
                "start_timeout_seconds": start_timeout, "purpose": purpose,
            }
        msg = f"起動コマンドを実行しましたが起動しませんでした（起動待ち {start_timeout} 秒）"
        if cmd_error:
            msg = msg + "。" + cmd_error
        now = _now()
        elapsed = round(max(0.0, now - started_at), 3)
        _update_lifecycle(
            pid, last_used=now, running=False, running_checked_at=now,
            started_by_us=False, last_probe_ok=False, last_start_error=msg,
        )
        return {
            "ok": False, "state": "start_failed", "message": msg, "started": False, "start_attempted": True,
            "waited_seconds": elapsed, "check": last_probe, "running": False, "started_by_us": False,
            "start_timeout_seconds": start_timeout, "http_status": None, "detail": "", "purpose": purpose,
        }


def _sanitize_provider_request(raw: dict) -> dict:
    if raw.get("id") in (None, "") and raw.get("kind") in ALLOWED_IDS:
        raw = {**raw, "id": raw.get("kind")}
    base = TEMPLATES.get(str(raw.get("id") or ""), {})
    merged = {**base, **raw} if base else dict(raw)
    if merged.get("id") == "voicevox":
        raise ValueError("VOICEVOX は今後対応予定です")
    if merged.get("id") not in ALLOWED_IDS:
        raise ValueError("プロバイダを選択してください")
    if merged.get("id") != "irodori-cpu" and ("base_url" not in raw or not str(raw.get("base_url") or "").strip()):
        raise ValueError("ベースURLを入力してください")
    return sanitize_provider(merged)


def start_provider(raw: dict) -> dict:
    """非同期起動を要求する（即時返却）。

    - health OK: {ok:true, state:"running", running:true, started:false}
    - health NG + start_command: バックグラウンドスレッドで起動＋health ポーリング開始し、
      即座に {ok:true, state:"starting", running:false, starting:true}
    - health NG + start_command なし: {ok:false, state:"unreachable", message:"...（起動コマンド未設定）"}
    進捗は GET /api/tts/providers の running / starting / start_error / lifecycle で確認する。
    """
    try:
        provider = _sanitize_provider_request(raw if isinstance(raw, dict) else {})
    except ValueError as exc:
        return {"ok": False, "state": "invalid_config", "message": str(exc), "running": False, "starting": False, "started": False}
    pid = provider["id"]
    if pid == "irodori-cpu":
        return tts_cpu.start_async(provider)
    st = _state_snapshot(pid)
    if st.get("starting"):
        return {
            "ok": True, "state": "starting", "running": bool(st.get("running")), "starting": True,
            "started": False, "already_starting": True, "providerId": pid,
            "start_timeout_seconds": int(provider.get("start_timeout_seconds") or DEFAULT_START_TIMEOUT),
        }
    probe = _probe_provider(provider, timeout=_probe_timeout())
    if probe.get("ok"):
        now = _now()
        st = _update_lifecycle(
            pid, running=True, running_checked_at=now, last_used=now, last_probe_ok=True,
            starting=False, start_error="", last_start_error="",
        )
        return {
            "ok": True, "state": "running", "running": True, "starting": False, "started": False,
            "started_by_us": bool(st.get("started_by_us")), "providerId": pid,
            "start_timeout_seconds": int(provider.get("start_timeout_seconds") or DEFAULT_START_TIMEOUT),
        }
    if not provider.get("start_command"):
        _update_lifecycle(pid, running=False, running_checked_at=_now(), last_probe_ok=False, starting=False, start_error="")
        return {
            "ok": False, "state": "unreachable", "running": False, "starting": False, "started": False,
            "message": "接続できません。URLとサーバーの起動状態を確認してください（起動コマンド未設定）",
            "providerId": pid,
        }
    with _lifecycle_guard:
        st = _state_snapshot(pid)
        if st.get("starting"):
            return {
                "ok": True, "state": "starting", "running": False, "starting": True,
                "started": False, "already_starting": True, "providerId": pid,
                "start_timeout_seconds": int(provider.get("start_timeout_seconds") or DEFAULT_START_TIMEOUT),
            }
        _lifecycle_state.setdefault(pid, {}).update({
            "starting": True, "start_error": "", "last_start_error": "",
            "running": False, "running_checked_at": _now(),
        })

        def _worker() -> None:
            try:
                res = ensure_ready(provider, "start")
                if res.get("ok"):
                    now = _now()
                    _update_lifecycle(
                        pid, starting=False, start_error="", last_start_error="",
                        running=True, running_checked_at=now, last_probe_ok=True,
                    )
                else:
                    msg = str(res.get("message") or "起動コマンドを実行しましたが起動しませんでした")
                    _update_lifecycle(
                        pid, starting=False, start_error=msg, last_start_error=msg,
                        running=False, running_checked_at=_now(), started_by_us=False,
                    )
            except Exception:  # noqa: BLE001
                msg = "起動コマンドを実行しましたが起動しませんでした"
                _update_lifecycle(
                    pid, starting=False, start_error=msg, last_start_error=msg,
                    running=False, running_checked_at=_now(), started_by_us=False,
                )
            finally:
                with _lifecycle_guard:
                    _start_threads.pop(pid, None)

        th = threading.Thread(target=_worker, name=f"cutline-tts-start-{pid}", daemon=True)
        _start_threads[pid] = th
        th.start()
    return {
        "ok": True, "state": "starting", "running": False, "starting": True, "started": False,
        "providerId": pid, "start_timeout_seconds": int(provider.get("start_timeout_seconds") or DEFAULT_START_TIMEOUT),
    }


# 旧名の別名（呼び出し側の互換用）
start_async = start_provider


def test_provider(raw: dict, *, timeout: float | None = None) -> dict:
    """接続テスト（合成はしない）。起動は待たない。

    health OK ならテスト結果を返す。停止中（health NG かつ start_command あり）は
    同期起動せず state:"not_running" を即返す（ゲートウェイの 60 秒上限を超えないため）。
    start_command 未設定は従来どおり到達不可/エラーを返す。
    """
    try:
        provider = _sanitize_provider_request(raw if isinstance(raw, dict) else {})
    except ValueError as exc:
        return {"ok": False, "state": "invalid_config", "message": str(exc)}
    pid = provider["id"]
    if pid == "irodori-cpu":
        st = tts_cpu.status()
        start_timeout = int(provider.get("start_timeout_seconds") or DEFAULT_START_TIMEOUT)
        base_out = {
            "started": False, "start_attempted": False, "waited_seconds": 0.0,
            "start_timeout_seconds": start_timeout, "has_start_command": True,
            "providerId": pid, "running": False, "starting": bool(st.get("starting")),
            "started_by_us": bool(st.get("started_by_us")),
        }
        if st.get("running"):
            if tts_cpu.is_healthy(timeout=min(float(timeout) if timeout is not None else _probe_timeout(), 1.0)):
                tts_cpu.touch()
                return {**base_out, "ok": True, "state": "ok", "http_status": 200,
                        "message": _MSG_OK_TEST, "running": True, "starting": False}
            return {**base_out, "ok": False, "state": "unreachable", "message": _MSG_UNREACHABLE}
        err = tts_cpu.preflight_existing_error()
        if err is not None:
            return {**base_out, "ok": False, "state": err.state, "message": err.message, "detail": err.detail}
        msg = ("サーバーを起動中です。起動完了までお待ちください" if st.get("starting")
               else "サーバーが停止しています。起動してから接続テストしてください")
        out = {**base_out, "ok": False, "state": "not_running", "message": msg}
        if st.get("start_error"):
            out["start_error"] = str(st["start_error"])
        return out
    has_start = bool(provider.get("start_command"))
    probe = _probe_provider(provider, timeout=timeout if timeout is not None else _probe_timeout())
    now = _now()
    start_timeout = int(provider.get("start_timeout_seconds") or DEFAULT_START_TIMEOUT)
    if probe.get("ok"):
        st = _update_lifecycle(
            pid, last_used=now, running=True, running_checked_at=now,
            last_probe_ok=True, start_error="", last_start_error="",
        )
        out = dict(probe)
        out["ok"] = True
        out.setdefault("state", "ok")
        out.setdefault("message", _MSG_OK_TEST)
        out.update({
            "started": False, "start_attempted": False, "waited_seconds": 0.0,
            "start_timeout_seconds": start_timeout, "running": True,
            "starting": bool(st.get("starting")), "started_by_us": bool(st.get("started_by_us")),
            "has_start_command": has_start,
        })
        return out
    if has_start:
        st = _update_lifecycle(pid, last_used=now, running=False, running_checked_at=now, last_probe_ok=False)
        starting = bool(st.get("starting"))
        if starting:
            msg = "サーバーを起動中です。起動完了までお待ちください"
        else:
            msg = "サーバーが停止しています。起動してから接続テストしてください"
        out = {"ok": False, "state": "not_running", "message": msg}
        if st.get("start_error"):
            out["start_error"] = st["start_error"]
        out.update({
            "started": False, "start_attempted": False, "waited_seconds": 0.0,
            "start_timeout_seconds": start_timeout, "running": False, "starting": starting,
            "started_by_us": bool(st.get("started_by_us")), "has_start_command": True,
        })
        return out
    st = _update_lifecycle(pid, last_used=now, running=False, running_checked_at=now, last_probe_ok=False)
    out = {
        "ok": False,
        "state": probe.get("state") or "unreachable",
        "message": probe.get("message") or _MSG_UNREACHABLE,
    }
    hs = probe.get("http_status")
    if hs is not None:
        out["http_status"] = hs
    dt = probe.get("detail")
    if dt:
        out["detail"] = dt
    out.update({
        "started": False, "start_attempted": False, "waited_seconds": 0.0,
        "start_timeout_seconds": start_timeout, "running": False,
        "starting": bool(st.get("starting")), "started_by_us": bool(st.get("started_by_us")),
        "has_start_command": False,
    })
    return out


def _ensure_ready_or_raise(provider: dict, purpose: str) -> dict:
    res = ensure_ready(provider, purpose)
    if not res.get("ok"):
        raise TtsError(
            res.get("state") or "start_failed",
            res.get("message") or _MSG_UNREACHABLE,
            http_status=res.get("http_status"),
            detail=res.get("detail") or "",
        )
    return res


def lifecycle_tick(*, now: float | None = None, store_file: Path | None = None) -> dict:
    """アイドル停止の 1 tick。started_by_us かつ idle_stop_seconds 経過かつ stop_command ありで停止する。"""
    ts = _now() if now is None else float(now)
    try:
        doc = load_store(store_file)
    except Exception:  # noqa: BLE001
        doc = {"providers": {}}
    saved_providers = doc.get("providers") or {}
    with _lifecycle_guard:
        pids = list(_lifecycle_state.keys())
    stopped: list[str] = []
    errors: list[dict] = []
    for pid in pids:
        st = _state_snapshot(pid)
        if not st.get("started_by_us"):
            continue
        saved = saved_providers.get(pid)
        if not saved:
            _update_lifecycle(pid, started_by_us=False, running=False, last_used=None)
            continue
        cfg = {**TEMPLATES.get(pid, {}), **saved}
        try:
            idle_stop = int(cfg.get("idle_stop_seconds", DEFAULT_IDLE_STOP))
        except (TypeError, ValueError):
            idle_stop = DEFAULT_IDLE_STOP
        stop_cmd = _stored_command(cfg, "stop_command")
        last_used = st.get("last_used")
        if idle_stop <= 0 or not stop_cmd or last_used is None:
            continue
        if ts - float(last_used) < idle_stop:
            continue
        lock = _provider_lock(pid)
        with lock:
            st2 = _state_snapshot(pid)
            lu = st2.get("last_used")
            if not st2.get("started_by_us") or lu is None or ts - float(lu) < idle_stop:
                continue
            stop_error = ""
            try:
                rc, _out, _err = _run_command(stop_cmd, timeout=DEFAULT_LIFECYCLE_CMD_TIMEOUT)
                if rc != 0:
                    stop_error = f"停止コマンドが終了コード {rc} を返しました"
            except subprocess.TimeoutExpired:
                stop_error = "停止コマンドがタイムアウトしました（20秒）"
            except OSError:
                stop_error = "停止コマンドを実行できませんでした"
            _update_lifecycle(
                pid, started_by_us=False, running=False, running_checked_at=ts,
                last_used=None, started_at=None, stopped_at=ts, last_stop_error=stop_error,
            )
            stopped.append(pid)
            if stop_error:
                errors.append({"providerId": pid, "error": stop_error})
    # 内蔵 irodori-cpu のアイドル停止（tts_cpu が serve を管理）
    try:
        cpu_saved = saved_providers.get("irodori-cpu") or {}
        cpu_idle = _stored_int(cpu_saved, "idle_stop_seconds", DEFAULT_IDLE_STOP)
        cpu_res = tts_cpu.idle_stop_tick(now=ts, idle_stop_seconds=cpu_idle)
        if cpu_res.get("stopped"):
            stopped.append("irodori-cpu")
        if cpu_res.get("error"):
            errors.append({"providerId": "irodori-cpu", "error": str(cpu_res["error"])})
    except Exception:  # noqa: BLE001
        pass
    return {"ok": not errors, "stopped": stopped, "errors": errors, "checked_at": ts}


def start_lifecycle_monitor(interval: float = 30.0) -> threading.Event:
    """デーモンスレッドで lifecycle_tick を interval 秒ごとに実行する（既定 30 秒）。"""
    global _monitor_event, _monitor_thread
    stop_lifecycle_monitor()
    ev = threading.Event()
    with _monitor_guard:
        _monitor_event = ev

    def _loop() -> None:
        while not ev.wait(max(0.01, float(interval))):
            try:
                lifecycle_tick()
            except Exception:  # noqa: BLE001
                pass

    t = threading.Thread(target=_loop, name="cutline-tts-lifecycle", daemon=True)
    with _monitor_guard:
        _monitor_thread = t
    t.start()
    return ev


def stop_lifecycle_monitor() -> None:
    global _monitor_event, _monitor_thread
    with _monitor_guard:
        ev = _monitor_event
        _monitor_event = None
        t = _monitor_thread
        _monitor_thread = None
    if ev is not None:
        ev.set()
    if t is not None and t.is_alive() and t is not threading.current_thread():
        t.join(timeout=1.0)


def list_voices(provider: dict, *, timeout: float | None = None) -> dict:
    """声一覧（対応プロバイダのみ）。irodori-openai は GET /v1/audio/voices（OpenAI list 形式）を読む。"""
    if str(provider.get("id") or "") == "irodori-cpu":
        return tts_cpu.list_voices(str(provider.get("id")))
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
            # 実 Irodori: {"object":"list","data":[{"id":"none","object":"voice",...}]}。
            # 旧モックの {"voices":[...]} も後方互換で読む。
            items = data.get("data") or data.get("voices") or data.get("items") or []
        voices = []
        seen = set()
        for it in items or []:
            vid = ""
            name = ""
            if isinstance(it, str):
                vid = it.strip()
                name = vid
            elif isinstance(it, dict):
                vid = str(it.get("id") or it.get("voice_id") or it.get("name") or "").strip()
                name = str(it.get("name") or it.get("display_name") or it.get("label") or vid).strip()
            if not vid or vid in seen:
                continue
            seen.add(vid)
            if vid == "none" and (not name or name == "none"):
                name = "指定なし（none）"
            voices.append({"id": vid, "name": name or vid})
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
    pid = provider["id"]
    if pid == "irodori-cpu":
        if mode != "id":
            raise TtsError("invalid_config", "irodori-cpu は登録済みの声（voice_mode=id）のみ対応しています")
        st = tts_cpu.status()
        if st.get("running") and tts_cpu.is_healthy():
            tts_cpu.touch()
            provider = {**provider, "base_url": str(st.get("base_url") or "")}
        else:
            err = tts_cpu.preflight_existing_error()
            if err is not None:
                raise TtsError(err.state, err.message, detail=err.detail)
            starting = bool(st.get("starting"))
            msg = ("サーバーを起動中です。起動完了までお待ちください" if starting
                   else "サーバーが停止しています。起動してから試聴してください")
            extra = {"running": False, "starting": starting, "started_by_us": bool(st.get("started_by_us"))}
            if st.get("start_error"):
                extra["start_error"] = str(st["start_error"])
            raise TtsError("not_running", msg, extra=extra)
    else:
        has_start = bool(provider.get("start_command"))
        probe = _probe_provider(provider, timeout=_probe_timeout())
        if not probe.get("ok"):
            now = _now()
            if has_start:
                st = _update_lifecycle(pid, last_used=now, running=False, running_checked_at=now, last_probe_ok=False)
                starting = bool(st.get("starting"))
                msg = ("サーバーを起動中です。起動完了までお待ちください" if starting
                       else "サーバーが停止しています。起動してから試聴してください")
                extra = {"running": False, "starting": starting, "started_by_us": bool(st.get("started_by_us"))}
                if st.get("start_error"):
                    extra["start_error"] = st["start_error"]
                raise TtsError("not_running", msg, extra=extra)
            _update_lifecycle(pid, last_used=now, running=False, running_checked_at=now, last_probe_ok=False)
            raise TtsError(
                probe.get("state") or "unreachable",
                probe.get("message") or _MSG_UNREACHABLE,
                http_status=probe.get("http_status"),
                detail=probe.get("detail") or "",
            )
        _update_lifecycle(pid, last_used=_now(), running=True, running_checked_at=_now(), last_probe_ok=True)
    raw = synthesize(provider, tts, PREVIEW_TEXT, timeout=timeout if timeout is not None else PREVIEW_TIMEOUT, _skip_ready=True)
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
    if pid == "irodori-cpu":
        if mode != "id":
            raise ValueError("irodori-cpu は登録済みの声（voice_mode=id）のみ対応しています")
        if not out.get("voice"):
            raise ValueError("meta.tts.voice が必要です（irodori-cpu の登録名、例: qwen-ref）")
        out.pop("voice_caption", None)
        out.pop("style_caption", None)
        out.pop("ref_wav", None)
        out.pop("instruct", None)
        out["model"] = out.get("model", "")
        return out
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
            out["voice"] = "none"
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
