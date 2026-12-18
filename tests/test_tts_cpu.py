"""server/tts_cpu.py の単体テスト（実ネットワーク・実モデル・実バイナリ不使用）。"""
from __future__ import annotations

import hashlib
import io
import json
import os
import socket
import stat
import sys
import tarfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SERVER_DIR = ROOT / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import tts_cpu  # noqa: E402


def _clean_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("CUTLINE_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CUTLINE_IRODORI_CPU_CACHE_DIR", str(tmp_path / "cache"))
    for key in ("CUTLINE_IRODORI_CPU_BIN", "CUTLINE_IRODORI_CPU_MODEL", "CUTLINE_IRODORI_CPU_RELEASE"):
        monkeypatch.delenv(key, raising=False)


def _no_proc() -> None:
    tts_cpu.stop_server()


def test_binary_resolution_precedence_and_errors(monkeypatch, tmp_path):
    _clean_env(monkeypatch, tmp_path)
    data_bin = tts_cpu.bin_path()
    data_bin.parent.mkdir(parents=True, exist_ok=True)
    data_bin.write_text("#!/bin/sh\nexit 0\n")
    data_bin.chmod(0o644)
    with pytest.raises(tts_cpu.TtsCpuError) as ei:
        tts_cpu.resolve_binary(download=False)
    assert ei.value.state == "binary_invalid"
    assert "実行" in ei.value.message
    data_bin.chmod(0o755)
    assert tts_cpu.resolve_binary(download=False) == data_bin

    # 明示 env はデータ配置より優先される。無い場合は not_installed で即エラー（download しない）
    missing = tmp_path / "explicit-missing"
    monkeypatch.setenv("CUTLINE_IRODORI_CPU_BIN", str(missing))
    with pytest.raises(tts_cpu.TtsCpuError) as ei:
        tts_cpu.resolve_binary(download=True)
    assert ei.value.state == "not_installed"
    assert "見つかりません" in ei.value.message
    assert not missing.exists()
    err = tts_cpu.preflight_existing_error()
    assert err is not None and err.state == "not_installed"
    # preflight_start_error は明示 env 不正を即時エラーにする
    serr = tts_cpu.preflight_start_error()
    assert serr is not None and serr.state == "not_installed"
    res = tts_cpu.start_async({"id": "irodori-cpu"})
    assert res.get("ok") is False and res.get("state") == "not_installed"

    explicit = tmp_path / "explicit-bin"
    explicit.write_text("#!/bin/sh\nexit 0\n")
    explicit.chmod(0o755)
    monkeypatch.setenv("CUTLINE_IRODORI_CPU_BIN", str(explicit))
    assert tts_cpu.resolve_binary(download=True) == explicit


def test_download_failure_offline_is_explicit_and_no_file(monkeypatch, tmp_path):
    _clean_env(monkeypatch, tmp_path)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    monkeypatch.setenv("CUTLINE_IRODORI_CPU_RELEASE", f"http://127.0.0.1:{port}/v0.2.0")
    with pytest.raises(tts_cpu.TtsCpuError) as ei:
        tts_cpu.resolve_binary(download=True)
    assert ei.value.state == "download_failed"
    assert "オフライン" in ei.value.message
    assert not tts_cpu.bin_path().exists()


def _fake_tarball(content: bytes) -> bytes:
    bio = io.BytesIO()
    with tarfile.open(fileobj=bio, mode="w:gz") as tf:
        info = tarfile.TarInfo("irodori-cpu")
        info.size = len(content)
        info.mode = 0o755
        tf.addfile(info, io.BytesIO(content))
    return bio.getvalue()


def test_download_verifies_sha256_and_installs(monkeypatch, tmp_path):
    _clean_env(monkeypatch, tmp_path)
    tar_bytes = _fake_tarball(b"FAKEBINARY")
    good = hashlib.sha256(tar_bytes).hexdigest()
    asset = "irodori-cpu-0.2.0-linux-x64.tar.gz"
    sums = f"{good}  {asset}\n"
    monkeypatch.setattr(tts_cpu, "_platform_tag", lambda: "linux-x64")
    monkeypatch.setattr(tts_cpu, "_release_info", lambda: ("http://mock.invalid/v0.2.0", "v0.2.0"))

    # SHA256 不一致: binary_invalid 相当の download_failed、ファイルを残さない
    monkeypatch.setattr(tts_cpu, "_fetch_url", lambda url, limit: ((("0" * 64) + f"  {asset}\n").encode()) if url.endswith("SHA256SUMS") else tar_bytes)
    with pytest.raises(tts_cpu.TtsCpuError) as ei:
        tts_cpu.resolve_binary(download=True)
    assert ei.value.state == "download_failed"
    assert "SHA256" in ei.value.message
    assert not tts_cpu.bin_path().exists()

    # 正しい SHA256: 展開して実行可能なバイナリを配置
    monkeypatch.setattr(tts_cpu, "_fetch_url", lambda url, limit: sums.encode() if url.endswith("SHA256SUMS") else tar_bytes)
    p = tts_cpu.resolve_binary(download=True)
    assert p == tts_cpu.bin_path() and p.is_file()
    assert p.read_bytes() == b"FAKEBINARY"
    assert os.access(p, os.X_OK)
    assert stat.S_IMODE(p.stat().st_mode) & 0o111


def test_start_timeout_is_explicit_and_process_stopped(monkeypatch, tmp_path):
    _clean_env(monkeypatch, tmp_path)
    cache = Path(os.environ["CUTLINE_IRODORI_CPU_CACHE_DIR"]) / "speech.cpp" / "models" / "mock"
    cache.mkdir(parents=True)
    (cache / "Irodori-TTS-1.3B-MF-v5-Q8_0.gguf").write_bytes(b"FAKEMODEL")
    fake = tmp_path / "slow-irodori-cpu"
    fake.write_text("#!/bin/sh\nexec sleep 30\n")
    fake.chmod(0o755)
    monkeypatch.setenv("CUTLINE_IRODORI_CPU_BIN", str(fake))
    monkeypatch.setattr(tts_cpu, "_POLL_INTERVAL", 0.03)
    try:
        t0 = time.time()
        res = tts_cpu.ensure_running({"id": "irodori-cpu", "start_timeout_seconds": 1})
        elapsed = time.time() - t0
        assert res.get("ok") is False
        assert res.get("state") == "start_timeout"
        assert "タイムアウト" in res.get("message", "")
        assert 0.8 <= elapsed < 4.0
        assert tts_cpu.status().get("running") is False
        res2 = tts_cpu.start_async({"id": "irodori-cpu", "start_timeout_seconds": 1})
        assert res2.get("ok") is True and res2.get("state") == "starting"
        # バックグラウンド起動を待って失敗状態になり、serve は残らないことを確認
        deadline = time.time() + 5
        while time.time() < deadline:
            st = tts_cpu.status()
            if not st.get("starting"):
                break
            time.sleep(0.05)
        st = tts_cpu.status()
        assert st.get("starting") is False and st.get("running") is False
        assert "タイムアウト" in st.get("start_error", "")
    finally:
        _no_proc()


def test_serve_command_explicitly_binds_loopback_host(monkeypatch, tmp_path):
    _clean_env(monkeypatch, tmp_path)
    cache = Path(os.environ["CUTLINE_IRODORI_CPU_CACHE_DIR"]) / "speech.cpp" / "models" / "mock"
    cache.mkdir(parents=True)
    (cache / "Irodori-TTS-1.3B-MF-v5-Q8_0.gguf").write_bytes(b"FAKEMODEL")
    argv_log = tmp_path / "argv.jsonl"
    monkeypatch.setenv("ARGV_LOG", str(argv_log))
    fake = tmp_path / "record-irodori-cpu"
    fake.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "with open(os.environ['ARGV_LOG'], 'a', encoding='utf-8') as f:\n"
        "    f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
        "sys.exit(7)\n"
    )
    fake.chmod(0o755)
    monkeypatch.setenv("CUTLINE_IRODORI_CPU_BIN", str(fake))
    try:
        res = tts_cpu.ensure_running({"id": "irodori-cpu", "start_timeout_seconds": 3})
        assert res.get("ok") is False and res.get("state") == "start_failed"
        args = json.loads(argv_log.read_text(encoding="utf-8").splitlines()[-1])
        assert args[:4] == ["serve", "irodori-tts-v5-mf", "--host", "127.0.0.1"]
        assert args[4] == "--port" and args[5].isdigit()
    finally:
        _no_proc()


def test_fetch_url_rejects_redirects_for_sums_and_tarball(monkeypatch, tmp_path):
    _clean_env(monkeypatch, tmp_path)
    hits: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            hits.append(self.path)
            if self.path.startswith("/target"):
                body = b"TARGET"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(302)
            self.send_header("Location", "/target")
            self.send_header("Content-Length", "0")
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    try:
        for path in ("/SHA256SUMS", "/irodori-cpu-0.2.0-linux-x64.tar.gz"):
            with pytest.raises(tts_cpu.TtsCpuError) as ei:
                tts_cpu._fetch_url(base + path, limit=1024)
            err = ei.value
            assert err.state == "download_failed"
            assert "リダイレクト" in err.message
            assert base not in err.message and base not in err.detail
            assert "127.0.0.1" not in err.message and "127.0.0.1" not in err.detail
        assert hits == ["/SHA256SUMS", "/irodori-cpu-0.2.0-linux-x64.tar.gz"]
    finally:
        srv.shutdown()
        srv.server_close()
