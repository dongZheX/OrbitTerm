#!/usr/bin/env python3
"""Zero-dependency standalone OrbitTerm Reverse WS Tunnel Agent (Python 3 stdlib only).

Allows any remote Linux/macOS machine (including fresh GPU servers without
JupyterLab or tornado installed) to join an OrbitTerm Multi-Host Hub over a
single outbound WebSocket connection (`/lab/api/node-tunnel`).

Supports:
- Persistent interactive POSIX PTY sessions (`create_terminal`, `delete_terminal`,
  multiplexed binary PTY streaming, resize, and plain-text ring-buffer history)
- Streaming command execution (`exec`)
- Foreground Guard (`targetMode=auto|shell|agent`) on `terminal_send`
- Read-only Agent Context extraction (`terminal_context`) without touching PTY stdin
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import collections
import fcntl
import glob
import hashlib
import json
import os
import pty
import re
import secrets
import shutil
import signal
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import termios
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_ANSI_ESCAPE_RE = re.compile(
    r"\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])"
)
_SHELL_NAMES = {"bash", "zsh", "sh", "fish", "dash", "ksh", "csh", "tcsh", "ash", "nu"}
_AGENT_HINTS: dict[str, tuple[str, ...]] = {
    "agy": ("agy", "antigravity"),
    "claude": ("claude",),
    "codex": ("codex",),
    "gemini": ("gemini",),
}
_SECRET_REDACT_RE = re.compile(
    r"((?:token|api[_-]?key|secret|password|authorization)\s*[:=]\s*['\"]?)"
    r"([A-Za-z0-9._\-/+=]{12,})",
    re.IGNORECASE,
)


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _sanitize_node_id(raw: str) -> str:
    cleaned = re.sub(r"[^a-z0-9_]+", "_", raw.strip().lower()).strip("_")
    return cleaned[:48] or "node"


def _encode_mux_frame(stream_id: str, payload: bytes) -> bytes:
    sid = stream_id.encode("utf-8")
    if len(sid) > 255:
        raise ValueError("stream_id too long")
    return bytes([len(sid)]) + sid + payload


def _decode_mux_frame(frame: bytes) -> tuple[str, bytes] | None:
    if not frame or len(frame) < 2:
        return None
    slen = frame[0]
    if len(frame) < 1 + slen:
        return None
    try:
        sid = frame[1 : 1 + slen].decode("utf-8")
    except UnicodeDecodeError:
        return None
    return sid, frame[1 + slen :]


def _redact_text(text: str) -> str:
    return _SECRET_REDACT_RE.sub(r"\1[REDACTED]", text)


def _detect_agent_kind(proc_name: str, cmdline: str) -> str | None:
    hay = f"{proc_name} {cmdline}".lower()
    for kind, hints in _AGENT_HINTS.items():
        if any(h in hay for h in hints):
            return kind
    return None


def _inspect_pid_tree(root_pid: int | None) -> dict[str, Any]:
    """Inspect shell PID to find cwd, foreground child process, and agent kind."""
    result: dict[str, Any] = {
        "cwd": None,
        "foregroundProcess": None,
        "hasActiveChild": False,
        "agentKind": None,
        "childPid": None,
    }
    if not root_pid or root_pid <= 0:
        return result

    # 1. Resolve CWD via /proc (Linux) or lsof (macOS)
    try:
        proc_cwd = f"/proc/{root_pid}/cwd"
        if os.path.exists(proc_cwd):
            result["cwd"] = os.readlink(proc_cwd)
        elif sys.platform == "darwin":
            out = subprocess.check_output(
                ["lsof", "-a", "-d", "cwd", "-p", str(root_pid), "-Fn"],
                stderr=subprocess.DEVNULL,
                timeout=1.5,
            ).decode("utf-8", errors="replace")
            for line in out.splitlines():
                if line.startswith("n"):
                    result["cwd"] = line[1:].strip()
                    break
    except Exception:
        pass

    # 2. Walk children via `ps`
    try:
        ps_out = subprocess.check_output(
            ["ps", "-eo", "pid=,ppid=,comm=,args="],
            stderr=subprocess.DEVNULL,
            timeout=1.5,
        ).decode("utf-8", errors="replace")
        children: dict[int, list[tuple[int, str, str]]] = collections.defaultdict(list)
        for line in ps_out.splitlines():
            parts = line.strip().split(None, 3)
            if len(parts) < 3:
                continue
            try:
                pid_i = int(parts[0])
                ppid_i = int(parts[1])
            except ValueError:
                continue
            comm = os.path.basename(parts[2])
            args = parts[3] if len(parts) > 3 else comm
            children[ppid_i].append((pid_i, comm, args))

        queue = list(children.get(root_pid, []))
        deepest: tuple[int, str, str] | None = None
        visited: set[int] = {root_pid}
        while queue:
            pid_i, comm, args = queue.pop(0)
            if pid_i in visited:
                continue
            visited.add(pid_i)
            deepest = (pid_i, comm, args)
            ak = _detect_agent_kind(comm, args)
            if ak and not result["agentKind"]:
                result["agentKind"] = ak
            for ch in children.get(pid_i, []):
                queue.append(ch)
        if deepest is not None:
            result["hasActiveChild"] = True
            result["childPid"] = deepest[0]
            result["foregroundProcess"] = deepest[1]
            if not result["agentKind"]:
                result["agentKind"] = _detect_agent_kind(deepest[1], deepest[2])
            # Prefer child cwd on Linux if available
            try:
                c_cwd = f"/proc/{deepest[0]}/cwd"
                if os.path.exists(c_cwd):
                    result["cwd"] = os.readlink(c_cwd)
            except Exception:
                pass
    except Exception:
        pass
    return result


def _collect_git_summary(cwd: str | None) -> dict[str, Any] | None:
    if not cwd or not os.path.isdir(cwd):
        return None
    try:
        branch = subprocess.check_output(
            ["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"],
            stderr=subprocess.DEVNULL,
            timeout=2.0,
        ).decode("utf-8", errors="replace").strip()
        status = subprocess.check_output(
            ["git", "-C", cwd, "status", "--porcelain=v1"],
            stderr=subprocess.DEVNULL,
            timeout=2.0,
        ).decode("utf-8", errors="replace")
        dirty_files = [ln.strip() for ln in status.splitlines() if ln.strip()][:30]
        diff_stat = subprocess.check_output(
            ["git", "-C", cwd, "diff", "--stat"],
            stderr=subprocess.DEVNULL,
            timeout=2.0,
        ).decode("utf-8", errors="replace").strip()[:2000]
        return {
            "branch": branch,
            "dirty": bool(dirty_files),
            "changedFiles": dirty_files,
            "diffStat": diff_stat,
        }
    except Exception:
        return None


def _read_head_tail(path: Path, head_bytes: int = 16384, tail_bytes: int = 65536) -> str:
    """Read bounded head + tail of a log file without loading huge multi-MB files."""
    try:
        size = path.stat().st_size
        with path.open("rb") as fh:
            if size <= head_bytes + tail_bytes:
                return fh.read().decode("utf-8", errors="replace")
            head = fh.read(head_bytes)
            fh.seek(max(0, size - tail_bytes))
            tail = fh.read(tail_bytes)
        return (head + b"\n" + tail).decode("utf-8", errors="replace")
    except OSError:
        return ""


def _read_tail_lines(path: Path, tail_bytes: int = 262144, max_lines: int = 500) -> list[str]:
    """Read only the last `tail_bytes` of a JSONL file and return up to `max_lines` lines."""
    try:
        size = path.stat().st_size
        with path.open("rb") as fh:
            if size > tail_bytes:
                fh.seek(size - tail_bytes)
                fh.readline()  # discard partial first line
            chunk = fh.read().decode("utf-8", errors="replace")
        return chunk.splitlines()[-max_lines:]
    except OSError:
        return []


def _extract_agent_transcript_turns(
    agent_kind: str | None, cwd: str | None, max_turns: int = 8
) -> dict[str, Any] | None:
    """Read-only extraction of recent user/assistant turns from local CLI agent logs."""
    if not agent_kind:
        return None
    home = Path.home()
    turns: list[dict[str, str]] = []
    source_path: str | None = None

    try:
        if agent_kind == "claude" and cwd:
            encoded = re.sub(r"[^A-Za-z0-9]", "-", cwd)
            proj_dir = home / ".claude" / "projects" / encoded
            if proj_dir.is_dir():
                files = sorted(proj_dir.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
                if files:
                    source_path = str(files[0])
                    raw_turns: list[dict[str, str]] = []
                    for line in _read_tail_lines(files[0], max_lines=400):
                        try:
                            obj = json.loads(line)
                        except Exception:
                            continue
                        role = obj.get("type")
                        if role not in ("user", "assistant"):
                            continue
                        msg = obj.get("message")
                        content = msg.get("content") if isinstance(msg, dict) else obj.get("content")
                        text = ""
                        if isinstance(content, str):
                            text = content
                        elif isinstance(content, list):
                            parts = [
                                str(b.get("text") or "")
                                for b in content
                                if isinstance(b, dict) and b.get("type") == "text"
                            ]
                            text = "\n".join(p for p in parts if p)
                        text = _redact_text(text.strip())
                        if text:
                            raw_turns.append({"role": role, "text": text[:600]})
                    turns = raw_turns[-max_turns:]
        elif agent_kind == "agy":
            brain_root = home / ".gemini" / "antigravity-cli" / "brain"
            if brain_root.is_dir():
                candidates: list[tuple[float, Path]] = []
                for tfile in brain_root.glob("*/.system_generated/logs/transcript.jsonl"):
                    try:
                        st = tfile.stat()
                        candidates.append((st.st_mtime, tfile))
                    except OSError:
                        continue
                candidates.sort(key=lambda x: x[0], reverse=True)
                chosen: Path | None = None
                if cwd:
                    for _, tfile in candidates[:16]:
                        sample = _read_head_tail(tfile)
                        if cwd in sample:
                            chosen = tfile
                            break
                elif candidates:
                    chosen = candidates[0][1]
                if chosen is not None:
                    source_path = str(chosen)
                    raw_turns = []
                    for line in _read_tail_lines(chosen, max_lines=500):
                        try:
                            obj = json.loads(line)
                        except Exception:
                            continue
                        typ = obj.get("type")
                        if typ == "USER_INPUT":
                            txt = str(obj.get("user_input") or "")
                            if "<ADDITIONAL_METADATA>" in txt:
                                txt = txt.split("<ADDITIONAL_METADATA>", 1)[0]
                            txt = txt.replace("<USER_REQUEST>", "").replace("</USER_REQUEST>", "").strip()
                            if txt:
                                raw_turns.append({"role": "user", "text": _redact_text(txt)[:600]})
                        elif typ == "PLANNER_RESPONSE":
                            txt = str(obj.get("response") or obj.get("modified_response") or "").strip()
                            if txt:
                                raw_turns.append({"role": "assistant", "text": _redact_text(txt)[:600]})
                    turns = raw_turns[-max_turns:]
        elif agent_kind == "codex":
            sess_root = home / ".codex" / "sessions"
            if sess_root.is_dir():
                files = sorted(
                    (Path(p) for p in glob.glob(str(sess_root / "**" / "*.jsonl"), recursive=True)),
                    key=lambda p: p.stat().st_mtime,
                    reverse=True,
                )
                chosen = None
                if cwd:
                    for f in files[:16]:
                        if cwd in _read_head_tail(f):
                            chosen = f
                            break
                elif files:
                    chosen = files[0]
                if chosen is not None:
                    source_path = str(chosen)
                    raw_turns = []
                    for line in _read_tail_lines(chosen, max_lines=400):
                        try:
                            obj = json.loads(line)
                        except Exception:
                            continue
                        payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else obj
                        role = payload.get("role")
                        if role not in ("user", "assistant"):
                            continue
                        content = payload.get("content")
                        if isinstance(content, list):
                            txt = "\n".join(
                                str(c.get("text") or "") for c in content if isinstance(c, dict)
                            ).strip()
                        else:
                            txt = str(content or "").strip()
                        if txt:
                            raw_turns.append({"role": role, "text": _redact_text(txt)[:600]})
                    turns = raw_turns[-max_turns:]
    except Exception:
        pass

    if not turns and not source_path:
        return None
    return {
        "agentKind": agent_kind,
        "sourcePath": source_path,
        "turns": turns,
    }


def _collect_system_stats() -> dict[str, Any]:
    stats: dict[str, Any] = {
        "cpuPercent": None,
        "memPercent": None,
        "gpu": None,
    }
    try:
        load1, _, _ = os.getloadavg()
        cpus = os.cpu_count() or 1
        stats["cpuPercent"] = round(min(100.0, (load1 / cpus) * 100.0), 1)
    except Exception:
        pass
    try:
        if shutil.which("nvidia-smi"):
            out = subprocess.check_output(
                [
                    "nvidia-smi",
                    "--query-gpu=name,utilization.gpu,memory.used,memory.total",
                    "--format=csv,noheader,nounits",
                ],
                stderr=subprocess.DEVNULL,
                timeout=1.5,
            ).decode("utf-8", errors="replace").strip()
            if out:
                first = out.splitlines()[0].split(",")
                if len(first) >= 4:
                    stats["gpu"] = {
                        "name": first[0].strip(),
                        "utilPercent": float(first[1].strip()),
                        "vramUsedGb": round(float(first[2].strip()) / 1024.0, 2),
                        "vramTotalGb": round(float(first[3].strip()) / 1024.0, 2),
                    }
    except Exception:
        pass
    return stats


class _PtySession:
    """Managed POSIX PTY session with byte-capped ring buffer and live fan-out."""

    def __init__(
        self,
        sid: str,
        cwd: str,
        shell: str,
        rows: int = 24,
        cols: int = 80,
        extra_env: dict[str, str] | None = None,
    ) -> None:
        self.sid = sid
        self.cwd = cwd if os.path.isdir(cwd) else os.getcwd()
        self.shell = shell
        self.last_activity = _iso_now()
        self.ring: collections.deque[bytes] = collections.deque()
        self.ring_bytes = 0
        self.max_ring_bytes = 256 * 1024
        self.subscribers: dict[str, asyncio.Queue[bytes | None]] = {}
        self.alive = True

        master_fd, slave_fd = pty.openpty()
        self.master_fd = master_fd
        self._set_winsize(slave_fd, rows, cols)

        env = os.environ.copy()
        env.setdefault("TERM", "xterm-256color")
        env["PROMPT_EOL_MARK"] = ""
        env["JLAB_TERMINAL_NAME"] = sid
        if extra_env:
            env.update(extra_env)

        self.proc = subprocess.Popen(
            [shell, "-l"] if os.path.basename(shell) in ("bash", "zsh") else [shell],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            cwd=self.cwd,
            env=env,
            start_new_session=True,
            close_fds=True,
        )
        os.close(slave_fd)
        os.set_blocking(self.master_fd, False)

    @staticmethod
    def _set_winsize(fd: int, rows: int, cols: int) -> None:
        try:
            r = max(2, min(500, int(rows)))
            c = max(10, min(500, int(cols)))
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
        except Exception:
            pass

    def resize(self, rows: int, cols: int) -> None:
        if self.alive:
            self._set_winsize(self.master_fd, rows, cols)

    def write(self, data: bytes) -> None:
        if not self.alive:
            return
        self.last_activity = _iso_now()
        try:
            os.write(self.master_fd, data)
        except OSError:
            pass

    def on_readable(self) -> None:
        if not self.alive:
            return
        try:
            data = os.read(self.master_fd, 16384)
        except BlockingIOError:
            return
        except OSError:
            data = b""
        if not data:
            self.close()
            return
        self.last_activity = _iso_now()
        self.ring.append(data)
        self.ring_bytes += len(data)
        while self.ring_bytes > self.max_ring_bytes and self.ring:
            dropped = self.ring.popleft()
            self.ring_bytes -= len(dropped)
        for q in list(self.subscribers.values()):
            try:
                q.put_nowait(data)
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait(data)
                except Exception:
                    pass

    def get_history_bytes(self, max_bytes: int = 131072) -> bytes:
        joined = b"".join(self.ring)
        return joined[-max_bytes:] if len(joined) > max_bytes else joined

    def get_history_text(self, max_chars: int = 65536, plain: bool = True) -> str:
        raw = self.get_history_bytes(max_chars * 2).decode("utf-8", errors="replace")
        if plain:
            raw = _ANSI_ESCAPE_RE.sub("", raw).replace("\r\n", "\n").replace("\r", "\n")
        return raw[-max_chars:]

    def is_alive(self) -> bool:
        if not self.alive:
            return False
        if self.proc.poll() is not None:
            self.close()
            return False
        return True

    def close(self) -> None:
        if not self.alive:
            return
        self.alive = False
        try:
            loop = asyncio.get_running_loop()
            loop.remove_reader(self.master_fd)
        except Exception:
            pass
        try:
            os.close(self.master_fd)
        except OSError:
            pass
        try:
            if self.proc.poll() is None:
                try:
                    os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
                except Exception:
                    self.proc.terminate()
                try:
                    self.proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(os.getpgid(self.proc.pid), signal.SIGKILL)
                    except Exception:
                        self.proc.kill()
                    try:
                        self.proc.wait(timeout=0.5)
                    except Exception:
                        pass
            else:
                self.proc.poll()
        except Exception:
            pass
        for q in list(self.subscribers.values()):
            try:
                q.put_nowait(None)
            except Exception:
                pass
        self.subscribers.clear()


class _StdlibWebSocketClient:
    """Minimal RFC 6455 asyncio WebSocket client using Python stdlib only."""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.reader = reader
        self.writer = writer
        self.closed = False
        self.close_code: int | None = None
        self.close_reason = ""
        self._write_lock = asyncio.Lock()

    @classmethod
    async def connect(cls, ws_url: str, headers: dict[str, str], timeout: float = 10.0) -> _StdlibWebSocketClient:
        parsed = urllib.parse.urlparse(ws_url)
        use_ssl = parsed.scheme == "wss"
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if use_ssl else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        ssl_ctx = ssl.create_default_context() if use_ssl else None
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port, ssl=ssl_ctx, limit=16 * 1024 * 1024),
            timeout=timeout,
        )
        sock = writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass

        key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
        host_hdr = f"{host}:{port}" if (port not in (80, 443)) else host
        req_lines = [
            f"GET {path} HTTP/1.1",
            f"Host: {host_hdr}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {key}",
            "Sec-WebSocket-Version: 13",
        ]
        for k, v in headers.items():
            req_lines.append(f"{k}: {v}")
        req_bytes = ("\r\n".join(req_lines) + "\r\n\r\n").encode("utf-8")
        writer.write(req_bytes)
        await writer.drain()

        status_line = await asyncio.wait_for(reader.readline(), timeout=timeout)
        if b"101" not in status_line:
            writer.close()
            raise ConnectionError(f"WebSocket handshake failed: {status_line.decode('utf-8', errors='replace').strip()}")
        resp_headers: dict[str, str] = {}
        while True:
            line = await asyncio.wait_for(reader.readline(), timeout=timeout)
            if line in (b"\r\n", b"\n", b""):
                break
            decoded = line.decode("latin-1").strip()
            if ":" in decoded:
                hk, hv = decoded.split(":", 1)
                resp_headers[hk.strip().lower()] = hv.strip()
        expected = base64.b64encode(hashlib.sha1((key + _WS_GUID).encode("ascii")).digest()).decode("ascii")
        if resp_headers.get("sec-websocket-accept") != expected:
            writer.close()
            raise ConnectionError("Invalid Sec-WebSocket-Accept header")
        return cls(reader, writer)

    async def _send_frame(self, opcode: int, payload: bytes) -> None:
        if self.closed:
            return
        mask = secrets.token_bytes(4)
        length = len(payload)
        header = bytearray([0x80 | opcode])
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        async with self._write_lock:
            if self.closed:
                return
            self.writer.write(bytes(header) + masked)
            await self.writer.drain()

    async def send_text(self, text: str) -> None:
        await self._send_frame(0x1, text.encode("utf-8"))

    async def send_binary(self, data: bytes) -> None:
        await self._send_frame(0x2, data)

    async def send_pong(self, data: bytes) -> None:
        await self._send_frame(0xA, data)

    async def send_ping(self, data: bytes = b"") -> None:
        await self._send_frame(0x9, data)

    async def recv(self) -> str | bytes | None:
        fragments: list[bytes] = []
        frag_opcode: int | None = None
        while not self.closed:
            try:
                head = await self.reader.readexactly(2)
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                self.closed = True
                return None
            b1, b2 = head[0], head[1]
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", await self.reader.readexactly(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
            mask = await self.reader.readexactly(4) if masked else b""
            payload = await self.reader.readexactly(length) if length else b""
            if masked:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))

            if opcode == 0x8:  # close
                if len(payload) >= 2:
                    self.close_code = struct.unpack("!H", payload[:2])[0]
                    self.close_reason = payload[2:].decode("utf-8", errors="replace")
                self.closed = True
                return None
            if opcode == 0x9:  # ping
                await self.send_pong(payload)
                continue
            if opcode == 0xA:  # pong
                continue
            if opcode in (0x1, 0x2):
                frag_opcode = opcode
                fragments = [payload]
            elif opcode == 0x0:
                fragments.append(payload)
            if fin:
                full = b"".join(fragments)
                return full.decode("utf-8", errors="replace") if frag_opcode == 0x1 else full
        return None

    async def close(self) -> None:
        if not self.closed:
            self.closed = True
            try:
                self.writer.close()
                await self.writer.wait_closed()
            except Exception:
                pass


async def _stream_local_exec(
    command: str,
    cwd: str | None,
    timeout: float,
    on_chunk: Any,
) -> dict[str, Any]:
    shell = os.environ.get("SHELL") or ("/bin/zsh" if os.path.exists("/bin/zsh") else "/bin/bash")
    run_cwd = cwd if (cwd and os.path.isdir(cwd)) else None
    started = time.monotonic()
    proc = await asyncio.create_subprocess_exec(
        shell,
        "-c",
        command,
        cwd=run_cwd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        start_new_session=True,
    )
    out_parts: list[str] = []
    err_parts: list[str] = []

    async def _pump(stream: asyncio.StreamReader | None, kind: str, buf: list[str]) -> None:
        if stream is None:
            return
        while True:
            chunk = await stream.read(4096)
            if not chunk:
                break
            text = chunk.decode("utf-8", errors="replace")
            buf.append(text)
            await on_chunk(kind, text)

    timed_out = False
    try:
        await asyncio.wait_for(
            asyncio.gather(
                _pump(proc.stdout, "stdout", out_parts),
                _pump(proc.stderr, "stderr", err_parts),
                proc.wait(),
            ),
            timeout=timeout,
        )
    except asyncio.TimeoutError:
        timed_out = True
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            proc.kill()
        await proc.wait()

    return {
        "ok": (not timed_out) and (proc.returncode == 0),
        "returncode": -1 if timed_out else (proc.returncode if proc.returncode is not None else -1),
        "timedOut": timed_out,
        "durationMs": int((time.monotonic() - started) * 1000),
        "stdout": "".join(out_parts)[-524288:],
        "stderr": "".join(err_parts)[-524288:],
    }


async def run_standalone_agent(
    hub_url: str,
    token: str,
    node_id: str,
    display_name: str,
) -> int:
    hub_clean = hub_url.strip().rstrip("/")
    parsed = urllib.parse.urlparse(hub_clean)
    ws_scheme = "wss" if parsed.scheme == "https" else "ws"
    query = urllib.parse.urlencode({"id": node_id, "name": display_name})
    ws_url = f"{ws_scheme}://{parsed.netloc}{parsed.path.rstrip('/')}/lab/api/node-tunnel?{query}"
    headers = {"Authorization": f"token {token}"} if token else {}

    shell = os.environ.get("SHELL") or ("/bin/zsh" if os.path.exists("/bin/zsh") else "/bin/bash")
    sessions: dict[str, _PtySession] = {}
    loop = asyncio.get_running_loop()

    def _next_sid() -> str:
        idx = 1
        while str(idx) in sessions:
            idx += 1
        return str(idx)

    def _collect_telemetry() -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for sid, sess in list(sessions.items()):
            if not sess.is_alive():
                sessions.pop(sid, None)
                continue
            info = _inspect_pid_tree(sess.proc.pid)
            out[sid] = {
                "name": sid,
                "cwd": info.get("cwd") or sess.cwd,
                "foregroundProcess": info.get("foregroundProcess"),
                "hasActiveChild": bool(info.get("hasActiveChild")),
                "agentKind": info.get("agentKind"),
                "git": _collect_git_summary(info.get("cwd") or sess.cwd),
            }
        return out

    backoff = 1.0
    try:
        while True:
            ws: _StdlibWebSocketClient | None = None
            stream_tasks: dict[str, asyncio.Task[None]] = {}
            hb_task: asyncio.Task[None] | None = None
            try:
                ws = await _StdlibWebSocketClient.connect(ws_url, headers)
                backoff = 1.0
                print(
                    f"[orbitterm-agent] Connected '{node_id}' ({display_name}) -> {hub_clean}",
                    flush=True,
                )

                async def _push_hb() -> None:
                    assert ws is not None
                    telem = await asyncio.to_thread(_collect_telemetry)
                    stats = await asyncio.to_thread(_collect_system_stats)
                    terms = [
                        {"name": sid, "last_activity": s.last_activity}
                        for sid, s in list(sessions.items())
                        if s.is_alive()
                    ]
                    await ws.send_text(
                        json.dumps(
                            {
                                "type": "heartbeat",
                                "terminals": terms,
                                "stats": stats,
                                "telemetry": telem,
                            }
                        )
                    )

                async def _hb_loop() -> None:
                    tick = 0
                    while ws is not None and not ws.closed:
                        await _push_hb()
                        tick += 1
                        if tick % 8 == 0:
                            await ws.send_ping()
                        await asyncio.sleep(3.0)

                hb_task = asyncio.create_task(_hb_loop())

                async def _handle_rpc(msg: dict[str, Any]) -> None:
                    assert ws is not None
                    req_id = str(msg.get("reqId") or "")
                    method = str(msg.get("method") or "")
                    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

                    async def _send_chunk(stream: str, data: str) -> None:
                        await ws.send_text(
                            json.dumps(
                                {"type": "rpc_chunk", "reqId": req_id, "stream": stream, "data": data}
                            )
                        )

                    try:
                        result: dict[str, Any]
                        if method == "exec":
                            cmd = str(params.get("command") or "").strip()
                            if not cmd:
                                raise ValueError("command is required")
                            cwd = str(params.get("cwd") or "").strip() or None
                            timeout = max(1.0, min(300.0, float(params.get("timeout", 60.0))))
                            result = await _stream_local_exec(cmd, cwd, timeout, _send_chunk)
                        elif method == "list_terminals":
                            result = {
                                "terminals": [
                                    {"name": sid, "last_activity": s.last_activity}
                                    for sid, s in list(sessions.items())
                                    if s.is_alive()
                                ]
                            }
                        elif method == "create_terminal":
                            sid = str(params.get("name") or "").strip() or _next_sid()
                            cwd = str(params.get("cwd") or "").strip() or os.getcwd()
                            extra_env = {
                                "JLAB_SERVER_URL": hub_clean,
                                "JLAB_NODE_ID": node_id,
                                "JLAB_TERMINAL_NAME": f"n__{node_id}__{sid}",
                            }
                            if token:
                                extra_env["JLAB_TOKEN"] = token
                            sess = _PtySession(sid, cwd, shell, extra_env=extra_env)
                            sessions[sid] = sess
                            loop.add_reader(sess.master_fd, sess.on_readable)
                            result = {"terminal": {"name": sid, "last_activity": sess.last_activity}}
                        elif method == "delete_terminal":
                            name = str(params.get("name") or "")
                            sess = sessions.pop(name, None)
                            if sess is not None:
                                sess.close()
                            result = {"ok": True}
                        elif method == "terminal_send":
                            name = str(params.get("name") or "")
                            text = str(params.get("text") or "")
                            enter = bool(params.get("enter", True))
                            target_mode = str(params.get("targetMode") or "auto").strip().lower()
                            sess = sessions.get(name)
                            if sess is None or not sess.is_alive():
                                raise FileNotFoundError(f"Terminal not found: {name}")
                            info = await asyncio.to_thread(_inspect_pid_tree, sess.proc.pid)
                            ak = info.get("agentKind")
                            if target_mode == "shell" and ak:
                                raise PermissionError(
                                    f"Foreground Guard blocked shell write: terminal '{name}' is running interactive agent '{ak}'. "
                                    "Use targetMode='agent' (--to-agent) or spawn a sibling shell (--sibling-of)."
                                )
                            if target_mode == "agent" and not ak:
                                raise PermissionError(
                                    f"Foreground Guard blocked agent write: terminal '{name}' is not running a detected agent."
                                )
                            payload = f"{text}\r" if (enter and not text.endswith(("\r", "\n"))) else text
                            sess.write(payload.encode("utf-8"))
                            result = {"ok": True, "terminal": name, "agentKind": ak}
                        elif method == "terminal_history":
                            name = str(params.get("name") or "")
                            plain = bool(params.get("plain", True))
                            max_chars = min(int(params.get("maxChars", 65536)), 1024 * 1024)
                            sess = sessions.get(name)
                            if sess is None:
                                raise FileNotFoundError(f"Terminal not found: {name}")
                            content = sess.get_history_text(max_chars=max_chars, plain=plain)
                            result = {"name": name, "content": content, "plain": plain}
                        elif method == "terminal_context":
                            name = str(params.get("name") or "")
                            max_turns = max(1, min(30, int(params.get("turns", 8))))
                            max_lines = max(10, min(300, int(params.get("lines", 50))))
                            sess = sessions.get(name)
                            if sess is None or not sess.is_alive():
                                raise FileNotFoundError(f"Terminal not found: {name}")
                            info = await asyncio.to_thread(_inspect_pid_tree, sess.proc.pid)
                            cwd = info.get("cwd") or sess.cwd
                            git = await asyncio.to_thread(_collect_git_summary, cwd)
                            transcript = await asyncio.to_thread(
                                _extract_agent_transcript_turns, info.get("agentKind"), cwd, max_turns
                            )
                            plain_text = sess.get_history_text(max_chars=65536, plain=True)
                            tail_lines = [ln for ln in plain_text.splitlines() if ln.strip()][-max_lines:]
                            result = {
                                "ok": True,
                                "terminal": name,
                                "readOnly": True,
                                "cwd": cwd,
                                "foregroundProcess": info.get("foregroundProcess"),
                                "hasActiveChild": bool(info.get("hasActiveChild")),
                                "agentKind": info.get("agentKind"),
                                "isInteractiveAgent": bool(info.get("agentKind")),
                                "git": git,
                                "agentContext": transcript,
                                "tailLines": tail_lines,
                                "recentOutput": "\n".join(tail_lines),
                            }
                        elif method == "upload_file":
                            term_name = str(params.get("terminal") or "")
                            raw_fname = str(params.get("filename") or "upload.bin")
                            safe_fname = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(raw_fname).name).strip("._") or "upload.bin"
                            raw_bytes = base64.b64decode(str(params.get("contentB64") or ""))
                            if len(raw_bytes) > 25 * 1024 * 1024:
                                raise ValueError("File exceeds 25 MB upload cap")
                            sess = sessions.get(term_name)
                            pref_dir = None
                            if sess is not None and sess.is_alive():
                                info = await asyncio.to_thread(_inspect_pid_tree, sess.proc.pid)
                                pref_dir = info.get("cwd") or sess.cwd
                            stamp = int(time.time() * 1000)
                            dest_dirs = []
                            if pref_dir and os.path.isdir(pref_dir):
                                dest_dirs.append(Path(pref_dir) / ".orbitterm_uploads")
                            dest_dirs.append(Path(tempfile.gettempdir()) / "orbitterm_uploads")
                            saved_path = None
                            for dd in dest_dirs:
                                try:
                                    dd.mkdir(parents=True, exist_ok=True)
                                    dest = dd / f"{stamp}-{safe_fname}"
                                    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                                    with os.fdopen(fd, "wb") as fh:
                                        fh.write(raw_bytes)
                                    saved_path = str(dest.resolve())
                                    break
                                except Exception:
                                    continue
                            if not saved_path:
                                raise OSError("Failed to save uploaded file")
                            result = {
                                "ok": True,
                                "path": saved_path,
                                "filename": safe_fname,
                                "size": len(raw_bytes),
                            }
                        elif method == "http_proxy":
                            import urllib.error as _uerr
                            import urllib.request as _ureq

                            port_i = int(params.get("port") or 0)
                            if not (1 <= port_i <= 65535):
                                raise ValueError("Invalid port")
                            m_http = str(params.get("method") or "GET").upper()
                            p_http = str(params.get("path") or "/")
                            if not p_http.startswith("/"):
                                p_http = "/" + p_http
                            hdrs_in = params.get("headers") if isinstance(params.get("headers"), dict) else {}
                            body_b = base64.b64decode(str(params.get("bodyB64") or "")) if params.get("bodyB64") else None

                            def _do_local_proxy() -> dict[str, Any]:
                                skip = {
                                    "host", "authorization", "cookie", "accept-encoding",
                                    "connection", "keep-alive", "transfer-encoding", "content-length",
                                }
                                fwd = {k: str(v) for k, v in hdrs_in.items() if str(k).lower() not in skip}
                                fwd["Accept-Encoding"] = "identity"
                                fwd["Host"] = f"127.0.0.1:{port_i}"
                                class _NoRedir(_ureq.HTTPRedirectHandler):
                                    def redirect_request(self, *a: Any, **kw: Any) -> Any:
                                        return None
                                opener = _ureq.build_opener(_NoRedir())
                                req = _ureq.Request(
                                    f"http://127.0.0.1:{port_i}{p_http}",
                                    data=body_b if m_http in ("POST", "PUT", "PATCH", "DELETE") and body_b else None,
                                    headers=fwd,
                                    method=m_http,
                                )
                                try:
                                    with opener.open(req, timeout=15.0) as resp:
                                        raw_b = resp.read(16 * 1024 * 1024)
                                        return {
                                            "ok": True,
                                            "status": int(getattr(resp, "status", 200)),
                                            "headers": list(resp.headers.items()),
                                            "bodyB64": base64.b64encode(raw_b).decode("ascii"),
                                        }
                                except _uerr.HTTPError as e:
                                    raw_b = e.read(16 * 1024 * 1024)
                                    return {
                                        "ok": True,
                                        "status": int(e.code),
                                        "headers": list(e.headers.items()) if e.headers else [],
                                        "bodyB64": base64.b64encode(raw_b).decode("ascii"),
                                    }

                            result = await asyncio.to_thread(_do_local_proxy)
                        else:
                            raise ValueError(f"Unknown RPC method: {method}")
                        await ws.send_text(
                            json.dumps({"type": "rpc_res", "reqId": req_id, "ok": True, "result": result})
                        )
                        if method in ("create_terminal", "delete_terminal"):
                            await _push_hb()
                    except Exception as err:
                        await ws.send_text(
                            json.dumps({"type": "rpc_res", "reqId": req_id, "ok": False, "error": str(err)})
                        )
                    finally:
                        stream_tasks.pop(f"rpc:{req_id}", None)

                async def _pump_pty_stream(stream_id: str, sess: _PtySession) -> None:
                    assert ws is not None
                    q: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=256)
                    sess.subscribers[stream_id] = q
                    try:
                        hist = sess.get_history_bytes(65536)
                        if hist:
                            await ws.send_binary(_encode_mux_frame(stream_id, b"\x01" + hist))
                        while not ws.closed:
                            chunk = await q.get()
                            if chunk is None:
                                await ws.send_text(
                                    json.dumps({"type": "pty_closed", "streamId": stream_id, "reason": "exited"})
                                )
                                break
                            await ws.send_binary(_encode_mux_frame(stream_id, b"\x01" + chunk))
                    except Exception:
                        pass
                    finally:
                        sess.subscribers.pop(stream_id, None)

                while True:
                    msg = await ws.recv()
                    if msg is None:
                        break
                    if isinstance(msg, bytes):
                        decoded = _decode_mux_frame(msg)
                        if decoded is None:
                            continue
                        stream_id, payload = decoded
                        if not payload:
                            continue
                        target_sess = next(
                            (s for s in sessions.values() if stream_id in s.subscribers), None
                        )
                        if target_sess is None:
                            continue
                        tag = payload[0]
                        body = payload[1:]
                        if tag == 0x00:
                            target_sess.write(body)
                        elif tag == 0x02:
                            try:
                                meta = json.loads(body.decode("utf-8"))
                                target_sess.resize(meta.get("rows", 24), meta.get("cols", 80))
                            except Exception:
                                pass
                        elif tag == 0x03:
                            await ws.send_binary(_encode_mux_frame(stream_id, b"\x03"))
                        continue

                    try:
                        data = json.loads(msg)
                    except Exception:
                        continue
                    mtype = data.get("type")
                    if mtype == "rpc_req":
                        req_id = str(data.get("reqId") or "")
                        task = asyncio.create_task(_handle_rpc(data))
                        if req_id:
                            stream_tasks[f"rpc:{req_id}"] = task
                    elif mtype == "rpc_cancel":
                        req_id = str(data.get("reqId") or "")
                        rtask = stream_tasks.pop(f"rpc:{req_id}", None)
                        if rtask is not None and not rtask.done():
                            rtask.cancel()
                    elif mtype == "pty_open":
                        stream_id = str(data.get("streamId") or "")
                        term_name = str(data.get("terminal") or "")
                        sess = sessions.get(term_name)
                        if not stream_id or sess is None or not sess.is_alive():
                            await ws.send_text(
                                json.dumps(
                                    {
                                        "type": "pty_closed",
                                        "streamId": stream_id,
                                        "reason": f"Terminal '{term_name}' not found",
                                    }
                                )
                            )
                        else:
                            stream_tasks[stream_id] = asyncio.create_task(
                                _pump_pty_stream(stream_id, sess)
                            )
                    elif mtype == "pty_close":
                        stream_id = str(data.get("streamId") or "")
                        task = stream_tasks.pop(stream_id, None)
                        if task is not None:
                            task.cancel()
                    elif mtype == "pty_resize":
                        stream_id = str(data.get("streamId") or "")
                        target_sess = next(
                            (s for s in sessions.values() if stream_id in s.subscribers), None
                        )
                        if target_sess is not None:
                            target_sess.resize(data.get("rows", 24), data.get("cols", 80))
            except Exception as err:
                print(
                    f"[orbitterm-agent] Connection error: {err}; retrying in {backoff:.0f}s...",
                    file=sys.stderr,
                    flush=True,
                )
            finally:
                if hb_task is not None:
                    hb_task.cancel()
                for t in stream_tasks.values():
                    t.cancel()
                stop_by_hub = False
                if ws is not None:
                    code = ws.close_code
                    reason = ws.close_reason
                    await ws.close()
                    if code in (4008, 4009):
                        print(f"[orbitterm-agent] Stopped by Hub ({code}): {reason}", flush=True)
                        stop_by_hub = True
            if stop_by_hub:
                return 0
            await asyncio.sleep(backoff)
            backoff = min(15.0, backoff * 1.6)
    except KeyboardInterrupt:
        return 0
    finally:
        for s in list(sessions.values()):
            s.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="OrbitTerm Standalone Reverse WS Tunnel Agent")
    parser.add_argument("--hub", required=True, help="OrbitTerm Hub HTTP/HTTPS URL")
    parser.add_argument(
        "--token",
        default=os.environ.get("ORBITTERM_HUB_TOKEN") or os.environ.get("JLAB_TOKEN", ""),
        help="Hub token (or set ORBITTERM_HUB_TOKEN / JLAB_TOKEN)",
    )
    parser.add_argument("--id", dest="node_id", default="", help="Node ID (default: hostname)")
    parser.add_argument("--name", default="", help="Display name (default: hostname)")
    args = parser.parse_args(argv)
    host_short = socket.gethostname().split(".", 1)[0] or "node"
    nid = _sanitize_node_id(args.node_id or host_short)
    dname = args.name.strip() or host_short
    return asyncio.run(run_standalone_agent(args.hub, args.token, nid, dname))


if __name__ == "__main__":
    raise SystemExit(main())
