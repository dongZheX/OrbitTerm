//! Managed OS PTY session with dedicated blocking reader/writer threads,
//! DEC Mode 2026 coalescer actor, atomic history-replay fanout, and clean PGID teardown.

use crate::coalescer::FrameCoalescer;
use crate::ringbuf::{ByteRingBuffer, DEFAULT_RING_CAPACITY};
use bytes::{BufMut, Bytes, BytesMut};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

pub const OP_DATA: u8 = 0x00;
pub const OP_RESIZE: u8 = 0x01;
pub const OP_REPLAY: u8 = 0x02;
pub const OP_EXIT: u8 = 0x03;

const CLIENT_CHANNEL_CAP: usize = 256;
const PTY_READ_CHUNK: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct SessionInfo {
    pub id: String,
    pub pid: Option<u32>,
    pub rows: u16,
    pub cols: u16,
    pub alive: bool,
    pub exit_code: Option<i32>,
    pub clients: usize,
}

struct SharedState {
    ring: ByteRingBuffer,
    clients: HashMap<u64, mpsc::Sender<Bytes>>,
    rows: u16,
    cols: u16,
    alive: bool,
    exit_code: Option<i32>,
}

pub struct PtySession {
    pub id: String,
    pub pid: Option<u32>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    stdin_tx: mpsc::Sender<Bytes>,
    shared: Arc<Mutex<SharedState>>,
    next_client_id: AtomicU64,
    killed: AtomicBool,
}

pub struct SpawnRequest {
    pub id: String,
    pub shell: Option<String>,
    pub cwd: Option<String>,
    pub rows: u16,
    pub cols: u16,
    pub env: HashMap<String, String>,
}

impl PtySession {
    pub fn spawn(req: SpawnRequest) -> Result<Arc<Self>, String> {
        let pty_system = native_pty_system();
        let rows = req.rows.max(1);
        let cols = req.cols.max(1);
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("openpty failed: {e}"))?;

        let default_shell = std::env::var("SHELL").unwrap_or_else(|_| {
            if cfg!(target_os = "macos") {
                "/bin/zsh".to_string()
            } else {
                "/bin/bash".to_string()
            }
        });
        let shell = req.shell.unwrap_or(default_shell);
        let mut cmd = CommandBuilder::new(&shell);
        // Use login shell on standard POSIX shells so PATH / conda / user tools load.
        let base = std::path::Path::new(&shell)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        if matches!(base, "zsh" | "bash" | "sh" | "fish") {
            cmd.arg("-l");
        }
        if let Some(ref cwd) = req.cwd {
            if !cwd.is_empty() && std::path::Path::new(cwd).is_dir() {
                cmd.cwd(cwd);
            }
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("PROMPT_EOL_MARK", "");
        if std::env::var_os("LANG").is_none() {
            cmd.env("LANG", "en_US.UTF-8");
        }
        for (k, v) in &req.env {
            cmd.env(k, v);
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("spawn_command failed: {e}"))?;
        let pid = child.process_id();
        // Close slave side in parent so EOF fires cleanly when child exits.
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("try_clone_reader failed: {e}"))?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("take_writer failed: {e}"))?;

        let (stdin_tx, mut stdin_rx) = mpsc::channel::<Bytes>(512);
        let (pty_tx, mut pty_rx) = mpsc::channel::<Bytes>(256);

        let shared = Arc::new(Mutex::new(SharedState {
            ring: ByteRingBuffer::new(DEFAULT_RING_CAPACITY),
            clients: HashMap::new(),
            rows,
            cols,
            alive: true,
            exit_code: None,
        }));

        // Dedicated blocking PTY writer thread (never stalls async runtime).
        std::thread::Builder::new()
            .name(format!("pty-wr-{}", req.id))
            .spawn(move || {
                while let Some(chunk) = stdin_rx.blocking_recv() {
                    if writer.write_all(&chunk).is_err() {
                        break;
                    }
                    let _ = writer.flush();
                }
            })
            .map_err(|e| format!("failed to spawn writer thread: {e}"))?;

        // Dedicated blocking PTY reader thread (64 KiB buffer, handles Linux EIO / macOS EOF).
        let shared_eof = Arc::clone(&shared);
        std::thread::Builder::new()
            .name(format!("pty-rd-{}", req.id))
            .spawn(move || {
                let mut buf = vec![0u8; PTY_READ_CHUNK];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let bytes = Bytes::copy_from_slice(&buf[..n]);
                            if pty_tx.blocking_send(bytes).is_err() {
                                break;
                            }
                        }
                        Err(err) => {
                            #[cfg(unix)]
                            if err.raw_os_error() == Some(libc::EIO) {
                                break;
                            }
                            if err.kind() == std::io::ErrorKind::Interrupted {
                                continue;
                            }
                            break;
                        }
                    }
                }
                // Reap child process to avoid zombies and record exit code.
                let code = child
                    .wait()
                    .ok()
                    .map(|status| status.exit_code() as i32)
                    .unwrap_or(0);
                if let Ok(mut guard) = shared_eof.lock() {
                    guard.alive = false;
                    guard.exit_code = Some(code);
                }
            })
            .map_err(|e| format!("failed to spawn reader thread: {e}"))?;

        // Async coalescer & broadcast actor.
        let shared_actor = Arc::clone(&shared);
        tokio::spawn(async move {
            let mut coalescer = FrameCoalescer::new();
            loop {
                if let Some(deadline) = coalescer.next_deadline() {
                    tokio::select! {
                        biased;
                        maybe_chunk = pty_rx.recv() => {
                            match maybe_chunk {
                                Some(chunk) => {
                                    let frames = coalescer.push(&chunk, Instant::now());
                                    for frame in frames {
                                        broadcast_frame(&shared_actor, OP_DATA, &frame);
                                    }
                                }
                                None => {
                                    if let Some(last) = coalescer.flush() {
                                        broadcast_frame(&shared_actor, OP_DATA, &last);
                                    }
                                    broadcast_exit(&shared_actor);
                                    break;
                                }
                            }
                        }
                        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                            if let Some(flushed) = coalescer.flush() {
                                broadcast_frame(&shared_actor, OP_DATA, &flushed);
                            }
                        }
                    }
                } else {
                    match pty_rx.recv().await {
                        Some(chunk) => {
                            let frames = coalescer.push(&chunk, Instant::now());
                            for frame in frames {
                                broadcast_frame(&shared_actor, OP_DATA, &frame);
                            }
                        }
                        None => {
                            if let Some(last) = coalescer.flush() {
                                broadcast_frame(&shared_actor, OP_DATA, &last);
                            }
                            broadcast_exit(&shared_actor);
                            break;
                        }
                    }
                }
            }
        });

        Ok(Arc::new(Self {
            id: req.id,
            pid,
            master: Mutex::new(pair.master),
            stdin_tx,
            shared,
            next_client_id: AtomicU64::new(1),
            killed: AtomicBool::new(false),
        }))
    }

    pub fn info(&self) -> SessionInfo {
        let guard = self.shared.lock().unwrap();
        SessionInfo {
            id: self.id.clone(),
            pid: self.pid,
            rows: guard.rows,
            cols: guard.cols,
            alive: guard.alive,
            exit_code: guard.exit_code,
            clients: guard.clients.len(),
        }
    }

    /// Atomically snapshot the ring buffer and subscribe a new WS client with zero gap.
    pub fn subscribe(&self) -> (u64, Bytes, mpsc::Receiver<Bytes>, Option<i32>) {
        let client_id = self.next_client_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel::<Bytes>(CLIENT_CHANNEL_CAP);
        let mut guard = self.shared.lock().unwrap();
        let replay = guard.ring.snapshot(None);
        let exit_code = if guard.alive { None } else { guard.exit_code };
        guard.clients.insert(client_id, tx);
        (client_id, replay, rx, exit_code)
    }

    pub fn unsubscribe(&self, client_id: u64) {
        if let Ok(mut guard) = self.shared.lock() {
            guard.clients.remove(&client_id);
        }
    }

    pub fn history(&self, max_bytes: Option<usize>) -> Bytes {
        self.shared.lock().unwrap().ring.snapshot(max_bytes)
    }

    pub async fn write_stdin(&self, data: Bytes) {
        if !data.is_empty() {
            let _ = self.stdin_tx.send(data).await;
        }
    }

    /// Resize the PTY with `(rows, cols)` deduplication to avoid redundant SIGWINCH.
    pub fn resize(&self, rows: u16, cols: u16) {
        if rows == 0 || cols == 0 {
            return;
        }
        {
            let mut guard = self.shared.lock().unwrap();
            if guard.rows == rows && guard.cols == cols {
                return;
            }
            guard.rows = rows;
            guard.cols = cols;
        }
        if let Ok(master) = self.master.lock() {
            let _ = master.resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            });
        }
    }

    /// Gracefully terminate both foreground and shell process groups (SIGHUP -> SIGKILL).
    pub fn terminate(&self) {
        if self.killed.swap(true, Ordering::SeqCst) {
            return;
        }
        #[cfg(unix)]
        {
            let fg_pgid = self
                .master
                .lock()
                .ok()
                .and_then(|m| m.process_group_leader());
            let shell_pid = self.pid.map(|p| p as libc::pid_t);
            unsafe {
                if let Some(pg) = fg_pgid {
                    if pg > 0 {
                        libc::killpg(pg, libc::SIGHUP);
                    }
                }
                if let Some(sp) = shell_pid {
                    if sp > 0 {
                        libc::killpg(sp, libc::SIGHUP);
                        libc::kill(sp, libc::SIGHUP);
                    }
                }
            }
            // Escalate to SIGKILL after 200ms in a detached thread if still alive.
            let shared_ref = Arc::clone(&self.shared);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                let still_alive = shared_ref.lock().map(|g| g.alive).unwrap_or(false);
                if still_alive {
                    unsafe {
                        if let Some(pg) = fg_pgid {
                            if pg > 0 {
                                libc::killpg(pg, libc::SIGKILL);
                            }
                        }
                        if let Some(sp) = shell_pid {
                            if sp > 0 {
                                libc::killpg(sp, libc::SIGKILL);
                                libc::kill(sp, libc::SIGKILL);
                            }
                        }
                    }
                }
            });
        }
    }
}

fn broadcast_frame(shared: &Arc<Mutex<SharedState>>, opcode: u8, payload: &[u8]) {
    if payload.is_empty() {
        return;
    }
    let mut framed = BytesMut::with_capacity(1 + payload.len());
    framed.put_u8(opcode);
    framed.extend_from_slice(payload);
    let packet = framed.freeze();

    let mut guard = shared.lock().unwrap();
    guard.ring.push_slice(payload);
    let mut dead_clients = Vec::new();
    for (&cid, tx) in &guard.clients {
        match tx.try_send(packet.clone()) {
            Ok(()) => {}
            Err(_) => {
                // Slow or disconnected client: drop it rather than stalling the PTY.
                dead_clients.push(cid);
            }
        }
    }
    for cid in dead_clients {
        guard.clients.remove(&cid);
    }
}

fn broadcast_exit(shared: &Arc<Mutex<SharedState>>) {
    let guard = shared.lock().unwrap();
    let code = guard.exit_code.unwrap_or(0);
    let mut framed = BytesMut::with_capacity(5);
    framed.put_u8(OP_EXIT);
    framed.put_i32(code);
    let packet = framed.freeze();
    for tx in guard.clients.values() {
        let _ = tx.try_send(packet.clone());
    }
}
