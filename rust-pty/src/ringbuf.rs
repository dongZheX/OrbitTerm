//! Byte-capped 1 MiB UTF-8-safe ring buffer for lossless terminal history replay.

use bytes::Bytes;
use std::collections::VecDeque;

pub const DEFAULT_RING_CAPACITY: usize = 1024 * 1024;

pub struct ByteRingBuffer {
    buf: VecDeque<u8>,
    max_bytes: usize,
}

impl ByteRingBuffer {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            buf: VecDeque::with_capacity(max_bytes.min(64 * 1024)),
            max_bytes,
        }
    }

    pub fn push_slice(&mut self, data: &[u8]) {
        if data.is_empty() || self.max_bytes == 0 {
            return;
        }
        if data.len() >= self.max_bytes {
            self.buf.clear();
            let start = data.len() - self.max_bytes;
            self.buf.extend(&data[start..]);
            self.trim_leading_utf8_continuations();
            return;
        }
        let overflow = (self.buf.len() + data.len()).saturating_sub(self.max_bytes);
        if overflow > 0 {
            self.buf.drain(..overflow);
            self.trim_leading_utf8_continuations();
        }
        self.buf.extend(data);
    }

    pub fn snapshot(&self, max_bytes: Option<usize>) -> Bytes {
        let total = self.buf.len();
        let take = max_bytes.map(|m| m.min(total)).unwrap_or(total);
        let skip = total - take;
        let mut out = Vec::with_capacity(take);
        let (a, b) = self.buf.as_slices();
        if skip < a.len() {
            out.extend_from_slice(&a[skip..]);
            out.extend_from_slice(b);
        } else {
            out.extend_from_slice(&b[skip - a.len()..]);
        }
        // If caller requested a smaller tail slice, ensure valid UTF-8 boundary.
        let mut trim = 0;
        while trim < out.len() && trim < 3 && (out[trim] & 0xC0) == 0x80 {
            trim += 1;
        }
        if trim > 0 {
            out.drain(..trim);
        }
        Bytes::from(out)
    }

    fn trim_leading_utf8_continuations(&mut self) {
        let mut dropped = 0;
        while dropped < 3 {
            match self.buf.front() {
                Some(&b) if (b & 0xC0) == 0x80 => {
                    self.buf.pop_front();
                    dropped += 1;
                }
                _ => break,
            }
        }
    }
}

/// Lightweight linear-time ANSI CSI/OSC stripper for plain-text history queries.
pub fn strip_ansi(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            if i + 1 < bytes.len() && bytes[i + 1] == b'[' {
                i += 2;
                while i < bytes.len() {
                    let b = bytes[i];
                    i += 1;
                    if (0x40..=0x7e).contains(&b) {
                        break;
                    }
                }
                continue;
            }
            if i + 1 < bytes.len() && bytes[i + 1] == b']' {
                i += 2;
                while i < bytes.len() {
                    if bytes[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            i += 2;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_utf8_boundary_after_overflow() {
        let mut rb = ByteRingBuffer::new(5);
        // "你好" is 6 UTF-8 bytes; pushing it must drop the partial first char cleanly.
        rb.push_slice("你好".as_bytes());
        let snap = rb.snapshot(None);
        assert_eq!(std::str::from_utf8(&snap).unwrap(), "好");
    }

    #[test]
    fn strips_csi_and_osc_cleanly() {
        let s = "\x1b[32mhello\x1b[0m \x1b]0;title\x07world";
        assert_eq!(strip_ansi(s), "hello world");
    }
}
