"""Cutline 内蔵 TTS（irodori-cpu）の配置・モデル/声・serve プロセス管理。

- データ配置: ``<CUTLINE_DATA_DIR>/tts/irodori-cpu/{bin,voices,serve.log}``
- バイナリ解決: ``CUTLINE_IRODORI_CPU_BIN`` → ``<data>/.../bin/irodori-cpu`` → ``~/.local/bin/irodori-cpu``
  → GitHub Releases ``nyosegawa/irodori-cpu`` の tarball（SHA256SUMS 照合）。
- モデル: ``~/.cache/speech.cpp/models`` に既にあれば利用、無ければ ``pull irodori-tts-v5-mf``。
- 声: ``voices/*.wav`` から ``<name>.voice.gguf`` を生成し ``serve --add-voice name=gguf`` で登録。
- serve は 127.0.0.1 の空きポートで1本だけ起動し、ヘルス確認・アイドル停止・ログを管理する。
- このモジュールは tts.py から使われる（逆依存しない）。ネットワークは未導入時の取得だけ。
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import platform
import re
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

PROVIDER_ID = "irodori-cpu"
MODEL_NAME = "irodori-tts-v5-mf"
DEFAULT_RELEASE = "v0.2.0"
RELEASE_REPO = "https://github.com/nyosegawa/irodori-cpu/releases/download"
DEFAULT_START_TIMEOUT = 300
DEFAULT_IDLE_STOP = 600
_DOWNLOAD_TIMEOUT = 60.0
_PULL_TIMEOUT = 1800.0
_VOICE_TIMEOUT = 300.0
_SERVE_STOP_TIMEOUT = 5.0
_POLL_INTERVAL = 0.15
_SHA256SUMS_MAX = 1024 * 1024
_ASSET_MAX = 64 * 1024 * 1024

_clock = time.time
_sleep = time.sleep

_lock = threading.RLock()
_run_lock = threading.Lock()
_state: dict = {
    "key": "",
    "proc": None,
    "port": 0,
    "base_url": "",
    "running": False,
    "starting": False,
    "start_error": "",
    "started_by_us": False,
    "last_used": None,
    "started_at": None,
    "stopped_at": None,
}
_start_thread: threading.Thread | None = None


class TtsCpuError(Exception):
    def __init__(self, state: str, message: str, detail: str = ""):
        super().__init__(message)
        self.state = state
        self.message = message
        self.detail = detail


# ---------------------------------------------------------------- paths


def _data_dir() -> Path:
    return Path(os.environ.get("CUTLINE_DATA_DIR") or (Path.home() / ".hermes" / "cutline")).expanduser()


def base_dir() -> Path:
    return _data_dir() / "tts" / PROVIDER_ID


def bin_path() -> Path:
    suffix = ".exe" if os.name == "nt" else ""
    return base_dir() / "bin" / f"irodori-cpu{suffix}"


def voices_dir() -> Path:
    return base_dir() / "voices"


def serve_log_path() -> Path:
    return base_dir() / "serve.log"


def cache_models_dir() -> Path:
    """speech.cpp のモデルキャッシュ。テスト/隔離用に env で上書きできる。"""
    override = os.environ.get("CUTLINE_IRODORI_CPU_CACHE_DIR")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".cache" / "speech.cpp" / "models"


# ---------------------------------------------------------------- errors/output


def _run_binary(argv: list[str], *, timeout: float, state: str, message: str) -> subprocess.CompletedProcess:
    """argv を shell 無しで実行する。失敗時はコマンド内容を応答に含めない。"""
    try:
        cp = subprocess.run(
            list(argv), shell=False, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            timeout=timeout, check=False,
        )
    except subprocess.TimeoutExpired:
        raise TtsCpuError(state, message + "（タイムアウト）") from None
    except OSError as exc:
        raise TtsCpuError("binary_invalid", "irodori-cpu バイナリを実行できませんでした", detail=str(exc)[:200]) from None
    if cp.returncode != 0:
        detail = (cp.stderr or cp.stdout or "").strip()[-300:]
        raise TtsCpuError(state, message, detail=detail)
    return cp


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # ダウンロードは 3xx を失敗扱いにする（取得先・URL をエラーに含めない）
        raise urllib.error.HTTPError(req.full_url, code, "redirect blocked", headers, fp)


def _fetch_url(url: str, *, limit: int, timeout: float = _DOWNLOAD_TIMEOUT) -> bytes:
    try:
        opener = urllib.request.build_opener(_NoRedirect())
        with opener.open(url, timeout=timeout) as resp:
            data = resp.read(limit + 1)
    except urllib.error.HTTPError as exc:
        if 300 <= exc.code < 400:
            raise TtsCpuError(
                "download_failed",
                "irodori-cpu のダウンロードに失敗しました（リダイレクトは追従しません）",
            ) from None
        raise TtsCpuError("download_failed", f"irodori-cpu のダウンロードに失敗しました（HTTP {exc.code}）") from None
    except Exception:  # noqa: BLE001
        raise TtsCpuError(
            "download_failed",
            "irodori-cpu のダウンロードに失敗しました（オフラインまたはネットワークを確認してください）",
        ) from None
    if len(data) > limit:
        raise TtsCpuError("download_failed", "irodori-cpu のダウンロードサイズが上限を超えました")
    return data


# ---------------------------------------------------------------- binary


def _is_executable(p: Path) -> bool:
    return p.is_file() and os.access(str(p), os.X_OK)


def _existing_binary() -> Path | None:
    explicit = os.environ.get("CUTLINE_IRODORI_CPU_BIN")
    if explicit and explicit.strip():
        p = Path(explicit).expanduser()
        if not p.is_file():
            raise TtsCpuError(
                "not_installed",
                f"irodori-cpu バイナリが見つかりません: {p}（CUTLINE_IRODORI_CPU_BIN を確認するか、オフラインの場合は配置してください）",
            )
        if not os.access(str(p), os.X_OK):
            raise TtsCpuError("binary_invalid", f"irodori-cpu バイナリを実行できません（実行権限を確認）: {p}")
        return p
    for p in (bin_path(), Path.home() / ".local" / "bin" / f"irodori-cpu{'.exe' if os.name == 'nt' else ''}"):
        if p.is_file():
            if not os.access(str(p), os.X_OK):
                raise TtsCpuError("binary_invalid", f"irodori-cpu バイナリを実行できません（実行権限を確認）: {p}")
            return p
    return None


def _platform_tag() -> str:
    sys_name = sys.platform.lower()
    machine = platform.machine().lower()
    if sys_name.startswith("linux"):
        if machine in ("x86_64", "amd64"):
            return "linux-x64"
        if machine in ("aarch64", "arm64"):
            return "linux-arm64"
    if sys_name == "darwin" and machine in ("arm64", "aarch64"):
        return "macos-arm64"
    raise TtsCpuError(
        "binary_invalid",
        f"この環境（{sys_name}/{machine}）向けの irodori-cpu バイナリは提供されていません。CUTLINE_IRODORI_CPU_BIN で実行ファイルを指定してください",
    )


def _release_info() -> tuple[str, str]:
    """(release base URL, tag) を返す。CUTLINE_IRODORI_CPU_RELEASE はタグまたは URL を上書きできる。"""
    raw = (os.environ.get("CUTLINE_IRODORI_CPU_RELEASE") or DEFAULT_RELEASE).strip()
    if raw.startswith(("http://", "https://")):
        base = raw.rstrip("/")
        tag = base.rsplit("/", 1)[-1]
        return base, tag
    tag = raw if raw.startswith("v") else "v" + raw
    return f"{RELEASE_REPO}/{tag}", tag


def _parse_sha256sums(text: str, asset: str) -> str:
    for line in text.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2:
            h, name = parts[0], parts[-1].lstrip("*")
            if Path(name).name == asset and re.fullmatch(r"[0-9a-fA-F]{64}", h):
                return h.lower()
    raise TtsCpuError("download_failed", f"irodori-cpu の SHA256SUMS に {asset} が見つかりません")


def _download_binary() -> Path:
    platform_tag = _platform_tag()
    base, tag = _release_info()
    version = tag[1:] if tag.startswith("v") else tag
    asset = f"irodori-cpu-{version}-{platform_tag}.tar.gz"
    sums = _fetch_url(f"{base}/SHA256SUMS", limit=_SHA256SUMS_MAX).decode("utf-8", "replace")
    expected = _parse_sha256sums(sums, asset)
    data = _fetch_url(f"{base}/{asset}", limit=_ASSET_MAX)
    actual = hashlib.sha256(data).hexdigest().lower()
    if actual != expected:
        raise TtsCpuError("download_failed", "irodori-cpu のダウンロードを検証できませんでした（SHA256 不一致）")
    binary = None
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tf:
            for member in tf.getmembers():
                if not member.isfile():
                    continue
                if Path(member.name).name in ("irodori-cpu", "irodori-cpu.exe"):
                    fh = tf.extractfile(member)
                    if fh is not None:
                        binary = fh.read(_ASSET_MAX + 1)
                    break
    except (tarfile.TarError, EOFError) as exc:
        raise TtsCpuError("binary_invalid", "irodori-cpu の配布アーカイブを展開できませんでした", detail=str(exc)[:200]) from None
    if not binary or len(binary) > _ASSET_MAX:
        raise TtsCpuError("binary_invalid", "irodori-cpu の配布アーカイブに実行ファイルがありません")
    dest = bin_path()
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f".{dest.name}.tmp-{os.getpid()}-{threading.get_ident()}")
    try:
        tmp.write_bytes(binary)
        os.chmod(tmp, 0o755)
        os.replace(tmp, dest)
    except OSError as exc:
        raise TtsCpuError("binary_invalid", "irodori-cpu を配置できませんでした", detail=str(exc)[:200]) from None
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
    return dest


def resolve_binary(*, download: bool = True) -> Path:
    existing = _existing_binary()
    if existing is not None:
        return existing
    if not download:
        raise TtsCpuError(
            "not_installed",
            "irodori-cpu が見つかりません。初回起動時に GitHub Releases から自動取得します（オフラインの場合、CUTLINE_IRODORI_CPU_BIN を手動で配置してください）",
        )
    return _download_binary()


def preflight_existing_error() -> TtsCpuError | None:
    """download を行わずに、現在利用できるバイナリの有無・妥当性を返す。"""
    try:
        resolve_binary(download=False)
    except TtsCpuError as exc:
        return exc
    return None


def preflight_start_error() -> TtsCpuError | None:
    """start の即時エラー判定。明示された env が不正なら即時、未配置なら取得をバックグラウンドで許可。"""
    explicit = os.environ.get("CUTLINE_IRODORI_CPU_BIN")
    if explicit and explicit.strip():
        try:
            resolve_binary(download=False)
        except TtsCpuError as exc:
            return exc
        return None
    try:
        existing = _existing_binary()
        if existing is None:
            _platform_tag()
    except TtsCpuError as exc:
        return exc
    return None


# ---------------------------------------------------------------- model / voices


def _looks_like_model(p: Path) -> bool:
    n = p.name.lower()
    return "irodori" in n and "v5" in n and "q8_0" in n and ("mf" in n or "small" in n)


def cached_model() -> Path | None:
    override = os.environ.get("CUTLINE_IRODORI_CPU_MODEL")
    if override and override.strip():
        p = Path(override).expanduser()
        return p if p.is_file() else None
    root = cache_models_dir()
    if not root.is_dir():
        return None
    try:
        for p in sorted(root.rglob("*.gguf")):
            if p.is_file() and _looks_like_model(p):
                return p
    except OSError:
        return None
    return None


def ensure_model(binary: Path) -> None:
    if cached_model() is not None:
        return
    _run_binary(
        [str(binary), "pull", MODEL_NAME],
        timeout=_PULL_TIMEOUT,
        state="model_download_failed",
        message="内蔵 TTS モデル（irodori-tts-v5-mf・約1.7GB）の取得に失敗しました。オフラインの場合はネットワークを確認し、キャッシュ済みモデルを利用してください",
    )


def _clean_voice_name(stem: str) -> str:
    name = str(stem or "").strip()
    if not name or name == "none" or "=" in name or any(ord(c) < 32 or ord(c) == 127 for c in name) or len(name) > 80:
        raise TtsCpuError("voice_failed", "声ファイル名が不正です（名前は1〜80文字で '='・制御文字を含めない）")
    return name


def _voice_pairs() -> list[tuple[str, Path, Path]]:
    d = voices_dir()
    if not d.is_dir():
        return []
    out: list[tuple[str, Path, Path]] = []
    for wav in sorted(d.glob("*.wav")):
        if not wav.is_file():
            continue
        try:
            name = _clean_voice_name(wav.stem)
        except TtsCpuError:
            continue
        out.append((name, wav, d / f"{name}.voice.gguf"))
    return out


def list_voices(provider_id: str = PROVIDER_ID) -> dict:
    """登録済みの声（ローカル voices/*.wav）を Irodori 互換形式で返す。"""
    voices = [{"id": "none", "name": "指定なし（none）"}]
    for name, _wav, _gguf in _voice_pairs():
        voices.append({"id": name, "name": name})
    return {"ok": True, "supported": True, "voices": voices, "providerId": provider_id}


def ensure_voice_files(binary: Path) -> list[tuple[str, Path]]:
    """voices/<name>.wav から未生成の <name>.voice.gguf を作り、(name, gguf) を返す。"""
    voices_dir().mkdir(parents=True, exist_ok=True)
    out: list[tuple[str, Path]] = []
    for name, wav, gguf in _voice_pairs():
        if not (gguf.is_file() and gguf.stat().st_size > 0):
            tmp = gguf.with_name(f".{name}.tmp-{os.getpid()}-{threading.get_ident()}.voice.gguf")
            try:
                _run_binary(
                    [str(binary), "voice", "--model", MODEL_NAME, str(wav), str(tmp)],
                    timeout=_VOICE_TIMEOUT,
                    state="voice_failed",
                    message=f"声ファイル（{name}）の生成に失敗しました。voices/{name}.wav を確認してください",
                )
                if not tmp.is_file() or tmp.stat().st_size == 0:
                    raise TtsCpuError("voice_failed", f"声ファイル（{name}）を生成できませんでした")
                os.replace(tmp, gguf)
            finally:
                try:
                    if tmp.exists():
                        tmp.unlink()
                except OSError:
                    pass
        out.append((name, gguf))
    return out


# ---------------------------------------------------------------- serve process


def _start_timeout(provider: dict | None) -> int:
    try:
        val = int((provider or {}).get("start_timeout_seconds", DEFAULT_START_TIMEOUT))
    except (TypeError, ValueError):
        val = DEFAULT_START_TIMEOUT
    return max(1, min(600, val))


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _health(port: int, timeout: float = 1.0) -> bool:
    if not port:
        return False
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=timeout) as resp:
            if resp.status != 200:
                return False
            body = resp.read(4096)
        try:
            obj = json.loads(body.decode("utf-8"))
            return isinstance(obj, dict) and str(obj.get("status", "ok")).lower() == "ok"
        except Exception:  # noqa: BLE001
            return True
    except Exception:  # noqa: BLE001
        return False


def _proc_alive_locked() -> bool:
    proc = _state.get("proc")
    return proc is not None and proc.poll() is None


def status() -> dict:
    """非ブロッキングの現在状態（running/starting/start_error/base_url 等）。"""
    with _lock:
        proc = _state.get("proc")
        if proc is not None and proc.poll() is not None:
            if _state.get("running") and not _state.get("starting"):
                _state["start_error"] = "irodori-cpu が停止しました"
            _state.update(proc=None, running=False, starting=False, base_url="", port=0)
        running = bool(_state.get("running") and _proc_alive_locked())
        return {
            "running": running,
            "starting": bool(_state.get("starting")),
            "start_error": str(_state.get("start_error") or ""),
            "started_by_us": bool(_state.get("started_by_us")),
            "last_used": _state.get("last_used"),
            "base_url": str(_state.get("base_url") or "") if running else "",
            "port": int(_state.get("port") or 0) if running else 0,
            "started_at": _state.get("started_at"),
            "stopped_at": _state.get("stopped_at"),
        }


def is_healthy(timeout: float = 0.6) -> bool:
    with _lock:
        st = status()
    return bool(st.get("running") and _health(int(st.get("port") or 0), timeout=timeout))


def touch() -> None:
    with _lock:
        if _state.get("running"):
            _state["last_used"] = _clock()


def _terminate_locked(timeout: float = _SERVE_STOP_TIMEOUT, *, keep_starting: bool = False) -> None:
    proc = _state.get("proc")
    if proc is not None:
        try:
            if proc.poll() is None:
                proc.terminate()
                deadline = _clock() + timeout
                while proc.poll() is None and _clock() < deadline:
                    _sleep(0.05)
                if proc.poll() is None:
                    proc.kill()
                try:
                    proc.wait(timeout=1.0)
                except Exception:  # noqa: BLE001
                    pass
        except Exception:  # noqa: BLE001
            pass
    update = dict(proc=None, port=0, base_url="", running=False, started_by_us=False, stopped_at=_clock())
    if not keep_starting:
        update["starting"] = False
    _state.update(**update)


def stop_server() -> bool:
    """内蔵 serve を停止する（停止済みなら False）。"""
    with _run_lock:
        with _lock:
            had = _state.get("proc") is not None or bool(_state.get("running"))
            _terminate_locked()
            return had


def _start_server_locked(provider: dict | None, timeout: int) -> tuple[str, bool]:
    """_run_lock を持った状態で呼ぶ。既に起動中なら (base_url, False)。"""
    with _lock:
        proc = _state.get("proc")
        port = int(_state.get("port") or 0)
        running = bool(_state.get("running") and proc is not None and proc.poll() is None)
        base_url = str(_state.get("base_url") or "")
    if running and port and _health(port, timeout=0.5):
        touch()
        return base_url, False
    if proc is not None:
        with _lock:
            _terminate_locked()

    key = str(base_dir())
    with _lock:
        _state.update(key=key, starting=True, running=False, start_error="", started_at=_clock(), last_used=_clock())
    try:
        binary = resolve_binary()
        ensure_model(binary)
        voice_entries = ensure_voice_files(binary)
        port = _free_port()
        cmd = [str(binary), "serve", MODEL_NAME, "--host", "127.0.0.1", "--port", str(port)]
        for name, gguf in voice_entries:
            cmd += ["--add-voice", f"{name}={gguf}"]
        log_path = serve_log_path()
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_fh = log_path.open("ab")
        try:
            popen_kwargs: dict = dict(
                cwd=str(base_dir()), stdin=subprocess.DEVNULL, stdout=log_fh, stderr=subprocess.STDOUT,
                close_fds=True,
            )
            if os.name == "nt":
                popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)
            else:
                popen_kwargs["start_new_session"] = True
            proc = subprocess.Popen(cmd, **popen_kwargs)
        finally:
            log_fh.close()
        with _lock:
            _state.update(proc=proc, port=port, base_url=f"http://127.0.0.1:{port}")
        deadline = _clock() + timeout
        while True:
            rc = proc.poll()
            if rc is not None:
                raise TtsCpuError("start_failed", f"irodori-cpu の起動に失敗しました（終了コード {rc}）。serve.log を確認してください")
            if _health(port, timeout=0.4):
                base_url = f"http://127.0.0.1:{port}"
                now = _clock()
                with _lock:
                    _state.update(
                        running=True, starting=False, start_error="", started_by_us=True,
                        last_used=now, base_url=base_url,
                    )
                return base_url, True
            if _clock() >= deadline:
                with _lock:
                    # starting/start_error は outer except で同時に更新する（途中状態を見せない）
                    _terminate_locked(keep_starting=True)
                raise TtsCpuError("start_timeout", f"irodori-cpu の起動がタイムアウトしました（{timeout}秒）")
            _sleep(_POLL_INTERVAL)
    except TtsCpuError as exc:
        with _lock:
            _state.update(starting=False, running=False, start_error=exc.message, started_by_us=False, base_url="", port=0, proc=None)
        raise
    except Exception as exc:  # noqa: BLE001
        with _lock:
            _terminate_locked(keep_starting=True)
            _state.update(starting=False, running=False, start_error="irodori-cpu を起動できませんでした", started_by_us=False, base_url="", port=0, proc=None)
        raise TtsCpuError("start_failed", "irodori-cpu を起動できませんでした", detail=str(exc)[:200]) from None


def ensure_running(provider: dict | None = None, purpose: str = "unknown") -> dict:
    """同期で serve を ready にする。戻り値は tts.ensure_ready 互換の辞書。"""
    timeout = _start_timeout(provider)
    with _run_lock:
        with _lock:
            st = status()
            if st.get("running") and _health(int(st.get("port") or 0), timeout=0.6):
                touch()
                return {
                    "ok": True, "started": False, "start_attempted": False, "waited_seconds": 0.0,
                    "running": True, "starting": False, "started_by_us": bool(st.get("started_by_us")),
                    "base_url": st.get("base_url") or "",
                    "start_timeout_seconds": timeout, "purpose": purpose,
                }
        t0 = _clock()
        try:
            base_url, started = _start_server_locked(provider, timeout)
        except TtsCpuError as exc:
            return {
                "ok": False, "state": exc.state, "message": exc.message, "detail": exc.detail,
                "http_status": None, "started": False, "start_attempted": True,
                "waited_seconds": round(max(0.0, _clock() - t0), 3), "running": False,
                "starting": False, "started_by_us": False, "has_start_command": True,
                "start_timeout_seconds": timeout, "purpose": purpose,
            }
        st = status()
        return {
            "ok": True, "started": bool(started), "start_attempted": True,
            "waited_seconds": round(max(0.0, _clock() - t0), 3),
            "check": {"ok": True, "state": "ok", "message": "接続OK・合成未確認", "http_status": 200},
            "running": True, "starting": False, "started_by_us": bool(st.get("started_by_us")),
            "base_url": base_url, "start_timeout_seconds": timeout, "purpose": purpose,
        }


def start_async(provider: dict | None = None) -> dict:
    """非同期起動を開始する（既存 TTS の POST /api/tts/start と同型）。"""
    global _start_thread
    provider = dict(provider or {})
    timeout = _start_timeout(provider)
    err = preflight_start_error()
    if err is not None:
        return {
            "ok": False, "state": err.state, "message": err.message, "detail": err.detail,
            "running": False, "starting": False, "started": False, "providerId": PROVIDER_ID,
        }
    with _lock:
        if _state.get("starting"):
            return {
                "ok": True, "state": "starting", "running": False, "starting": True, "started": False,
                "already_starting": True, "providerId": PROVIDER_ID, "start_timeout_seconds": timeout,
            }
        st = status()
        if st.get("running"):
            touch()
            return {
                "ok": True, "state": "running", "running": True, "starting": False, "started": False,
                "started_by_us": bool(st.get("started_by_us")), "providerId": PROVIDER_ID,
                "start_timeout_seconds": timeout,
            }
        _state.update(starting=True, running=False, start_error="", last_used=_clock(), started_at=_clock())

        def _worker() -> None:
            global _start_thread
            try:
                res = ensure_running(provider, "start")
                if not res.get("ok"):
                    with _lock:
                        _state.update(starting=False, running=False, start_error=str(res.get("message") or "起動に失敗しました"))
            except TtsCpuError as exc:
                with _lock:
                    _state.update(starting=False, running=False, start_error=exc.message)
            except Exception:  # noqa: BLE001
                with _lock:
                    _state.update(starting=False, running=False, start_error="irodori-cpu を起動できませんでした")
            finally:
                with _lock:
                    _start_thread = None

        t = threading.Thread(target=_worker, name="cutline-irodori-cpu-start", daemon=True)
        _start_thread = t
        t.start()
    return {
        "ok": True, "state": "starting", "running": False, "starting": True, "started": False,
        "providerId": PROVIDER_ID, "start_timeout_seconds": timeout,
    }


def idle_stop_tick(*, now: float | None = None, idle_stop_seconds: int = DEFAULT_IDLE_STOP) -> dict:
    """アイドル時間を超えた起動を停止する（1 tick）。"""
    try:
        idle = int(idle_stop_seconds)
    except (TypeError, ValueError):
        idle = DEFAULT_IDLE_STOP
    if idle <= 0:
        return {"stopped": False, "error": ""}
    ts = _clock() if now is None else float(now)
    with _lock:
        st = status()
        if not st.get("running") or not st.get("started_by_us") or st.get("last_used") is None:
            return {"stopped": False, "error": ""}
        if ts - float(st["last_used"]) < idle:
            return {"stopped": False, "error": ""}
    with _run_lock:
        with _lock:
            st = status()
            if not st.get("running") or not st.get("started_by_us") or st.get("last_used") is None:
                return {"stopped": False, "error": ""}
            if ts - float(st["last_used"]) < idle:
                return {"stopped": False, "error": ""}
            _terminate_locked()
    return {"stopped": True, "error": ""}
