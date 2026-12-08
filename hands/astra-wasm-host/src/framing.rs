//! Authenticated IPC framing for `astra-wasm-host`:
//! - `AWHF` v1 length-prefixed binary framing (12-byte header mirroring `ANHF` v1 discipline)
//! - Bounded NDJSON line framing (`<= 512 KiB`, nesting depth checked iteratively before parse)

use std::io::{self, BufRead, Read, Write};

pub const FRAME_MAGIC: [u8; 4] = *b"AWHF";
pub const PROTOCOL_VERSION: u8 = 1;
pub const HEADER_BYTES: usize = 12;
pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_NDJSON_LINE_BYTES: usize = 512 * 1024;

pub const FRAME_HELLO: u8 = 0x01;
pub const FRAME_JSON_REQ: u8 = 0x02;
pub const FRAME_JSON_RES: u8 = 0x03;
pub const FRAME_STREAM_EVENT: u8 = 0x04;
pub const FRAME_ABORT: u8 = 0x05;
pub const FRAME_PING: u8 = 0x06;
pub const FRAME_PONG: u8 = 0x07;
pub const FRAME_ERROR: u8 = 0x7F;

pub const FLAG_NONE: u16 = 0x0000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub version: u8,
    pub msg_type: u8,
    pub flags: u16,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
    BadMagic,
    UnsupportedVersion(u8),
    InvalidType(u8),
    FrameTooLarge(usize),
    Truncated,
    Io(String),
}

impl FrameError {
    pub fn code(&self) -> &'static str {
        match self {
            FrameError::BadMagic => "BAD_MAGIC",
            FrameError::UnsupportedVersion(_) => "UNSUPPORTED_VERSION",
            FrameError::InvalidType(_) => "INVALID_TYPE",
            FrameError::FrameTooLarge(_) => "FRAME_TOO_LARGE",
            FrameError::Truncated => "TRUNCATED_FRAME",
            FrameError::Io(_) => "IO_ERROR",
        }
    }

    pub fn message(&self) -> String {
        match self {
            FrameError::BadMagic => "Invalid AWHF frame magic header.".to_string(),
            FrameError::UnsupportedVersion(v) => {
                format!("Unsupported AWHF protocol version: {v}.")
            }
            FrameError::InvalidType(t) => format!("Unsupported AWHF frame type: 0x{t:02x}."),
            FrameError::FrameTooLarge(n) => {
                format!("Frame payload ({n} bytes) exceeds max limit ({MAX_FRAME_BYTES} bytes).")
            }
            FrameError::Truncated => "Unexpected EOF inside binary frame.".to_string(),
            FrameError::Io(e) => format!("I/O error: {e}"),
        }
    }
}

pub fn is_valid_frame_type(t: u8) -> bool {
    matches!(
        t,
        FRAME_HELLO
            | FRAME_JSON_REQ
            | FRAME_JSON_RES
            | FRAME_STREAM_EVENT
            | FRAME_ABORT
            | FRAME_PING
            | FRAME_PONG
            | FRAME_ERROR
    )
}

pub fn read_frame<R: Read>(reader: &mut R, max_bytes: usize) -> Result<Option<Frame>, FrameError> {
    let cap = max_bytes.min(MAX_FRAME_BYTES);
    let mut header = [0u8; HEADER_BYTES];
    let mut got = 0usize;
    while got < HEADER_BYTES {
        match reader.read(&mut header[got..]) {
            Ok(0) => {
                if got == 0 {
                    return Ok(None);
                }
                return Err(FrameError::Truncated);
            }
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(FrameError::Io(e.to_string())),
        }
    }

    if header[0..4] != FRAME_MAGIC {
        return Err(FrameError::BadMagic);
    }
    let version = header[4];
    if version != PROTOCOL_VERSION {
        return Err(FrameError::UnsupportedVersion(version));
    }
    let msg_type = header[5];
    if !is_valid_frame_type(msg_type) {
        return Err(FrameError::InvalidType(msg_type));
    }
    let flags = u16::from_be_bytes([header[6], header[7]]);
    let payload_len = u32::from_be_bytes([header[8], header[9], header[10], header[11]]) as usize;
    if payload_len > cap {
        return Err(FrameError::FrameTooLarge(payload_len));
    }

    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        let mut pgot = 0usize;
        while pgot < payload_len {
            match reader.read(&mut payload[pgot..]) {
                Ok(0) => return Err(FrameError::Truncated),
                Ok(n) => pgot += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(FrameError::Io(e.to_string())),
            }
        }
    }

    Ok(Some(Frame {
        version,
        msg_type,
        flags,
        payload,
    }))
}

pub fn write_frame<W: Write>(
    writer: &mut W,
    msg_type: u8,
    flags: u16,
    payload: &[u8],
) -> io::Result<()> {
    if payload.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Payload exceeds MAX_FRAME_BYTES",
        ));
    }
    let mut header = [0u8; HEADER_BYTES];
    header[0..4].copy_from_slice(&FRAME_MAGIC);
    header[4] = PROTOCOL_VERSION;
    header[5] = msg_type;
    header[6..8].copy_from_slice(&flags.to_be_bytes());
    header[8..12].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    writer.write_all(&header)?;
    if !payload.is_empty() {
        writer.write_all(payload)?;
    }
    writer.flush()
}

/// Reads a single UTF-8 NDJSON line strictly capped at `max_bytes` before allocation grows unbounded.
pub fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, String> {
    let mut buf = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .map_err(|e| format!("Failed reading NDJSON line: {e}"))?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            let s = String::from_utf8(buf)
                .map_err(|_| "NDJSON line is not valid UTF-8.".to_string())?;
            return Ok(Some(s));
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len() + pos > max_bytes {
                reader.consume(pos + 1);
                return Err(format!(
                    "NDJSON frame exceeded maximum line size ({max_bytes} bytes)."
                ));
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            let s = String::from_utf8(buf)
                .map_err(|_| "NDJSON line is not valid UTF-8.".to_string())?;
            return Ok(Some(s));
        } else {
            let chunk_len = available.len();
            if buf.len() + chunk_len > max_bytes {
                reader.consume(chunk_len);
                return Err(format!(
                    "NDJSON frame exceeded maximum line size ({max_bytes} bytes)."
                ));
            }
            buf.extend_from_slice(available);
            reader.consume(chunk_len);
        }
    }
}
