//! DEC Mode 2026 (`\x1b[?2026h` .. `\x1b[?2026l`) synchronized-output coalescer
//! and adaptive 8ms frame batcher.
//!
//! Ensures full-screen TUIs (`agy`, Claude Code, Codex) deliver atomic screen
//! updates in single binary WebSocket frames with zero half-frame tearing.

use bytes::{Bytes, BytesMut};
use std::time::{Duration, Instant};

/// Begin Synchronized Update (BSU): `ESC [ ? 2 0 2 6 h`
pub const BSU: &[u8] = b"\x1b[?2026h";
/// End Synchronized Update (ESU): `ESC [ ? 2 0 2 6 l`
pub const ESU: &[u8] = b"\x1b[?2026l";
const MARKER_PREFIX: &[u8] = b"\x1b[?2026";

pub const NORMAL_COALESCE_WINDOW: Duration = Duration::from_millis(8);
pub const SYNC_MAX_WAIT: Duration = Duration::from_millis(50);
pub const NORMAL_FLUSH_BYTES: usize = 64 * 1024;
pub const SYNC_MAX_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    Normal,
    Synced,
}

pub struct FrameCoalescer {
    mode: Mode,
    buf: BytesMut,
    /// Trailing 1..7 bytes that could be the prefix of `\x1b[?2026{h,l}`.
    tail: [u8; 7],
    tail_len: usize,
    deadline: Option<Instant>,
    last_emit: Option<Instant>,
}

impl FrameCoalescer {
    pub fn new() -> Self {
        Self {
            mode: Mode::Normal,
            buf: BytesMut::with_capacity(64 * 1024),
            tail: [0u8; 7],
            tail_len: 0,
            deadline: None,
            last_emit: None,
        }
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        self.deadline
    }

    /// Feed a raw PTY chunk and return zero or more atomic frames ready to transmit.
    pub fn push(&mut self, chunk: &[u8], now: Instant) -> Vec<Bytes> {
        let mut out = Vec::new();
        if chunk.is_empty() {
            return out;
        }

        // Combine any carried split-escape prefix with the incoming chunk.
        let mut scratch: Vec<u8>;
        let data: &[u8] = if self.tail_len > 0 {
            scratch = Vec::with_capacity(self.tail_len + chunk.len());
            scratch.extend_from_slice(&self.tail[..self.tail_len]);
            scratch.extend_from_slice(chunk);
            self.tail_len = 0;
            &scratch
        } else {
            chunk
        };

        let mut i = 0;
        let len = data.len();

        while i < len {
            // Fast scan for next ESC (0x1b).
            if let Some(rel_esc) = data[i..].iter().position(|&b| b == 0x1b) {
                if rel_esc > 0 {
                    self.append_bytes(&data[i..i + rel_esc], now, &mut out);
                    i += rel_esc;
                }
                let rem = &data[i..];
                if rem.len() >= 8 {
                    if &rem[..8] == BSU {
                        // Flush any pre-BSU bytes so the synced frame starts cleanly.
                        if self.mode == Mode::Normal && !self.buf.is_empty() {
                            out.push(self.buf.split().freeze());
                        }
                        self.buf.extend_from_slice(BSU);
                        self.mode = Mode::Synced;
                        self.deadline = Some(now + SYNC_MAX_WAIT);
                        i += 8;
                        self.check_size_flush(&mut out);
                        continue;
                    }
                    if &rem[..8] == ESU {
                        self.buf.extend_from_slice(ESU);
                        if !self.buf.is_empty() {
                            out.push(self.buf.split().freeze());
                        }
                        self.mode = Mode::Normal;
                        self.deadline = None;
                        i += 8;
                        continue;
                    }
                    // Not a Mode 2026 marker: consume the ESC byte and continue scanning.
                    self.append_bytes(&rem[..1], now, &mut out);
                    i += 1;
                } else {
                    // Fewer than 8 bytes left: check if `rem` is a prefix of `\x1b[?2026`.
                    if MARKER_PREFIX.starts_with(rem) {
                        self.tail[..rem.len()].copy_from_slice(rem);
                        self.tail_len = rem.len();
                        if self.deadline.is_none() {
                            self.deadline = Some(now + NORMAL_COALESCE_WINDOW);
                        }
                        break;
                    }
                    // Not a Mode 2026 prefix: advance past this ESC so any later ESC in `rem` is scanned.
                    self.append_bytes(&rem[..1], now, &mut out);
                    i += 1;
                }
            } else {
                self.append_bytes(&data[i..], now, &mut out);
                break;
            }
        }

        // Zero-latency fast-path for idle interactive keystroke echoes:
        // if we are in Normal mode, no split escape is pending, and we haven't
        // emitted a frame in the last 12ms, flush small chunks (< 128 B) immediately.
        if self.mode == Mode::Normal
            && self.tail_len == 0
            && !self.buf.is_empty()
            && self.buf.len() < 128
            && out.is_empty()
            && self
                .last_emit
                .map(|t| now.saturating_duration_since(t) >= Duration::from_millis(12))
                .unwrap_or(true)
        {
            out.push(self.buf.split().freeze());
            self.deadline = None;
        }

        if !out.is_empty() {
            self.last_emit = Some(now);
        }

        out
    }

    /// Flush buffered bytes (including any held split-escape prefix) on timer expiry or EOF.
    pub fn flush(&mut self) -> Option<Bytes> {
        if self.tail_len > 0 {
            self.buf.extend_from_slice(&self.tail[..self.tail_len]);
            self.tail_len = 0;
        }
        self.mode = Mode::Normal;
        self.deadline = None;
        if self.buf.is_empty() {
            None
        } else {
            self.last_emit = Some(Instant::now());
            Some(self.buf.split().freeze())
        }
    }

    fn append_bytes(&mut self, slice: &[u8], now: Instant, out: &mut Vec<Bytes>) {
        if slice.is_empty() {
            return;
        }
        self.buf.extend_from_slice(slice);
        if self.deadline.is_none() {
            self.deadline = Some(match self.mode {
                Mode::Normal => now + NORMAL_COALESCE_WINDOW,
                Mode::Synced => now + SYNC_MAX_WAIT,
            });
        }
        self.check_size_flush(out);
    }

    fn check_size_flush(&mut self, out: &mut Vec<Bytes>) {
        match self.mode {
            Mode::Normal if self.buf.len() >= NORMAL_FLUSH_BYTES => {
                out.push(self.buf.split().freeze());
                self.deadline = None;
            }
            Mode::Synced if self.buf.len() >= SYNC_MAX_BYTES => {
                // Safety valve: prevent unbounded memory growth if ESU never arrives.
                out.push(self.buf.split().freeze());
                self.mode = Mode::Normal;
                self.deadline = None;
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesces_split_bsu_and_esu_into_single_atomic_frame() {
        let mut c = FrameCoalescer::new();
        let t0 = Instant::now();

        // Split BSU across two read() chunks.
        assert!(c.push(b"pre\x1b[?20", t0).is_empty());
        let f1 = c.push(b"26hhello world\x1b[?202", t0);
        // Pre-BSU bytes flushed immediately upon entering Synced mode.
        assert_eq!(f1, vec![Bytes::from_static(b"pre")]);

        let f2 = c.push(b"6lafter", t0);
        assert_eq!(f2, vec![Bytes::from_static(b"\x1b[?2026hhello world\x1b[?2026l")]);

        // Remaining "after" flushes on timer.
        assert_eq!(c.flush(), Some(Bytes::from_static(b"after")));
    }

    #[test]
    fn bare_escape_flushes_on_timer_without_stalling() {
        let mut c = FrameCoalescer::new();
        let t0 = Instant::now();
        assert!(c.push(b"\x1b", t0).is_empty());
        assert!(c.next_deadline().is_some());
        assert_eq!(c.flush(), Some(Bytes::from_static(b"\x1b")));
    }
}
