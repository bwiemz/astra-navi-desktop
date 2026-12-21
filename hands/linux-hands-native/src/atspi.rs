//! Zero-dependency native Rust AT-SPI2 D-Bus client over Unix domain sockets.
//!
//! Speaks D-Bus wire protocol v1 (SASL EXTERNAL auth + little/big-endian binary marshaling)
//! directly over `std::os::unix::net::UnixStream` so `linux-hands` stays offline-buildable,
//! crate-free, and compact (< 3 MB release binary).
//!
//! Security invariants:
//! - Bounded DFS traversal (`MAX_DEPTH = 16`, `MAX_ELEMENTS = 200`, `MAX_VISITED = 2000`) with
//!   cycle detection (`HashSet<(String, String)>`) and per-call socket timeouts (`1500 ms`).
//! - Fail-closed password redaction: queries `org.a11y.atspi.Accessible.GetRole` and `GetState`
//!   BEFORE reading `Name`, `Description`, `Text`, `EditableText`, or `Value`.
//! - Refuses `press` and `fill` fail-closed on password, protected, sensitive-named, disabled,
//!   or read-only controls.

use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

use crate::{json_escape, run_argv_timeout, SUBPROCESS_TIMEOUT};

// ---------- Traversal & Wire Safety Caps ----------

pub const MAX_DEPTH: usize = 16;
pub const MAX_ELEMENTS: usize = 200;
pub const MAX_VISITED: usize = 2000;
pub const MAX_CHILDREN_PER_NODE: usize = 256;
pub const MAX_VALUE_CHARS: usize = 160;
pub const MAX_TEXT_CHARS: usize = 1800;
const DBUS_IO_TIMEOUT: Duration = Duration::from_millis(1500);
const MAX_DBUS_HEADER_BYTES: usize = 64 * 1024;
const MAX_DBUS_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_DBUS_SKIP_MESSAGES: usize = 64;

// ---------- Verified AT-SPI2 Constants (atspi-constants.h) ----------

pub const ROLE_ALERT: u32 = 2;
pub const ROLE_CHECK_BOX: u32 = 7;
pub const ROLE_CHECK_MENU_ITEM: u32 = 8;
pub const ROLE_COMBO_BOX: u32 = 11;
#[cfg(test)]
pub const ROLE_FRAME: u32 = 23;
pub const ROLE_ICON: u32 = 26;
pub const ROLE_LABEL: u32 = 29;
pub const ROLE_LIST_ITEM: u32 = 32;
pub const ROLE_MENU: u32 = 33;
pub const ROLE_MENU_ITEM: u32 = 35;
pub const ROLE_PAGE_TAB: u32 = 37;
/// `ATSPI_ROLE_PASSWORD_TEXT` from `/usr/include/at-spi-2.0/atspi/atspi-constants.h`.
/// (Note: 39 in AT-SPI2 is `ATSPI_ROLE_PANEL`; 40 is `ATSPI_ROLE_PASSWORD_TEXT`.)
pub const ROLE_PASSWORD_TEXT: u32 = 40;
pub const ROLE_PUSH_BUTTON: u32 = 43;
pub const ROLE_RADIO_BUTTON: u32 = 44;
pub const ROLE_RADIO_MENU_ITEM: u32 = 45;
pub const ROLE_SLIDER: u32 = 51;
pub const ROLE_SPIN_BUTTON: u32 = 52;
pub const ROLE_STATUS_BAR: u32 = 54;
pub const ROLE_TABLE_CELL: u32 = 56;
pub const ROLE_TEXT: u32 = 61;
pub const ROLE_TOGGLE_BUTTON: u32 = 62;
pub const ROLE_PARAGRAPH: u32 = 73;
pub const ROLE_ENTRY: u32 = 79;
pub const ROLE_HEADING: u32 = 83;
pub const ROLE_LINK: u32 = 88;
pub const ROLE_TREE_ITEM: u32 = 91;
pub const ROLE_DOCUMENT_TEXT: u32 = 94;
pub const ROLE_NOTIFICATION: u32 = 101;
pub const ROLE_STATIC: u32 = 116;
pub const ROLE_PUSH_BUTTON_MENU: u32 = 129;
pub const ROLE_SWITCH: u32 = 130;

pub const STATE_ACTIVE: u32 = 1;
pub const STATE_CHECKED: u32 = 4;
pub const STATE_EDITABLE: u32 = 7;
pub const STATE_ENABLED: u32 = 8;
pub const STATE_FOCUSED: u32 = 12;
pub const STATE_MULTI_LINE: u32 = 17;
pub const STATE_SELECTED: u32 = 23;
pub const STATE_SHOWING: u32 = 25;
pub const STATE_READ_ONLY: u32 = 43;
/// Extended protected-state bit outside standard `ATSPI_STATE_LAST_DEFINED` (44) for bridges/tests.
pub const STATE_PROTECTED: u32 = 45;

pub const RELATION_LABELLED_BY: u32 = 2;
pub const COORD_TYPE_SCREEN: u32 = 0;

// ---------- D-Bus Endpoint Parsing & Connection ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DbusEndpoint {
    Path(String),
    Abstract(String),
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_dbus_address(addr: &str) -> Option<DbusEndpoint> {
    for entry in addr.split(';') {
        let trimmed = entry.trim();
        let Some(rest) = trimmed.strip_prefix("unix:") else {
            continue;
        };
        for part in rest.split(',') {
            if let Some(val) = part.strip_prefix("path=") {
                let decoded = percent_decode(val);
                if !decoded.is_empty() {
                    return Some(DbusEndpoint::Path(decoded));
                }
            } else if let Some(val) = part.strip_prefix("abstract=") {
                let decoded = percent_decode(val);
                if !decoded.is_empty() {
                    return Some(DbusEndpoint::Abstract(decoded));
                }
            }
        }
    }
    None
}

fn connect_endpoint(ep: &DbusEndpoint) -> Result<UnixStream, String> {
    let stream = match ep {
        DbusEndpoint::Path(p) => {
            UnixStream::connect(p).map_err(|e| format!("D-Bus connect {p} failed: {e}"))?
        }
        DbusEndpoint::Abstract(name) => {
            #[cfg(target_os = "linux")]
            {
                use std::os::linux::net::SocketAddrExt;
                use std::os::unix::net::SocketAddr;
                let addr = SocketAddr::from_abstract_name(name.as_bytes())
                    .map_err(|e| format!("Invalid abstract D-Bus socket name: {e}"))?;
                UnixStream::connect_addr(&addr)
                    .map_err(|e| format!("D-Bus connect abstract:{name} failed: {e}"))?
            }
            #[cfg(not(target_os = "linux"))]
            {
                let _ = name;
                return Err("Abstract Unix sockets are only supported on Linux.".to_string());
            }
        }
    };
    let _ = stream.set_read_timeout(Some(DBUS_IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(DBUS_IO_TIMEOUT));
    Ok(stream)
}

fn current_uid_hex() -> String {
    let uid = fs::metadata("/proc/self")
        .map(|m| m.uid())
        .ok()
        .or_else(|| env::var("UID").ok().and_then(|s| s.parse::<u32>().ok()))
        .unwrap_or(1000);
    let decimal = uid.to_string();
    let mut hex = String::with_capacity(decimal.len() * 2);
    for b in decimal.as_bytes() {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

fn read_crlf_line<R: Read>(stream: &mut R, max_len: usize) -> Result<String, String> {
    let mut buf = Vec::with_capacity(64);
    let mut byte = [0u8; 1];
    loop {
        stream
            .read_exact(&mut byte)
            .map_err(|e| format!("D-Bus SASL read failed: {e}"))?;
        buf.push(byte[0]);
        if buf.len() >= 2 && buf[buf.len() - 2] == b'\r' && buf[buf.len() - 1] == b'\n' {
            buf.truncate(buf.len() - 2);
            return Ok(String::from_utf8_lossy(&buf).into_owned());
        }
        if buf.len() > max_len {
            return Err("D-Bus SASL line exceeded maximum length.".to_string());
        }
    }
}

// ---------- D-Bus Wire Protocol v1 Marshaling ----------

#[derive(Default)]
pub struct DbusWriter {
    buf: Vec<u8>,
}

impl DbusWriter {
    pub fn new() -> Self {
        Self { buf: Vec::new() }
    }

    pub fn into_bytes(self) -> Vec<u8> {
        self.buf
    }

    pub fn align(&mut self, alignment: usize) {
        if alignment <= 1 {
            return;
        }
        let rem = self.buf.len() % alignment;
        if rem != 0 {
            self.buf.resize(self.buf.len() + (alignment - rem), 0);
        }
    }

    pub fn write_u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    pub fn write_bool(&mut self, v: bool) {
        self.write_u32(if v { 1 } else { 0 });
    }

    pub fn write_i32(&mut self, v: i32) {
        self.align(4);
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn write_u32(&mut self, v: u32) {
        self.align(4);
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn write_string(&mut self, s: &str) {
        self.align(4);
        let bytes = s.as_bytes();
        self.buf
            .extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        self.buf.extend_from_slice(bytes);
        self.buf.push(0);
    }

    #[cfg(test)]
    pub fn write_object_path(&mut self, path: &str) {
        self.write_string(path);
    }

    pub fn write_signature(&mut self, sig: &str) {
        let bytes = sig.as_bytes();
        self.buf.push(bytes.len() as u8);
        self.buf.extend_from_slice(bytes);
        self.buf.push(0);
    }

    fn write_header_field_str(&mut self, code: u8, sig: &str, value: &str) {
        self.align(8);
        self.write_u8(code);
        self.write_signature(sig);
        if sig == "g" {
            self.write_signature(value);
        } else {
            self.write_string(value);
        }
    }
}

pub struct DbusReader<'a> {
    buf: &'a [u8],
    pos: usize,
    is_be: bool,
}

impl<'a> DbusReader<'a> {
    pub fn new(buf: &'a [u8], is_be: bool) -> Self {
        Self { buf, pos: 0, is_be }
    }

    pub fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    pub fn align(&mut self, alignment: usize) -> Result<(), String> {
        if alignment <= 1 {
            return Ok(());
        }
        let rem = self.pos % alignment;
        if rem != 0 {
            let next = self.pos + (alignment - rem);
            if next > self.buf.len() {
                return Err("D-Bus message truncated during alignment.".to_string());
            }
            self.pos = next;
        }
        Ok(())
    }

    pub fn read_u8(&mut self) -> Result<u8, String> {
        let b = *self
            .buf
            .get(self.pos)
            .ok_or_else(|| "D-Bus message truncated reading byte.".to_string())?;
        self.pos += 1;
        Ok(b)
    }

    pub fn read_u16(&mut self) -> Result<u16, String> {
        self.align(2)?;
        let bytes = self
            .buf
            .get(self.pos..self.pos + 2)
            .ok_or_else(|| "D-Bus message truncated reading u16.".to_string())?;
        self.pos += 2;
        Ok(if self.is_be {
            u16::from_be_bytes([bytes[0], bytes[1]])
        } else {
            u16::from_le_bytes([bytes[0], bytes[1]])
        })
    }

    pub fn read_u32(&mut self) -> Result<u32, String> {
        self.align(4)?;
        let bytes = self
            .buf
            .get(self.pos..self.pos + 4)
            .ok_or_else(|| "D-Bus message truncated reading u32.".to_string())?;
        self.pos += 4;
        Ok(if self.is_be {
            u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
        } else {
            u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
        })
    }

    pub fn read_i32(&mut self) -> Result<i32, String> {
        Ok(self.read_u32()? as i32)
    }

    pub fn read_bool(&mut self) -> Result<bool, String> {
        Ok(self.read_u32()? != 0)
    }

    pub fn read_u64(&mut self) -> Result<u64, String> {
        self.align(8)?;
        let bytes = self
            .buf
            .get(self.pos..self.pos + 8)
            .ok_or_else(|| "D-Bus message truncated reading u64.".to_string())?;
        self.pos += 8;
        let arr: [u8; 8] = bytes.try_into().map_err(|_| "u64 slice error")?;
        Ok(if self.is_be {
            u64::from_be_bytes(arr)
        } else {
            u64::from_le_bytes(arr)
        })
    }

    pub fn read_f64(&mut self) -> Result<f64, String> {
        Ok(f64::from_bits(self.read_u64()?))
    }

    pub fn read_string(&mut self) -> Result<String, String> {
        let len = self.read_u32()? as usize;
        let end = self
            .pos
            .checked_add(len)
            .and_then(|e| e.checked_add(1))
            .ok_or_else(|| "D-Bus string length overflow.".to_string())?;
        if end > self.buf.len() {
            return Err("D-Bus string exceeds buffer length.".to_string());
        }
        let s = std::str::from_utf8(&self.buf[self.pos..self.pos + len])
            .map_err(|_| "D-Bus string is not valid UTF-8.".to_string())?
            .to_string();
        self.pos = end;
        Ok(s)
    }

    pub fn read_object_path(&mut self) -> Result<String, String> {
        self.read_string()
    }

    pub fn read_signature(&mut self) -> Result<String, String> {
        let len = self.read_u8()? as usize;
        let end = self
            .pos
            .checked_add(len)
            .and_then(|e| e.checked_add(1))
            .ok_or_else(|| "D-Bus signature length overflow.".to_string())?;
        if end > self.buf.len() {
            return Err("D-Bus signature exceeds buffer length.".to_string());
        }
        let s = std::str::from_utf8(&self.buf[self.pos..self.pos + len])
            .map_err(|_| "D-Bus signature is not valid UTF-8.".to_string())?
            .to_string();
        self.pos = end;
        Ok(s)
    }

    pub fn read_u32_array(&mut self) -> Result<Vec<u32>, String> {
        let byte_len = self.read_u32()? as usize;
        self.align(4)?;
        let end = self
            .pos
            .checked_add(byte_len)
            .ok_or_else(|| "D-Bus u32 array overflow.".to_string())?;
        if end > self.buf.len() {
            return Err("D-Bus u32 array exceeds buffer.".to_string());
        }
        let mut out = Vec::with_capacity(byte_len / 4);
        while self.pos < end {
            out.push(self.read_u32()?);
        }
        Ok(out)
    }

    pub fn read_ref_array(&mut self) -> Result<Vec<(String, String)>, String> {
        let byte_len = self.read_u32()? as usize;
        self.align(8)?;
        let end = self
            .pos
            .checked_add(byte_len)
            .ok_or_else(|| "D-Bus ref array overflow.".to_string())?;
        if end > self.buf.len() {
            return Err("D-Bus ref array exceeds buffer.".to_string());
        }
        let mut out = Vec::new();
        while self.pos < end {
            self.align(8)?;
            let bus = self.read_string()?;
            let path = self.read_object_path()?;
            out.push((bus, path));
        }
        Ok(out)
    }

    pub fn read_string_map(&mut self) -> Result<HashMap<String, String>, String> {
        let byte_len = self.read_u32()? as usize;
        self.align(8)?;
        let end = self
            .pos
            .checked_add(byte_len)
            .ok_or_else(|| "D-Bus dict overflow.".to_string())?;
        if end > self.buf.len() {
            return Err("D-Bus dict exceeds buffer.".to_string());
        }
        let mut out = HashMap::new();
        while self.pos < end {
            self.align(8)?;
            let k = self.read_string()?;
            let v = self.read_string()?;
            out.insert(k, v);
        }
        Ok(out)
    }

    pub fn read_relation_set(&mut self) -> Result<Vec<(u32, Vec<(String, String)>)>, String> {
        let byte_len = self.read_u32()? as usize;
        self.align(8)?;
        let end = self
            .pos
            .checked_add(byte_len)
            .ok_or_else(|| "D-Bus relation set overflow.".to_string())?;
        if end > self.buf.len() {
            return Err("D-Bus relation set exceeds buffer.".to_string());
        }
        let mut out = Vec::new();
        while self.pos < end {
            self.align(8)?;
            let rel_type = self.read_u32()?;
            let targets = self.read_ref_array()?;
            out.push((rel_type, targets));
        }
        Ok(out)
    }

    pub fn read_variant_string(&mut self) -> Result<String, String> {
        let sig = self.read_signature()?;
        match sig.as_str() {
            "s" | "o" => self.read_string(),
            other => Err(format!("Expected variant string, got signature \"{other}\".")),
        }
    }

    pub fn read_variant_i32(&mut self) -> Result<i32, String> {
        let sig = self.read_signature()?;
        match sig.as_str() {
            "i" => self.read_i32(),
            "u" => Ok(self.read_u32()? as i32),
            other => Err(format!("Expected variant i32, got signature \"{other}\".")),
        }
    }

    pub fn read_variant_f64(&mut self) -> Result<f64, String> {
        let sig = self.read_signature()?;
        match sig.as_str() {
            "d" => self.read_f64(),
            "i" => Ok(self.read_i32()? as f64),
            "u" => Ok(self.read_u32()? as f64),
            other => Err(format!("Expected variant f64, got signature \"{other}\".")),
        }
    }

    fn skip_single_type(&mut self, sig: &[u8], idx: &mut usize, depth: usize) -> Result<(), String> {
        if depth > 16 {
            return Err("D-Bus signature nesting too deep.".to_string());
        }
        let ch = *sig.get(*idx).ok_or_else(|| "Empty D-Bus type".to_string())?;
        *idx += 1;
        match ch {
            b'y' => {
                let _ = self.read_u8()?;
            }
            b'n' | b'q' => {
                let _ = self.read_u16()?;
            }
            b'b' | b'i' | b'u' | b'h' => {
                let _ = self.read_u32()?;
            }
            b'x' | b't' | b'd' => {
                let _ = self.read_u64()?;
            }
            b's' | b'o' => {
                let _ = self.read_string()?;
            }
            b'g' => {
                let _ = self.read_signature()?;
            }
            b'v' => {
                let vsig = self.read_signature()?;
                let mut vidx = 0;
                self.skip_single_type(vsig.as_bytes(), &mut vidx, depth + 1)?;
            }
            b'a' => {
                let elem_align = signature_alignment(sig, *idx);
                let byte_len = self.read_u32()? as usize;
                self.align(elem_align)?;
                let end = self
                    .pos
                    .checked_add(byte_len)
                    .ok_or_else(|| "D-Bus array skip overflow.".to_string())?;
                if end > self.buf.len() {
                    return Err("D-Bus array exceeds buffer.".to_string());
                }
                self.pos = end;
                advance_single_type(sig, idx)?;
            }
            b'(' => {
                self.align(8)?;
                while *idx < sig.len() && sig[*idx] != b')' {
                    self.skip_single_type(sig, idx, depth + 1)?;
                }
                if sig.get(*idx) == Some(&b')') {
                    *idx += 1;
                }
            }
            b'{' => {
                self.align(8)?;
                while *idx < sig.len() && sig[*idx] != b'}' {
                    self.skip_single_type(sig, idx, depth + 1)?;
                }
                if sig.get(*idx) == Some(&b'}') {
                    *idx += 1;
                }
            }
            other => {
                return Err(format!("Unsupported D-Bus signature byte '{}'.", other as char));
            }
        }
        Ok(())
    }
}

fn signature_alignment(sig: &[u8], idx: usize) -> usize {
    match sig.get(idx).copied() {
        Some(b'y' | b'g' | b'v') => 1,
        Some(b'n' | b'q') => 2,
        Some(b'b' | b'i' | b'u' | b'h' | b's' | b'o' | b'a') => 4,
        Some(b'x' | b't' | b'd' | b'(' | b'{') => 8,
        _ => 1,
    }
}

fn advance_single_type(sig: &[u8], idx: &mut usize) -> Result<(), String> {
    let ch = *sig.get(*idx).ok_or_else(|| "Truncated D-Bus type".to_string())?;
    *idx += 1;
    match ch {
        b'a' => advance_single_type(sig, idx),
        b'(' => {
            while *idx < sig.len() && sig[*idx] != b')' {
                advance_single_type(sig, idx)?;
            }
            if sig.get(*idx) == Some(&b')') {
                *idx += 1;
            }
            Ok(())
        }
        b'{' => {
            while *idx < sig.len() && sig[*idx] != b'}' {
                advance_single_type(sig, idx)?;
            }
            if sig.get(*idx) == Some(&b'}') {
                *idx += 1;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

pub struct DbusReply {
    pub is_be: bool,
    pub body: Vec<u8>,
}

pub struct DbusConnection {
    stream: UnixStream,
    next_serial: u32,
}

impl DbusConnection {
    pub fn connect(address: &str) -> Result<Self, String> {
        let ep = parse_dbus_address(address)
            .ok_or_else(|| format!("Unsupported or empty D-Bus address: \"{address}\"."))?;
        let stream = connect_endpoint(&ep)?;
        Self::from_stream(stream)
    }

    pub fn from_stream(mut stream: UnixStream) -> Result<Self, String> {
        let _ = stream.set_read_timeout(Some(DBUS_IO_TIMEOUT));
        let _ = stream.set_write_timeout(Some(DBUS_IO_TIMEOUT));

        // D-Bus SASL authentication over Unix socket
        let uid_hex = current_uid_hex();
        let auth_cmd = format!("\0AUTH EXTERNAL {uid_hex}\r\n");
        stream
            .write_all(auth_cmd.as_bytes())
            .map_err(|e| format!("D-Bus SASL write failed: {e}"))?;
        stream
            .flush()
            .map_err(|e| format!("D-Bus SASL flush failed: {e}"))?;

        let mut line = read_crlf_line(&mut stream, 1024)?;
        if !line.starts_with("OK ") {
            // Fallback to empty EXTERNAL (peercred) if UID hex wasn't accepted.
            stream
                .write_all(b"AUTH EXTERNAL \r\n")
                .map_err(|e| format!("D-Bus SASL fallback write failed: {e}"))?;
            stream
                .flush()
                .map_err(|e| format!("D-Bus SASL fallback flush failed: {e}"))?;
            line = read_crlf_line(&mut stream, 1024)?;
            if !line.starts_with("OK ") {
                return Err(format!("D-Bus SASL authentication failed: {line}"));
            }
        }
        stream
            .write_all(b"BEGIN\r\n")
            .map_err(|e| format!("D-Bus BEGIN write failed: {e}"))?;
        stream
            .flush()
            .map_err(|e| format!("D-Bus BEGIN flush failed: {e}"))?;

        let mut conn = Self {
            stream,
            next_serial: 1,
        };
        // Mandatory org.freedesktop.DBus.Hello handshake
        let reply = conn.call(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "Hello",
            "",
            &[],
        )?;
        let mut r = DbusReader::new(&reply.body, reply.is_be);
        let _unique_name = r.read_string()?;
        Ok(conn)
    }

    pub fn call(
        &mut self,
        dest: &str,
        path: &str,
        iface: &str,
        member: &str,
        body_sig: &str,
        body: &[u8],
    ) -> Result<DbusReply, String> {
        let serial = self.next_serial;
        self.next_serial = self.next_serial.wrapping_add(1).max(1);

        let mut fields = DbusWriter::new();
        fields.write_header_field_str(1, "o", path);
        fields.write_header_field_str(2, "s", iface);
        fields.write_header_field_str(3, "s", member);
        if !dest.is_empty() {
            fields.write_header_field_str(6, "s", dest);
        }
        if !body_sig.is_empty() {
            fields.write_header_field_str(8, "g", body_sig);
        }
        let fields_bytes = fields.into_bytes();

        let mut msg = DbusWriter::new();
        msg.write_u8(b'l'); // Little-endian
        msg.write_u8(1); // METHOD_CALL
        msg.write_u8(0); // flags
        msg.write_u8(1); // protocol version
        msg.write_u32(body.len() as u32);
        msg.write_u32(serial);
        msg.write_u32(fields_bytes.len() as u32);
        msg.buf.extend_from_slice(&fields_bytes);
        msg.align(8);
        msg.buf.extend_from_slice(body);

        self.stream
            .write_all(&msg.into_bytes())
            .map_err(|e| format!("D-Bus write {iface}.{member} failed: {e}"))?;
        self.stream
            .flush()
            .map_err(|e| format!("D-Bus flush {iface}.{member} failed: {e}"))?;

        for _ in 0..MAX_DBUS_SKIP_MESSAGES {
            let mut hdr = [0u8; 16];
            self.stream
                .read_exact(&mut hdr)
                .map_err(|e| format!("D-Bus read header for {iface}.{member} failed: {e}"))?;
            let is_be = match hdr[0] {
                b'l' => false,
                b'B' => true,
                other => return Err(format!("Invalid D-Bus endian byte: 0x{other:02x}")),
            };
            let msg_type = hdr[1];
            let proto_ver = hdr[3];
            if proto_ver != 1 {
                return Err(format!("Unsupported D-Bus protocol version: {proto_ver}"));
            }
            let read_u32_hdr = |slice: &[u8]| -> u32 {
                if is_be {
                    u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]])
                } else {
                    u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]])
                }
            };
            let body_len = read_u32_hdr(&hdr[4..8]) as usize;
            let fields_len = read_u32_hdr(&hdr[12..16]) as usize;
            if fields_len > MAX_DBUS_HEADER_BYTES {
                return Err(format!("D-Bus header fields too large ({fields_len} bytes)."));
            }
            if body_len > MAX_DBUS_BODY_BYTES {
                return Err(format!("D-Bus reply body too large ({body_len} bytes)."));
            }
            let header_end = 16 + fields_len;
            let pad = (8 - (header_end % 8)) % 8;

            let mut fields_and_pad = vec![0u8; fields_len + pad];
            if !fields_and_pad.is_empty() {
                self.stream
                    .read_exact(&mut fields_and_pad)
                    .map_err(|e| format!("D-Bus read fields failed: {e}"))?;
            }
            let mut body_buf = vec![0u8; body_len];
            if body_len > 0 {
                self.stream
                    .read_exact(&mut body_buf)
                    .map_err(|e| format!("D-Bus read body failed: {e}"))?;
            }

            let (reply_serial, error_name) =
                parse_reply_header_fields(&fields_and_pad[..fields_len], is_be)?;
            if reply_serial != Some(serial) {
                continue;
            }
            if msg_type == 2 {
                return Ok(DbusReply {
                    is_be,
                    body: body_buf,
                });
            }
            if msg_type == 3 {
                let detail = DbusReader::new(&body_buf, is_be)
                    .read_string()
                    .unwrap_or_default();
                let ename = error_name.unwrap_or_else(|| "org.freedesktop.DBus.Error".to_string());
                return Err(format!("D-Bus error {ename}: {detail}"));
            }
        }
        Err(format!("D-Bus reply for {iface}.{member} not received."))
    }

    pub fn get_property(
        &mut self,
        dest: &str,
        path: &str,
        prop_iface: &str,
        prop_name: &str,
    ) -> Result<DbusReply, String> {
        let mut w = DbusWriter::new();
        w.write_string(prop_iface);
        w.write_string(prop_name);
        self.call(
            dest,
            path,
            "org.freedesktop.DBus.Properties",
            "Get",
            "ss",
            &w.into_bytes(),
        )
    }

    pub fn set_property_bool(
        &mut self,
        dest: &str,
        path: &str,
        prop_iface: &str,
        prop_name: &str,
        value: bool,
    ) -> Result<(), String> {
        let mut w = DbusWriter::new();
        w.write_string(prop_iface);
        w.write_string(prop_name);
        w.write_signature("b");
        w.write_bool(value);
        let _ = self.call(
            dest,
            path,
            "org.freedesktop.DBus.Properties",
            "Set",
            "ssv",
            &w.into_bytes(),
        )?;
        Ok(())
    }
}

fn parse_reply_header_fields(
    fields: &[u8],
    is_be: bool,
) -> Result<(Option<u32>, Option<String>), String> {
    let mut r = DbusReader::new(fields, is_be);
    let mut reply_serial: Option<u32> = None;
    let mut error_name: Option<String> = None;
    while r.remaining() > 0 {
        r.align(8)?;
        if r.remaining() == 0 {
            break;
        }
        let code = r.read_u8()?;
        let sig = r.read_signature()?;
        match (code, sig.as_str()) {
            (5, "u") => {
                reply_serial = Some(r.read_u32()?);
            }
            (4, "s") => {
                error_name = Some(r.read_string()?);
            }
            _ => {
                let mut idx = 0;
                r.skip_single_type(sig.as_bytes(), &mut idx, 0)?;
            }
        }
    }
    Ok((reply_serial, error_name))
}

// ---------- Bus Discovery ----------

pub fn session_bus_address() -> Option<String> {
    if let Ok(addr) = env::var("DBUS_SESSION_BUS_ADDRESS") {
        let trimmed = addr.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Ok(runtime) = env::var("XDG_RUNTIME_DIR") {
        let candidate = Path::new(&runtime).join("bus");
        if candidate.exists() {
            return Some(format!("unix:path={}", candidate.display()));
        }
    }
    None
}

pub fn discover_atspi_bus_address() -> Result<String, String> {
    if let Ok(addr) = env::var("AT_SPI_BUS_ADDRESS") {
        let trimmed = addr.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    let session_addr = session_bus_address()
        .ok_or_else(|| "ATSPI_UNAVAILABLE: Neither AT_SPI_BUS_ADDRESS nor DBUS_SESSION_BUS_ADDRESS is available.".to_string())?;
    let mut session = DbusConnection::connect(&session_addr)
        .map_err(|e| format!("ATSPI_UNAVAILABLE: Session D-Bus connect failed: {e}"))?;
    let reply = session
        .call(
            "org.a11y.Bus",
            "/org/a11y/bus",
            "org.a11y.Bus",
            "GetAddress",
            "",
            &[],
        )
        .map_err(|e| format!("ATSPI_UNAVAILABLE: org.a11y.Bus.GetAddress failed: {e}"))?;
    let mut r = DbusReader::new(&reply.body, reply.is_be);
    let addr = r
        .read_string()
        .map_err(|e| format!("ATSPI_UNAVAILABLE: Invalid AT-SPI2 bus address reply: {e}"))?;
    if addr.trim().is_empty() {
        return Err("ATSPI_UNAVAILABLE: org.a11y.Bus.GetAddress returned empty address.".to_string());
    }
    Ok(addr)
}

pub fn is_atspi_available() -> bool {
    if let Ok(addr) = env::var("AT_SPI_BUS_ADDRESS") {
        if !addr.trim().is_empty() && parse_dbus_address(&addr).is_some() {
            return true;
        }
    }
    session_bus_address()
        .as_deref()
        .and_then(parse_dbus_address)
        .is_some()
}

// ---------- AT-SPI2 Roles, States & Fail-Closed Password Redaction ----------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StateSet {
    pub low: u32,
    pub high: u32,
}

impl StateSet {
    pub fn from_slice(words: &[u32]) -> Self {
        Self {
            low: words.first().copied().unwrap_or(0),
            high: words.get(1).copied().unwrap_or(0),
        }
    }

    pub fn has(&self, state: u32) -> bool {
        if state < 32 {
            (self.low & (1u32 << state)) != 0
        } else if state < 64 {
            (self.high & (1u32 << (state - 32))) != 0
        } else {
            false
        }
    }
}

pub fn role_to_kind(role: u32) -> Option<&'static str> {
    match role {
        ROLE_PUSH_BUTTON | ROLE_PUSH_BUTTON_MENU => Some("button"),
        ROLE_TOGGLE_BUTTON => Some("toggle"),
        ROLE_CHECK_BOX => Some("checkbox"),
        ROLE_RADIO_BUTTON => Some("radio"),
        ROLE_MENU => Some("menu"),
        ROLE_MENU_ITEM | ROLE_CHECK_MENU_ITEM | ROLE_RADIO_MENU_ITEM => Some("menu item"),
        ROLE_COMBO_BOX => Some("choice"),
        ROLE_TEXT | ROLE_ENTRY => Some("field"),
        ROLE_PASSWORD_TEXT => Some("password field"),
        ROLE_SPIN_BUTTON => Some("number field"),
        ROLE_SLIDER => Some("slider"),
        ROLE_LINK => Some("link"),
        ROLE_PAGE_TAB => Some("tab"),
        ROLE_LIST_ITEM | ROLE_TREE_ITEM => Some("list item"),
        ROLE_TABLE_CELL => Some("cell"),
        ROLE_ICON => Some("icon"),
        ROLE_SWITCH => Some("switch"),
        _ => None,
    }
}

pub fn is_field_role(role: u32) -> bool {
    matches!(
        role,
        ROLE_TEXT | ROLE_ENTRY | ROLE_SPIN_BUTTON | ROLE_PARAGRAPH | ROLE_DOCUMENT_TEXT
    )
}

pub fn is_text_role(role: u32) -> bool {
    matches!(
        role,
        ROLE_LABEL
            | ROLE_STATIC
            | ROLE_PARAGRAPH
            | ROLE_HEADING
            | ROLE_STATUS_BAR
            | ROLE_ALERT
            | ROLE_NOTIFICATION
            | ROLE_DOCUMENT_TEXT
            | ROLE_TEXT
    )
}

pub fn is_checkable_role(role: u32) -> bool {
    matches!(
        role,
        ROLE_CHECK_BOX
            | ROLE_TOGGLE_BUTTON
            | ROLE_SWITCH
            | ROLE_RADIO_BUTTON
            | ROLE_CHECK_MENU_ITEM
    )
}

/// Fail-closed check executed strictly BEFORE reading `Name`, `Description`, `Text`, or `EditableText`.
pub fn is_password_or_protected(role: u32, states: &StateSet) -> bool {
    role == ROLE_PASSWORD_TEXT || states.has(STATE_PROTECTED)
}

pub fn has_protected_attributes(attrs: &HashMap<String, String>) -> bool {
    for (k, v) in attrs {
        let kl = k.trim().to_ascii_lowercase();
        let vl = v.trim().to_ascii_lowercase();
        if (kl == "protected" || kl == "secret" || kl == "is-password") && vl == "true" {
            return true;
        }
        if (kl == "input-type" || kl == "text-input-type" || kl == "type" || kl == "role")
            && (vl.contains("password") || vl.contains("secret"))
        {
            return true;
        }
    }
    false
}

/// Detects sensitive field/control names (passwords, secrets, tokens, card numbers, OTPs).
pub fn is_sensitive_control_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    const SENSITIVE_PATTERNS: &[&str] = &[
        "password",
        "passphrase",
        "passcode",
        "pin code",
        "secret",
        "api key",
        "api-key",
        "private key",
        "access token",
        "auth token",
        "seed phrase",
        "recovery code",
        "credit card",
        "card number",
        "cvv",
        "cvc",
        "ssn",
        "one-time",
        "otp",
        "2fa",
        "two-factor",
        "totp",
    ];
    SENSITIVE_PATTERNS.iter().any(|pat| lower.contains(pat))
}

pub fn fold_name(text: &str) -> String {
    let cleaned = text.replace('&', "").replace('…', "").replace("...", "");
    cleaned
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn clamp_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        s.chars().take(max_chars).collect()
    }
}

// ---------- Control & Result Schemas (Exact src/core/hands.ts Contract) ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlValue {
    Omit,
    RedactedNull,
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlEntry {
    pub n: usize,
    pub kind: String,
    pub name: String,
    pub value: ControlValue,
    pub on: Option<bool>,
    pub selected: Option<bool>,
    pub greyed: Option<bool>,
    pub focused: Option<bool>,
    pub hidden: Option<bool>,
    pub rect: Option<ControlRect>,
    pub protected: bool,
}

impl ControlEntry {
    pub fn to_json(&self) -> String {
        let mut parts = Vec::with_capacity(10);
        parts.push(format!("\"n\":{}", self.n));
        parts.push(format!("\"kind\":{}", json_escape(&self.kind)));
        parts.push(format!("\"name\":{}", json_escape(&self.name)));
        match &self.value {
            ControlValue::Omit => {}
            ControlValue::RedactedNull => parts.push("\"value\":null".to_string()),
            ControlValue::Text(v) => parts.push(format!("\"value\":{}", json_escape(v))),
        }
        if let Some(on) = self.on {
            parts.push(format!("\"on\":{on}"));
        }
        if let Some(selected) = self.selected {
            parts.push(format!("\"selected\":{selected}"));
        }
        if let Some(greyed) = self.greyed {
            parts.push(format!("\"greyed\":{greyed}"));
        }
        if let Some(focused) = self.focused {
            parts.push(format!("\"focused\":{focused}"));
        }
        if let Some(hidden) = self.hidden {
            parts.push(format!("\"hidden\":{hidden}"));
        }
        if let Some(rect) = &self.rect {
            parts.push(format!(
                "\"rect\":{{\"x\":{},\"y\":{},\"width\":{},\"height\":{}}}",
                rect.x, rect.y, rect.width, rect.height
            ));
        }
        format!("{{{}}}", parts.join(","))
    }
}

#[derive(Debug, Clone)]
pub struct ListedControlRef {
    pub n: usize,
    pub bus_name: String,
    pub object_path: String,
    pub protected: bool,
}

#[derive(Debug, Clone)]
pub struct ControlsListResult {
    pub window: String,
    pub controls: Vec<ControlEntry>,
    pub more: usize,
    pub text: Vec<String>,
    /// Where the window's own accessible puts its top-left corner (screen extents).
    pub frame: Option<(i32, i32)>,
    /// The application's toolkit name and version, when both are known.
    pub toolkit: Option<(String, String)>,
    pub redacted_any: bool,
}

impl ControlsListResult {
    pub fn to_json_fields(&self) -> String {
        let controls_json: Vec<String> = self.controls.iter().map(|c| c.to_json()).collect();
        let text_json: Vec<String> = self.text.iter().map(|t| json_escape(t)).collect();
        let frame_json = match self.frame {
            Some((x, y)) => format!(",\"frame\":{{\"x\":{x},\"y\":{y}}}"),
            None => String::new(),
        };
        let toolkit_json = match &self.toolkit {
            Some((name, version)) => format!(
                ",\"toolkit\":{{\"name\":{},\"version\":{}}}",
                json_escape(name),
                json_escape(version)
            ),
            None => String::new(),
        };
        format!(
            "\"window\":{},\"controls\":[{}],\"more\":{},\"text\":[{}]{}{}",
            json_escape(&self.window),
            controls_json.join(","),
            self.more,
            text_json.join(","),
            frame_json,
            toolkit_json
        )
    }
}

#[derive(Debug, Clone)]
pub struct PressResult {
    pub kind: String,
    pub name: String,
    pub on: Option<bool>,
    pub rehearsed: bool,
}

#[derive(Debug, Clone)]
pub struct FillResult {
    pub field: String,
    pub now: String,
    pub rehearsed: bool,
}

// ---------- Low-level AT-SPI2 D-Bus Helpers ----------

fn atspi_get_role(conn: &mut DbusConnection, bus: &str, path: &str) -> Result<u32, String> {
    let reply = conn.call(bus, path, "org.a11y.atspi.Accessible", "GetRole", "", &[])?;
    DbusReader::new(&reply.body, reply.is_be).read_u32()
}

fn atspi_get_state(conn: &mut DbusConnection, bus: &str, path: &str) -> Result<StateSet, String> {
    let reply = conn.call(bus, path, "org.a11y.atspi.Accessible", "GetState", "", &[])?;
    let words = DbusReader::new(&reply.body, reply.is_be).read_u32_array()?;
    Ok(StateSet::from_slice(&words))
}

fn atspi_get_attributes(
    conn: &mut DbusConnection,
    bus: &str,
    path: &str,
) -> HashMap<String, String> {
    match conn.call(
        bus,
        path,
        "org.a11y.atspi.Accessible",
        "GetAttributes",
        "",
        &[],
    ) {
        Ok(reply) => DbusReader::new(&reply.body, reply.is_be)
            .read_string_map()
            .unwrap_or_default(),
        Err(_) => HashMap::new(),
    }
}

fn atspi_get_name(conn: &mut DbusConnection, bus: &str, path: &str) -> String {
    match conn.get_property(bus, path, "org.a11y.atspi.Accessible", "Name") {
        Ok(reply) => DbusReader::new(&reply.body, reply.is_be)
            .read_variant_string()
            .unwrap_or_default(),
        Err(_) => String::new(),
    }
}

/// The application's toolkit name and version, read from its `Application` interface at the
/// registry root path on the window's own bus. `None` unless both are non-empty.
fn atspi_get_toolkit(conn: &mut DbusConnection, bus: &str) -> Option<(String, String)> {
    let mut read = |prop: &str| -> Option<String> {
        let reply = conn
            .get_property(
                bus,
                "/org/a11y/atspi/accessible/root",
                "org.a11y.atspi.Application",
                prop,
            )
            .ok()?;
        let value = DbusReader::new(&reply.body, reply.is_be)
            .read_variant_string()
            .ok()?;
        let value = value.trim().to_string();
        if value.is_empty() { None } else { Some(value) }
    };
    let name = read("ToolkitName")?;
    let version = read("Version")?;
    Some((name, version))
}

fn atspi_get_description(conn: &mut DbusConnection, bus: &str, path: &str) -> String {
    match conn.get_property(bus, path, "org.a11y.atspi.Accessible", "Description") {
        Ok(reply) => DbusReader::new(&reply.body, reply.is_be)
            .read_variant_string()
            .unwrap_or_default(),
        Err(_) => String::new(),
    }
}

fn atspi_get_label(conn: &mut DbusConnection, bus: &str, path: &str) -> String {
    let name = atspi_get_name(conn, bus, path).trim().to_string();
    if !name.is_empty() {
        return name;
    }
    if let Ok(reply) = conn.call(
        bus,
        path,
        "org.a11y.atspi.Accessible",
        "GetRelationSet",
        "",
        &[],
    ) {
        if let Ok(rels) = DbusReader::new(&reply.body, reply.is_be).read_relation_set() {
            for (rel_type, targets) in rels {
                if rel_type == RELATION_LABELLED_BY {
                    if let Some((tbus, tpath)) = targets.first() {
                        let target_bus = if tbus.is_empty() { bus } else { tbus.as_str() };
                        let tname = atspi_get_name(conn, target_bus, tpath).trim().to_string();
                        if !tname.is_empty() {
                            return tname;
                        }
                    }
                }
            }
        }
    }
    atspi_get_description(conn, bus, path).trim().to_string()
}

fn atspi_get_children(
    conn: &mut DbusConnection,
    bus: &str,
    path: &str,
) -> Vec<(String, String)> {
    if let Ok(reply) = conn.call(bus, path, "org.a11y.atspi.Accessible", "GetChildren", "", &[]) {
        if let Ok(mut children) = DbusReader::new(&reply.body, reply.is_be).read_ref_array() {
            children.truncate(MAX_CHILDREN_PER_NODE);
            return children
                .into_iter()
                .map(|(b, p)| (if b.is_empty() { bus.to_string() } else { b }, p))
                .collect();
        }
    }
    // Fallback to ChildCount + GetChildAtIndex
    let count = match conn.get_property(bus, path, "org.a11y.atspi.Accessible", "ChildCount") {
        Ok(reply) => DbusReader::new(&reply.body, reply.is_be)
            .read_variant_i32()
            .unwrap_or(0)
            .clamp(0, MAX_CHILDREN_PER_NODE as i32) as usize,
        Err(_) => 0,
    };
    let mut out = Vec::with_capacity(count);
    for idx in 0..count {
        let mut w = DbusWriter::new();
        w.write_i32(idx as i32);
        if let Ok(reply) = conn.call(
            bus,
            path,
            "org.a11y.atspi.Accessible",
            "GetChildAtIndex",
            "i",
            &w.into_bytes(),
        ) {
            let mut r = DbusReader::new(&reply.body, reply.is_be);
            if r.align(8).is_ok() {
                if let (Ok(b), Ok(p)) = (r.read_string(), r.read_object_path()) {
                    if !p.is_empty() && p != "/org/a11y/atspi/null" {
                        let resolved_bus = if b.is_empty() { bus.to_string() } else { b };
                        out.push((resolved_bus, p));
                    }
                }
            }
        }
    }
    out
}

fn atspi_get_extents(conn: &mut DbusConnection, bus: &str, path: &str) -> Option<ControlRect> {
    let mut w = DbusWriter::new();
    w.write_u32(COORD_TYPE_SCREEN);
    let reply = conn
        .call(
            bus,
            path,
            "org.a11y.atspi.Component",
            "GetExtents",
            "u",
            &w.into_bytes(),
        )
        .ok()?;
    let mut r = DbusReader::new(&reply.body, reply.is_be);
    r.align(8).ok()?;
    let x = r.read_i32().ok()?;
    let y = r.read_i32().ok()?;
    let width = r.read_i32().ok()?;
    let height = r.read_i32().ok()?;
    if width > 0 && height > 0 {
        Some(ControlRect {
            x,
            y,
            width,
            height,
        })
    } else {
        None
    }
}

fn atspi_get_text(
    conn: &mut DbusConnection,
    bus: &str,
    path: &str,
    max_chars: usize,
) -> Option<String> {
    let char_count = conn
        .get_property(bus, path, "org.a11y.atspi.Text", "CharacterCount")
        .ok()
        .and_then(|rep| DbusReader::new(&rep.body, rep.is_be).read_variant_i32().ok())
        .unwrap_or(0);
    if char_count <= 0 {
        return None;
    }
    let end = char_count.min(max_chars as i32);
    let mut w = DbusWriter::new();
    w.write_i32(0);
    w.write_i32(end);
    let reply = conn
        .call(bus, path, "org.a11y.atspi.Text", "GetText", "ii", &w.into_bytes())
        .ok()?;
    let mut text = DbusReader::new(&reply.body, reply.is_be).read_string().ok()?;
    if char_count as usize > max_chars {
        text.push('…');
    }
    Some(text)
}

fn atspi_get_numeric_value(conn: &mut DbusConnection, bus: &str, path: &str) -> Option<String> {
    let reply = conn
        .get_property(bus, path, "org.a11y.atspi.Value", "CurrentValue")
        .ok()?;
    let v = DbusReader::new(&reply.body, reply.is_be)
        .read_variant_f64()
        .ok()?;
    if !v.is_finite() {
        return None;
    }
    if (v.fract()).abs() < 1e-9 {
        Some(format!("{}", v as i64))
    } else {
        Some(format!("{v}"))
    }
}

fn atspi_get_pid(conn: &mut DbusConnection, bus_name: &str) -> Option<i64> {
    let mut w = DbusWriter::new();
    w.write_string(bus_name);
    let reply = conn
        .call(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "GetConnectionUnixProcessID",
            "s",
            &w.into_bytes(),
        )
        .ok()?;
    let pid = DbusReader::new(&reply.body, reply.is_be).read_u32().ok()?;
    Some(pid as i64)
}

fn atspi_do_action(conn: &mut DbusConnection, bus: &str, path: &str) -> Result<bool, String> {
    const PREFERRED: &[&str] = &[
        "press", "click", "activate", "toggle", "select", "jump", "open", "trigger",
    ];
    let n_actions = conn
        .get_property(bus, path, "org.a11y.atspi.Action", "NActions")
        .ok()
        .and_then(|rep| DbusReader::new(&rep.body, rep.is_be).read_variant_i32().ok())
        .unwrap_or(0)
        .clamp(0, 32);

    let mut chosen_idx: i32 = 0;
    if n_actions > 0 {
        let mut names = Vec::with_capacity(n_actions as usize);
        for i in 0..n_actions {
            let mut w = DbusWriter::new();
            w.write_i32(i);
            let name = conn
                .call(bus, path, "org.a11y.atspi.Action", "GetName", "i", &w.into_bytes())
                .ok()
                .and_then(|rep| DbusReader::new(&rep.body, rep.is_be).read_string().ok())
                .unwrap_or_default()
                .to_ascii_lowercase();
            names.push(name);
        }
        let mut matched = None;
        for pref in PREFERRED {
            if let Some(pos) = names.iter().position(|n| n == pref) {
                matched = Some(pos as i32);
                break;
            }
        }
        if let Some(pos) = matched {
            chosen_idx = pos;
        } else if let Some(pos) = names
            .iter()
            .position(|n| n != "setfocus" && n != "showmenu")
        {
            chosen_idx = pos as i32;
        }
    }

    let mut w = DbusWriter::new();
    w.write_i32(chosen_idx);
    let reply = conn.call(
        bus,
        path,
        "org.a11y.atspi.Action",
        "DoAction",
        "i",
        &w.into_bytes(),
    )?;
    DbusReader::new(&reply.body, reply.is_be).read_bool()
}

fn atspi_set_text_contents(
    conn: &mut DbusConnection,
    bus: &str,
    path: &str,
    text: &str,
) -> Result<bool, String> {
    let mut w = DbusWriter::new();
    w.write_string(text);
    let reply = conn.call(
        bus,
        path,
        "org.a11y.atspi.EditableText",
        "SetTextContents",
        "s",
        &w.into_bytes(),
    )?;
    DbusReader::new(&reply.body, reply.is_be).read_bool()
}

// ---------- Persistent AT-SPI2 Session ----------

pub struct AtspiSession {
    conn: Option<DbusConnection>,
    enabled_by_us: bool,
    listed: Vec<ListedControlRef>,
    listed_pid: i64,
}

impl Default for AtspiSession {
    fn default() -> Self {
        Self::new()
    }
}

impl AtspiSession {
    pub fn new() -> Self {
        Self {
            conn: None,
            enabled_by_us: false,
            listed: Vec::new(),
            listed_pid: -1,
        }
    }

    pub fn is_switch_on(&self) -> bool {
        self.enabled_by_us
    }

    pub fn switch_off(&mut self) {
        self.conn = None;
        if !self.enabled_by_us {
            return;
        }
        if let Some(session_addr) = session_bus_address() {
            if let Ok(mut sconn) = DbusConnection::connect(&session_addr) {
                let _ = sconn.set_property_bool(
                    "org.a11y.Bus",
                    "/org/a11y/bus",
                    "org.a11y.Status",
                    "IsEnabled",
                    false,
                );
            }
        }
        self.enabled_by_us = false;
    }

    fn ensure_connection(&mut self) -> Result<&mut DbusConnection, String> {
        if self.conn.is_none() {
            let addr = discover_atspi_bus_address()?;
            let c = DbusConnection::connect(&addr)
                .map_err(|e| format!("ATSPI_UNAVAILABLE: AT-SPI2 connect failed: {e}"))?;
            self.conn = Some(c);
        }
        self.conn
            .as_mut()
            .ok_or_else(|| "ATSPI_UNAVAILABLE: AT-SPI2 connection unavailable.".to_string())
    }

    pub fn reset_connection(&mut self) {
        self.conn = None;
    }

    fn find_window(
        conn: &mut DbusConnection,
        pid: i64,
        title: &str,
    ) -> Result<Option<(String, String, String)>, String> {
        let reply = conn
            .call(
                "org.a11y.atspi.Registry",
                "/org/a11y/atspi/accessible/root",
                "org.a11y.atspi.Accessible",
                "GetChildren",
                "",
                &[],
            )
            .map_err(|e| format!("ATSPI_UNAVAILABLE: Registry GetChildren failed: {e}"))?;
        let apps = DbusReader::new(&reply.body, reply.is_be)
            .read_ref_array()
            .unwrap_or_default();
        let wanted = fold_name(title);
        let mut best: Option<(i32, String, String, String)> = None;

        for (app_bus, app_path) in apps {
            if pid > 0 {
                let Some(app_pid) = atspi_get_pid(conn, &app_bus) else {
                    continue;
                };
                if app_pid != pid {
                    continue;
                }
            }
            let windows = atspi_get_children(conn, &app_bus, &app_path);
            for (win_bus, win_path) in windows {
                let states = atspi_get_state(conn, &win_bus, &win_path).unwrap_or_default();
                let raw_name = atspi_get_name(conn, &win_bus, &win_path);
                let folded = fold_name(&raw_name);
                let mut score = 1i32;
                if states.has(STATE_SHOWING) {
                    score += 2;
                }
                if states.has(STATE_ACTIVE) {
                    score += 3;
                }
                if !wanted.is_empty() {
                    if !folded.is_empty() && folded == wanted {
                        score += 10;
                    } else if !folded.is_empty()
                        && (folded.contains(&wanted) || wanted.contains(&folded))
                    {
                        score += 5;
                    } else if pid <= 0 {
                        continue;
                    }
                }
                if best.as_ref().is_none_or(|b| score > b.0) {
                    best = Some((score, win_bus, win_path, raw_name));
                }
            }
        }

        Ok(best.map(|(_, b, p, name)| (b, p, name)))
    }

    /// Bounded DFS traversal (`MAX_DEPTH <= 16`, `MAX_ELEMENTS <= 200`, `MAX_VISITED <= 2000`)
    /// with strict fail-closed password/protected redaction.
    fn walk_window(
        conn: &mut DbusConnection,
        root_bus: &str,
        root_path: &str,
        root_name: &str,
        words: &str,
    ) -> (ControlsListResult, Vec<ListedControlRef>) {
        let wanted_words: Vec<String> = fold_name(words)
            .split_whitespace()
            .map(|s| s.to_string())
            .collect();

        let mut stack: Vec<(String, String, usize)> =
            vec![(root_bus.to_string(), root_path.to_string(), 0)];
        let mut visited: HashSet<(String, String)> = HashSet::with_capacity(256);
        let mut visited_count: usize = 0;

        let mut controls: Vec<ControlEntry> = Vec::new();
        let mut refs: Vec<ListedControlRef> = Vec::new();
        let mut texts: Vec<String> = Vec::new();
        let mut text_chars: usize = 0;
        let mut total_matched: usize = 0;
        let mut redacted_any = false;

        while let Some((bus, path, depth)) = stack.pop() {
            if visited_count >= MAX_VISITED {
                break;
            }
            if !visited.insert((bus.clone(), path.clone())) {
                continue;
            }
            visited_count += 1;

            // FAIL-CLOSED STEP 1 & 2: ALWAYS query GetRole and GetState BEFORE Name/Description/Text!
            let Ok(role) = atspi_get_role(conn, &bus, &path) else {
                continue;
            };
            let Ok(states) = atspi_get_state(conn, &bus, &path) else {
                continue;
            };

            let showing = states.has(STATE_SHOWING);

            // FAIL-CLOSED STEP 3: Password/protected check BEFORE touching Name, Description, or Text!
            let role_or_state_protected = is_password_or_protected(role, &states);
            let attrs_protected = if !role_or_state_protected
                && (role == ROLE_ENTRY || role == ROLE_TEXT)
            {
                has_protected_attributes(&atspi_get_attributes(conn, &bus, &path))
            } else {
                false
            };

            if role_or_state_protected || attrs_protected {
                redacted_any = true;
                if wanted_words.is_empty() && showing {
                    total_matched += 1;
                    if controls.len() < MAX_ELEMENTS {
                        let n = controls.len() + 1;
                        let rect = atspi_get_extents(conn, &bus, &path);
                        controls.push(ControlEntry {
                            n,
                            kind: "password field".to_string(),
                            name: "[REDACTED]".to_string(),
                            value: ControlValue::RedactedNull,
                            on: None,
                            selected: if states.has(STATE_SELECTED) {
                                Some(true)
                            } else {
                                None
                            },
                            greyed: if !states.has(STATE_ENABLED) {
                                Some(true)
                            } else {
                                None
                            },
                            focused: if states.has(STATE_FOCUSED) {
                                Some(true)
                            } else {
                                None
                            },
                            hidden: if !showing { Some(true) } else { None },
                            rect,
                            protected: true,
                        });
                        refs.push(ListedControlRef {
                            n,
                            bus_name: bus.clone(),
                            object_path: path.clone(),
                            protected: true,
                        });
                    }
                }
                // Do NOT descend into password field children or read any text from it!
                continue;
            }

            // Enqueue children within bounded depth
            if depth < MAX_DEPTH && visited_count < MAX_VISITED {
                let children = atspi_get_children(conn, &bus, &path);
                for (cbus, cpath) in children.into_iter().rev() {
                    stack.push((cbus, cpath, depth + 1));
                }
            }

            if let Some(kind) = role_to_kind(role) {
                let raw_label = atspi_get_label(conn, &bus, &path);
                let sensitive_by_name = is_sensitive_control_name(&raw_label);

                if sensitive_by_name {
                    redacted_any = true;
                    if wanted_words.is_empty() && showing {
                        total_matched += 1;
                        if controls.len() < MAX_ELEMENTS {
                            let n = controls.len() + 1;
                            let rect = atspi_get_extents(conn, &bus, &path);
                            controls.push(ControlEntry {
                                n,
                                kind: kind.to_string(),
                                name: "[REDACTED]".to_string(),
                                value: ControlValue::RedactedNull,
                                on: None,
                                selected: if states.has(STATE_SELECTED) {
                                    Some(true)
                                } else {
                                    None
                                },
                                greyed: if !states.has(STATE_ENABLED) {
                                    Some(true)
                                } else {
                                    None
                                },
                                focused: if states.has(STATE_FOCUSED) {
                                    Some(true)
                                } else {
                                    None
                                },
                                hidden: if !showing { Some(true) } else { None },
                                rect,
                                protected: true,
                            });
                            refs.push(ListedControlRef {
                                n,
                                bus_name: bus.clone(),
                                object_path: path.clone(),
                                protected: true,
                            });
                        }
                    }
                    continue;
                }

                if raw_label.is_empty() && !is_field_role(role) {
                    continue;
                }

                let folded_label = fold_name(&raw_label);
                if !wanted_words.is_empty() {
                    if !wanted_words.iter().all(|w| folded_label.contains(w.as_str())) {
                        continue;
                    }
                } else if !showing {
                    continue;
                }

                total_matched += 1;
                if controls.len() < MAX_ELEMENTS {
                    let n = controls.len() + 1;
                    let value = if is_field_role(role) || role == ROLE_COMBO_BOX {
                        match atspi_get_text(conn, &bus, &path, MAX_VALUE_CHARS) {
                            Some(t) if !t.is_empty() => ControlValue::Text(t),
                            _ => ControlValue::Omit,
                        }
                    } else if role == ROLE_SLIDER || role == ROLE_SPIN_BUTTON {
                        match atspi_get_numeric_value(conn, &bus, &path) {
                            Some(v) => ControlValue::Text(v),
                            None => ControlValue::Omit,
                        }
                    } else {
                        ControlValue::Omit
                    };

                    let on = if states.has(STATE_CHECKED) {
                        Some(true)
                    } else if is_checkable_role(role) {
                        Some(false)
                    } else {
                        None
                    };
                    let rect = atspi_get_extents(conn, &bus, &path);
                    let display_name = clamp_chars(&raw_label, 120);

                    controls.push(ControlEntry {
                        n,
                        kind: kind.to_string(),
                        name: display_name.clone(),
                        value,
                        on,
                        selected: if states.has(STATE_SELECTED) {
                            Some(true)
                        } else {
                            None
                        },
                        greyed: if !states.has(STATE_ENABLED) {
                            Some(true)
                        } else {
                            None
                        },
                        focused: if states.has(STATE_FOCUSED) {
                            Some(true)
                        } else {
                            None
                        },
                        hidden: if !showing { Some(true) } else { None },
                        rect,
                        protected: false,
                    });
                    refs.push(ListedControlRef {
                        n,
                        bus_name: bus,
                        object_path: path,
                        protected: false,
                    });
                }
            } else if is_text_role(role)
                && showing
                && wanted_words.is_empty()
                && text_chars < MAX_TEXT_CHARS
            {
                let mut text = atspi_get_name(conn, &bus, &path).trim().to_string();
                if text.is_empty() {
                    text = atspi_get_text(conn, &bus, &path, 400)
                        .unwrap_or_default()
                        .trim()
                        .to_string();
                }
                if !text.is_empty() && !is_sensitive_control_name(&text) {
                    let clipped = clamp_chars(&text, 400);
                    if !texts.contains(&clipped) {
                        text_chars += clipped.len();
                        texts.push(clipped);
                    }
                }
            }
        }

        let res = ControlsListResult {
            window: clamp_chars(root_name, 160),
            more: total_matched.saturating_sub(controls.len()),
            controls,
            text: texts,
            frame: atspi_get_extents(conn, root_bus, root_path).map(|r| (r.x, r.y)),
            toolkit: atspi_get_toolkit(conn, root_bus),
            redacted_any,
        };
        (res, refs)
    }

    pub fn list_controls(
        &mut self,
        pid: i64,
        title: &str,
        words: &str,
    ) -> Result<ControlsListResult, String> {
        let found = {
            let conn = self.ensure_connection()?;
            match Self::find_window(conn, pid, title) {
                Ok(w) => w,
                Err(_) => {
                    self.reset_connection();
                    let conn2 = self.ensure_connection()?;
                    Self::find_window(conn2, pid, title)?
                }
            }
        };
        let Some((win_bus, win_path, win_name)) = found else {
            return Err("BARE".to_string());
        };
        let conn = self.ensure_connection()?;
        let (res, refs) = Self::walk_window(conn, &win_bus, &win_path, &win_name, words);
        self.listed = refs;
        self.listed_pid = pid;
        Ok(res)
    }

    fn resolve_target(
        &mut self,
        pid: i64,
        title: &str,
        name: &str,
        which: Option<usize>,
        fields_only: bool,
    ) -> Result<(String, String, u32, StateSet, String), String> {
        // 1) If `which` is given and matches the cached list for this PID, re-verify live node.
        if let Some(n) = which {
            if self.listed_pid == pid {
                if let Some(cached) = self.listed.iter().find(|r| r.n == n).cloned() {
                    if cached.protected {
                        return Err(
                            "Refused password or protected control (fail-closed).".to_string()
                        );
                    }
                    let conn = self.ensure_connection()?;
                    let live_role = atspi_get_role(conn, &cached.bus_name, &cached.object_path)
                        .map_err(|_| {
                            "That window has changed. List its controls again.".to_string()
                        })?;
                    let live_states = atspi_get_state(conn, &cached.bus_name, &cached.object_path)
                        .map_err(|_| {
                            "That window has changed. List its controls again.".to_string()
                        })?;
                    if is_password_or_protected(live_role, &live_states)
                        || ((live_role == ROLE_ENTRY || live_role == ROLE_TEXT)
                            && has_protected_attributes(&atspi_get_attributes(
                                conn,
                                &cached.bus_name,
                                &cached.object_path,
                            )))
                    {
                        return Err(
                            "Refused password or protected control (fail-closed).".to_string()
                        );
                    }
                    let live_name = atspi_get_label(conn, &cached.bus_name, &cached.object_path);
                    if is_sensitive_control_name(&live_name) {
                        return Err(
                            "Refused sensitive/password control (fail-closed).".to_string()
                        );
                    }
                    if name.trim().is_empty() || fold_name(&live_name) == fold_name(name) {
                        return Ok((
                            cached.bus_name,
                            cached.object_path,
                            live_role,
                            live_states,
                            clamp_chars(&live_name, 120),
                        ));
                    }
                } else if name.trim().is_empty() {
                    return Err(format!(
                        "There is no number {n} in the last list for that window. List its controls again."
                    ));
                }
            } else if name.trim().is_empty() {
                return Err(format!(
                    "There is no number {n} in the last list for that window. List its controls again."
                ));
            }
        }

        // 2) Live bounded DFS search in target window.
        let conn = self.ensure_connection()?;
        let Some((win_bus, win_path, _)) = Self::find_window(conn, pid, title)? else {
            return Err("BARE".to_string());
        };

        let wanted = fold_name(name);
        let mut stack = vec![(win_bus, win_path, 0usize)];
        let mut visited: HashSet<(String, String)> = HashSet::with_capacity(256);
        let mut visited_count = 0usize;

        struct Candidate {
            exact: bool,
            usable: bool,
            closeness: i32,
            bus: String,
            path: String,
            role: u32,
            states: StateSet,
            name: String,
        }
        let mut ranked: Vec<Candidate> = Vec::new();

        while let Some((bus, path, depth)) = stack.pop() {
            if visited_count >= MAX_VISITED {
                break;
            }
            if !visited.insert((bus.clone(), path.clone())) {
                continue;
            }
            visited_count += 1;

            let Ok(role) = atspi_get_role(conn, &bus, &path) else {
                continue;
            };
            let Ok(states) = atspi_get_state(conn, &bus, &path) else {
                continue;
            };

            // FAIL-CLOSED: check role & state BEFORE reading Name/Description/Text!
            if is_password_or_protected(role, &states)
                || ((role == ROLE_ENTRY || role == ROLE_TEXT)
                    && has_protected_attributes(&atspi_get_attributes(conn, &bus, &path)))
            {
                if wanted == "password"
                    || wanted == "[redacted]"
                    || wanted == "password field"
                    || (fields_only && wanted.is_empty() && states.has(STATE_FOCUSED))
                {
                    return Err("Refused password or protected control (fail-closed).".to_string());
                }
                continue;
            }

            if depth < MAX_DEPTH && visited_count < MAX_VISITED {
                let children = atspi_get_children(conn, &bus, &path);
                for (cbus, cpath) in children.into_iter().rev() {
                    stack.push((cbus, cpath, depth + 1));
                }
            }

            if fields_only {
                let editable = states.has(STATE_EDITABLE);
                if !editable && role != ROLE_ENTRY && role != ROLE_SPIN_BUTTON && role != ROLE_TEXT
                {
                    continue;
                }
            } else if role_to_kind(role).is_none() {
                continue;
            }

            let raw_label = atspi_get_label(conn, &bus, &path);
            let label = fold_name(&raw_label);
            if is_sensitive_control_name(&raw_label) {
                if !wanted.is_empty() && (label == wanted || label.contains(&wanted)) {
                    return Err("Refused sensitive/password control (fail-closed).".to_string());
                }
                continue;
            }

            let usable = states.has(STATE_SHOWING) && states.has(STATE_ENABLED);
            let mut exact = false;
            let closeness: i32;
            if fields_only && wanted.is_empty() {
                closeness = if states.has(STATE_FOCUSED) { 30 } else { 10 };
            } else if label.is_empty() || wanted.is_empty() {
                continue;
            } else if label == wanted {
                exact = true;
                closeness = 100;
            } else if wanted.chars().count() < 3 {
                continue;
            } else if label.starts_with(&wanted) {
                closeness = 60;
            } else if wanted
                .split_whitespace()
                .all(|w| label.split_whitespace().any(|lw| lw == w))
            {
                closeness = 45;
            } else if label.contains(&wanted) {
                closeness = 30;
            } else {
                continue;
            }

            ranked.push(Candidate {
                exact,
                usable,
                closeness,
                bus,
                path,
                role,
                states,
                name: clamp_chars(&raw_label, 120),
            });
        }

        if ranked.is_empty() {
            return Err("NOMATCH".to_string());
        }

        ranked.sort_by(|a, b| {
            b.exact
                .cmp(&a.exact)
                .then(b.usable.cmp(&a.usable))
                .then(b.closeness.cmp(&a.closeness))
        });

        if !fields_only {
            let exact_matches: Vec<&Candidate> = ranked.iter().filter(|c| c.exact).collect();
            if exact_matches.is_empty() {
                let near: Vec<&Candidate> = ranked.iter().filter(|c| c.usable).take(8).collect();
                if near.is_empty() {
                    return Err("NOMATCH".to_string());
                }
                let choices_json = near
                    .iter()
                    .enumerate()
                    .map(|(i, c)| {
                        format!(
                            "{{\"n\":{},\"kind\":{},\"name\":{}}}",
                            i + 1,
                            json_escape(role_to_kind(c.role).unwrap_or("control")),
                            json_escape(&c.name)
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                return Err(format!("CLOSEST [{choices_json}]"));
            }
            let top_usable = exact_matches[0].usable;
            let top: Vec<&Candidate> = exact_matches
                .into_iter()
                .filter(|c| c.usable == top_usable)
                .collect();
            if top.len() > 1 {
                let choices_json = top
                    .iter()
                    .take(12)
                    .enumerate()
                    .map(|(i, c)| {
                        format!(
                            "{{\"n\":{},\"kind\":{},\"name\":{}}}",
                            i + 1,
                            json_escape(role_to_kind(c.role).unwrap_or("control")),
                            json_escape(&c.name)
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                return Err(format!("SEVERAL [{choices_json}]"));
            }
            let chosen = top[0];
            return Ok((
                chosen.bus.clone(),
                chosen.path.clone(),
                chosen.role,
                chosen.states,
                chosen.name.clone(),
            ));
        }

        let best = &ranked[0];
        let tied: Vec<&Candidate> = ranked
            .iter()
            .filter(|c| {
                c.exact == best.exact && c.usable == best.usable && c.closeness == best.closeness
            })
            .collect();
        if tied.len() > 1 {
            let choices_json = tied
                .iter()
                .take(12)
                .enumerate()
                .map(|(i, c)| {
                    format!(
                        "{{\"n\":{},\"kind\":{},\"name\":{}}}",
                        i + 1,
                        json_escape(role_to_kind(c.role).unwrap_or("field")),
                        json_escape(&c.name)
                    )
                })
                .collect::<Vec<_>>()
                .join(",");
            return Err(format!("SEVERAL [{choices_json}]"));
        }

        Ok((
            best.bus.clone(),
            best.path.clone(),
            best.role,
            best.states,
            best.name.clone(),
        ))
    }

    pub fn press_control(
        &mut self,
        pid: i64,
        title: &str,
        name: &str,
        which: Option<usize>,
        rehearse: bool,
        has_xdotool: bool,
    ) -> Result<PressResult, String> {
        let (bus, path, role, states, label) =
            self.resolve_target(pid, title, name, which, false)?;

        // Re-check security invariants fail-closed right before acting.
        if is_password_or_protected(role, &states) || is_sensitive_control_name(&label) {
            return Err("Refused to press password or protected control.".to_string());
        }
        let kind = role_to_kind(role).unwrap_or("control").to_string();
        if !states.has(STATE_ENABLED) {
            return Err(format!("The {kind} \"{label}\" is greyed out right now."));
        }
        if rehearse {
            return Ok(PressResult {
                kind,
                name: label,
                on: None,
                rehearsed: true,
            });
        }

        let conn = self.ensure_connection()?;
        let mut done = atspi_do_action(conn, &bus, &path).unwrap_or(false);

        // Fallback to safe bounds-checked click when Action interface did not succeed.
        if !done && has_xdotool && env::var_os("AI_CHAN_NO_VIRTUAL_INPUT").is_none() {
            if let Some(rect) = atspi_get_extents(conn, &bus, &path) {
                if rect.x >= 0
                    && rect.y >= 0
                    && rect.width > 0
                    && rect.height > 0
                    && rect.x.saturating_add(rect.width) <= 16_384
                    && rect.y.saturating_add(rect.height) <= 16_384
                {
                    let cx = (rect.x + rect.width / 2).to_string();
                    let cy = (rect.y + rect.height / 2).to_string();
                    if run_argv_timeout("xdotool", &["mousemove", "--", &cx, &cy], SUBPROCESS_TIMEOUT)
                        .is_ok()
                        && run_argv_timeout("xdotool", &["click", "1"], SUBPROCESS_TIMEOUT).is_ok()
                    {
                        done = true;
                    }
                }
            }
        }

        if !done {
            return Err(format!("The {kind} \"{label}\" cannot be pressed this way."));
        }

        let after_on = if is_checkable_role(role) {
            atspi_get_state(conn, &bus, &path)
                .ok()
                .map(|s| s.has(STATE_CHECKED))
        } else {
            None
        };

        Ok(PressResult {
            kind,
            name: label,
            on: after_on,
            rehearsed: false,
        })
    }

    pub fn fill_control(
        &mut self,
        pid: i64,
        title: &str,
        name: &str,
        which: Option<usize>,
        text: &str,
        rehearse: bool,
    ) -> Result<FillResult, String> {
        let (bus, path, role, states, label) =
            self.resolve_target(pid, title, name, which, true)?;

        // Fail-closed security checks BEFORE touching EditableText!
        if is_password_or_protected(role, &states) || is_sensitive_control_name(&label) {
            return Err("Refused to fill password or protected control.".to_string());
        }
        if states.has(STATE_READ_ONLY) || !states.has(STATE_EDITABLE) {
            return Err(format!("The field \"{label}\" is read-only and cannot be filled."));
        }
        if !states.has(STATE_ENABLED) {
            return Err(format!("The field \"{label}\" is greyed out right now."));
        }
        if states.has(STATE_MULTI_LINE) || role == ROLE_DOCUMENT_TEXT || role == ROLE_PARAGRAPH {
            return Err(format!(
                "\"{label}\" is a document or multi-line text box, not a single-line field."
            ));
        }
        if rehearse {
            return Ok(FillResult {
                field: label,
                now: text.to_string(),
                rehearsed: true,
            });
        }

        let conn = self.ensure_connection()?;
        let ok = atspi_set_text_contents(conn, &bus, &path, text)
            .map_err(|e| format!("Failed to set text contents on \"{label}\": {e}"))?;
        if !ok {
            return Err(format!("The field \"{label}\" refused SetTextContents."));
        }
        Ok(FillResult {
            field: label,
            now: text.to_string(),
            rehearsed: false,
        })
    }

    /// Reads the active foreground selection over AT-SPI2 without toggling the switch,
    /// injecting input, or reading password/protected controls (fail-closed).
    pub fn read_selection(&mut self) -> String {
        let conn = match self.ensure_connection() {
            Ok(c) => c,
            Err(_) => return "\"none\":\"not-on-bus\"".to_string(),
        };
        let apps = atspi_get_children(
            conn,
            "org.a11y.atspi.Registry",
            "/org/a11y/atspi/accessible/root",
        );
        if apps.is_empty() {
            return "\"none\":\"not-on-bus\"".to_string();
        }
        let mut active_app: Option<(String, String, String, i64, String)> = None;
        for (app_bus, app_path) in apps {
            let frames = atspi_get_children(conn, &app_bus, &app_path);
            for (f_bus, f_path) in frames {
                let Ok(st) = atspi_get_state(conn, &f_bus, &f_path) else {
                    continue;
                };
                if st.has(STATE_ACTIVE) {
                    let app_name = atspi_get_name(conn, &app_bus, &app_path);
                    let pid = atspi_get_pid(conn, &app_bus).unwrap_or(-1);
                    let kit_raw = atspi_get_toolkit(conn, &app_bus)
                        .map(|(n, _)| n.to_ascii_lowercase())
                        .unwrap_or_default();
                    let app_lc = app_name.to_ascii_lowercase();
                    let toolkit = if app_lc.contains("konsole") {
                        "konsole"
                    } else if app_lc.contains("firefox") {
                        "firefox"
                    } else if app_lc.contains("chrom") || app_lc.contains("brave") || app_lc.contains("edge") {
                        "chrome"
                    } else if kit_raw.contains("gtk") {
                        "gtk"
                    } else if kit_raw.contains("qt") {
                        "qt"
                    } else {
                        "other"
                    };
                    active_app = Some((f_bus, f_path, app_name, pid, toolkit.to_string()));
                    break;
                }
            }
            if active_app.is_some() {
                break;
            }
        }
        let Some((frame_bus, frame_path, app_name, pid, toolkit)) = active_app else {
            return "\"none\":\"no-focus\"".to_string();
        };

        let mut stack: Vec<(String, String, usize)> = vec![(frame_bus, frame_path, 0)];
        let mut visited: HashSet<(String, String)> = HashSet::new();
        let mut saw_protected = false;
        while let Some((bus, path, depth)) = stack.pop() {
            if visited.len() >= MAX_VISITED || depth > MAX_DEPTH {
                break;
            }
            if !visited.insert((bus.clone(), path.clone())) {
                continue;
            }
            let Ok(role) = atspi_get_role(conn, &bus, &path) else {
                continue;
            };
            let Ok(states) = atspi_get_state(conn, &bus, &path) else {
                continue;
            };
            let attrs = atspi_get_attributes(conn, &bus, &path);
            let is_sensitive = is_password_or_protected(role, &states)
                || has_protected_attributes(&attrs);
            if is_sensitive {
                if states.has(STATE_FOCUSED) {
                    saw_protected = true;
                }
                continue;
            }
            if is_text_role(role) || states.has(STATE_EDITABLE) || states.has(STATE_FOCUSED) {
                let label = atspi_get_label(conn, &bus, &path);
                if is_sensitive_control_name(&label) {
                    if states.has(STATE_FOCUSED) {
                        saw_protected = true;
                    }
                    continue;
                }
                if let Ok(n_sel) = conn
                    .call(
                        &bus,
                        &path,
                        "org.a11y.atspi.Text",
                        "GetNSelections",
                        "",
                        &[],
                    )
                    .and_then(|r| DbusReader::new(&r.body, r.is_be).read_i32())
                {
                    if n_sel > 0 {
                        if let Ok((start, end)) = conn
                            .call(
                                &bus,
                                &path,
                                "org.a11y.atspi.Text",
                                "GetSelection",
                                "i",
                                &{
                                    let mut w = DbusWriter::new();
                                    w.write_i32(0);
                                    w.into_bytes()
                                },
                            )
                            .and_then(|r| {
                                let mut dr = DbusReader::new(&r.body, r.is_be);
                                Ok((dr.read_i32()?, dr.read_i32()?))
                            })
                        {
                            if end > start && start >= 0 {
                                let capped_end = end.min(start.saturating_add(MAX_TEXT_CHARS as i32));
                                if let Ok(text) = conn
                                    .call(
                                        &bus,
                                        &path,
                                        "org.a11y.atspi.Text",
                                        "GetText",
                                        "ii",
                                        &{
                                            let mut w = DbusWriter::new();
                                            w.write_i32(start);
                                            w.write_i32(capped_end);
                                            w.into_bytes()
                                        },
                                    )
                                    .and_then(|r| DbusReader::new(&r.body, r.is_be).read_string())
                                {
                                    if !text.trim().is_empty() {
                                        let cut = end > capped_end;
                                        return format!(
                                            "\"text\":{},\"toolkit\":{},\"app\":{},\"pid\":{pid},\"start\":{start},\"end\":{end},\"cut\":{cut}",
                                            json_escape(&text),
                                            json_escape(&toolkit),
                                            json_escape(&app_name),
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if depth < MAX_DEPTH {
                for child in atspi_get_children(conn, &bus, &path)
                    .into_iter()
                    .take(MAX_CHILDREN_PER_NODE)
                {
                    stack.push((child.0, child.1, depth + 1));
                }
            }
        }
        let _ = saw_protected;
        "\"none\":\"no-selection\"".to_string()
    }
}

impl Drop for AtspiSession {
    fn drop(&mut self) {
        self.switch_off();
    }
}

/// Convenience helper for live smoke checks against an AT-SPI2 bus socket.
#[allow(dead_code)]
pub fn probe_atspi_registry_app_count(address: &str) -> Result<usize, String> {
    let mut conn = DbusConnection::connect(address)?;
    let apps = atspi_get_children(
        &mut conn,
        "org.a11y.atspi.Registry",
        "/org/a11y/atspi/accessible/root",
    );
    Ok(apps.len())
}

// ---------- Unit Tests (Wire Codec + Mock Unix-Socket AT-SPI2 Bus + Fail-Closed Redaction) ----------

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_list(frame: Option<(i32, i32)>) -> ControlsListResult {
        empty_list_with(frame, None)
    }

    fn empty_list_with(
        frame: Option<(i32, i32)>,
        toolkit: Option<(String, String)>,
    ) -> ControlsListResult {
        ControlsListResult {
            window: "w".to_string(),
            controls: Vec::new(),
            more: 0,
            text: Vec::new(),
            frame,
            toolkit,
            redacted_any: false,
        }
    }

    #[test]
    fn controls_list_json_carries_the_window_origin_only_when_known() {
        let with = empty_list(Some((0, 0))).to_json_fields();
        assert!(with.contains("\"frame\":{\"x\":0,\"y\":0}"), "{with}");
        assert!(with.find("\"text\"") < with.find("\"frame\""), "{with}");
        let without = empty_list(None).to_json_fields();
        assert!(!without.contains("\"frame\""), "{without}");
    }

    #[test]
    fn controls_list_json_names_the_toolkit_only_when_known() {
        let with = empty_list_with(
            Some((0, 0)),
            Some(("GTK".to_string(), "4.24.2".to_string())),
        )
        .to_json_fields();
        assert!(
            with.contains("\"toolkit\":{\"name\":\"GTK\",\"version\":\"4.24.2\"}"),
            "{with}"
        );
        assert!(with.find("\"frame\"") < with.find("\"toolkit\""), "{with}");
        let without = empty_list_with(Some((0, 0)), None).to_json_fields();
        assert!(!without.contains("\"toolkit\""), "{without}");
    }
    use std::io;
    use std::os::unix::net::UnixListener;
    use std::sync::{Arc, Mutex};
    use std::thread;

    fn send_dbus_reply(
        stream: &mut UnixStream,
        reply_serial: u32,
        body_sig: &str,
        body: &[u8],
    ) -> io::Result<()> {
        let mut fields = DbusWriter::new();
        // Field 5: REPLY_SERIAL (u)
        fields.align(8);
        fields.write_u8(5);
        fields.write_signature("u");
        fields.write_u32(reply_serial);
        if !body_sig.is_empty() {
            fields.write_header_field_str(8, "g", body_sig);
        }
        let fields_bytes = fields.into_bytes();

        let mut msg = DbusWriter::new();
        msg.write_u8(b'l');
        msg.write_u8(2); // METHOD_RETURN
        msg.write_u8(0);
        msg.write_u8(1);
        msg.write_u32(body.len() as u32);
        msg.write_u32(reply_serial + 1000);
        msg.write_u32(fields_bytes.len() as u32);
        msg.buf.extend_from_slice(&fields_bytes);
        msg.align(8);
        msg.buf.extend_from_slice(body);
        stream.write_all(&msg.into_bytes())?;
        stream.flush()
    }

    fn send_dbus_error(
        stream: &mut UnixStream,
        reply_serial: u32,
        err_name: &str,
        err_msg: &str,
    ) -> io::Result<()> {
        let mut body = DbusWriter::new();
        body.write_string(err_msg);
        let body_bytes = body.into_bytes();

        let mut fields = DbusWriter::new();
        fields.align(8);
        fields.write_u8(5);
        fields.write_signature("u");
        fields.write_u32(reply_serial);
        fields.write_header_field_str(4, "s", err_name);
        fields.write_header_field_str(8, "g", "s");
        let fields_bytes = fields.into_bytes();

        let mut msg = DbusWriter::new();
        msg.write_u8(b'l');
        msg.write_u8(3); // ERROR
        msg.write_u8(0);
        msg.write_u8(1);
        msg.write_u32(body_bytes.len() as u32);
        msg.write_u32(reply_serial + 2000);
        msg.write_u32(fields_bytes.len() as u32);
        msg.buf.extend_from_slice(&fields_bytes);
        msg.align(8);
        msg.buf.extend_from_slice(&body_bytes);
        stream.write_all(&msg.into_bytes())?;
        stream.flush()
    }

    struct MockCallLog {
        calls: Vec<(String, String, String)>, // (path, member, extra)
        filled_texts: Vec<(String, String)>,
        actions_done: Vec<(String, i32)>,
    }

    fn spawn_mock_atspi_bus(
        sock_path: &Path,
        log: Arc<Mutex<MockCallLog>>,
    ) -> thread::JoinHandle<()> {
        let listener = UnixListener::bind(sock_path).expect("bind mock dbus socket");
        thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            // Read NUL + SASL AUTH line + BEGIN
            let mut nul = [0u8; 1];
            if stream.read_exact(&mut nul).is_err() {
                return;
            }
            let _auth = read_crlf_line(&mut stream, 512).unwrap_or_default();
            let _ = stream.write_all(b"OK 0123456789abcdef0123456789abcdef\r\n");
            let _ = stream.flush();
            let _begin = read_crlf_line(&mut stream, 512).unwrap_or_default();

            loop {
                let mut hdr = [0u8; 16];
                if stream.read_exact(&mut hdr).is_err() {
                    break;
                }
                let is_be = hdr[0] == b'B';
                let body_len = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as usize;
                let serial = u32::from_le_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);
                let fields_len = u32::from_le_bytes([hdr[12], hdr[13], hdr[14], hdr[15]]) as usize;
                let pad = (8 - ((16 + fields_len) % 8)) % 8;
                let mut fields_buf = vec![0u8; fields_len + pad];
                if stream.read_exact(&mut fields_buf).is_err() {
                    break;
                }
                let mut body_buf = vec![0u8; body_len];
                if body_len > 0 && stream.read_exact(&mut body_buf).is_err() {
                    break;
                }

                // Parse path (1), iface (2), member (3)
                let mut r = DbusReader::new(&fields_buf[..fields_len], is_be);
                let mut path = String::new();
                let mut member = String::new();
                while r.remaining() > 0 {
                    let _ = r.align(8);
                    if r.remaining() == 0 {
                        break;
                    }
                    let code = r.read_u8().unwrap_or(0);
                    let sig = r.read_signature().unwrap_or_default();
                    match (code, sig.as_str()) {
                        (1, "o") => path = r.read_string().unwrap_or_default(),
                        (3, "s") => member = r.read_string().unwrap_or_default(),
                        _ => {
                            let mut idx = 0;
                            let _ = r.skip_single_type(sig.as_bytes(), &mut idx, 0);
                        }
                    }
                }

                let mut extra = String::new();
                if member == "Get" {
                    let mut br = DbusReader::new(&body_buf, is_be);
                    let _iface = br.read_string().unwrap_or_default();
                    extra = br.read_string().unwrap_or_default();
                }

                {
                    let mut guard = log.lock().unwrap();
                    guard.calls.push((path.clone(), member.clone(), extra.clone()));
                }

                match (path.as_str(), member.as_str()) {
                    ("/org/freedesktop/DBus", "Hello") => {
                        let mut w = DbusWriter::new();
                        w.write_string(":1.99");
                        let _ = send_dbus_reply(&mut stream, serial, "s", &w.into_bytes());
                    }
                    ("/org/freedesktop/DBus", "GetConnectionUnixProcessID") => {
                        let mut w = DbusWriter::new();
                        w.write_u32(4242);
                        let _ = send_dbus_reply(&mut stream, serial, "u", &w.into_bytes());
                    }
                    ("/org/a11y/atspi/accessible/root", "GetChildren") => {
                        let mut elem = DbusWriter::new();
                        elem.align(8);
                        elem.write_string(":1.10");
                        elem.write_object_path("/app/root");
                        let eb = elem.into_bytes();
                        let mut w = DbusWriter::new();
                        w.write_u32(eb.len() as u32);
                        w.align(8);
                        w.buf.extend_from_slice(&eb);
                        let _ = send_dbus_reply(&mut stream, serial, "a(so)", &w.into_bytes());
                    }
                    ("/app/root", "GetChildren") => {
                        let mut elem = DbusWriter::new();
                        elem.align(8);
                        elem.write_string(":1.10");
                        elem.write_object_path("/app/win");
                        let eb = elem.into_bytes();
                        let mut w = DbusWriter::new();
                        w.write_u32(eb.len() as u32);
                        w.align(8);
                        w.buf.extend_from_slice(&eb);
                        let _ = send_dbus_reply(&mut stream, serial, "a(so)", &w.into_bytes());
                    }
                    ("/app/win", "GetChildren") => {
                        let mut elem = DbusWriter::new();
                        for child in [
                            "/app/btn_save",
                            "/app/pwd_field",
                            "/app/protected_field",
                            "/app/sensitive_field",
                            "/app/entry_note",
                            "/app/readonly_field",
                            "/app/disabled_btn",
                        ] {
                            elem.align(8);
                            elem.write_string(":1.10");
                            elem.write_object_path(child);
                        }
                        let eb = elem.into_bytes();
                        let mut w = DbusWriter::new();
                        w.write_u32(eb.len() as u32);
                        w.align(8);
                        w.buf.extend_from_slice(&eb);
                        let _ = send_dbus_reply(&mut stream, serial, "a(so)", &w.into_bytes());
                    }
                    (_, "GetChildren") => {
                        let mut w = DbusWriter::new();
                        w.write_u32(0);
                        w.align(8);
                        let _ = send_dbus_reply(&mut stream, serial, "a(so)", &w.into_bytes());
                    }
                    (p, "GetRole") => {
                        let role = match p {
                            "/app/win" => ROLE_FRAME,
                            "/app/btn_save" | "/app/disabled_btn" => ROLE_PUSH_BUTTON,
                            "/app/pwd_field" => ROLE_PASSWORD_TEXT,
                            "/app/protected_field"
                            | "/app/sensitive_field"
                            | "/app/entry_note"
                            | "/app/readonly_field" => ROLE_ENTRY,
                            _ => ROLE_LABEL,
                        };
                        let mut w = DbusWriter::new();
                        w.write_u32(role);
                        let _ = send_dbus_reply(&mut stream, serial, "u", &w.into_bytes());
                    }
                    (p, "GetState") => {
                        let showing_enabled = (1u32 << STATE_SHOWING) | (1u32 << STATE_ENABLED);
                        let (low, high) = match p {
                            "/app/win" => (
                                showing_enabled | (1u32 << STATE_ACTIVE),
                                0u32,
                            ),
                            "/app/pwd_field" => (
                                showing_enabled | (1u32 << STATE_EDITABLE),
                                0u32,
                            ),
                            "/app/protected_field" => (
                                showing_enabled | (1u32 << STATE_EDITABLE),
                                1u32 << (STATE_PROTECTED - 32),
                            ),
                            "/app/sensitive_field" | "/app/entry_note" => (
                                showing_enabled
                                    | (1u32 << STATE_EDITABLE)
                                    | (1u32 << STATE_FOCUSED),
                                0u32,
                            ),
                            "/app/readonly_field" => (
                                showing_enabled,
                                1u32 << (STATE_READ_ONLY - 32),
                            ),
                            "/app/disabled_btn" => (1u32 << STATE_SHOWING, 0u32),
                            _ => (showing_enabled, 0u32),
                        };
                        let mut w = DbusWriter::new();
                        w.write_u32(8);
                        w.write_u32(low);
                        w.write_u32(high);
                        let _ = send_dbus_reply(&mut stream, serial, "au", &w.into_bytes());
                    }
                    (_, "GetAttributes") => {
                        let mut w = DbusWriter::new();
                        w.write_u32(0);
                        w.align(8);
                        let _ = send_dbus_reply(&mut stream, serial, "a{ss}", &w.into_bytes());
                    }
                    (p, "Get") => {
                        if extra == "Name" {
                            let val = match p {
                                "/app/win" => "Astra Editor",
                                "/app/btn_save" => "Save Draft",
                                "/app/pwd_field" => "SUPER-SECRET-PASSWORD-LABEL",
                                "/app/protected_field" => "PROTECTED-SECRET-LABEL",
                                "/app/sensitive_field" => "API Key Secret",
                                "/app/entry_note" => "Title",
                                "/app/readonly_field" => "Document ID",
                                "/app/disabled_btn" => "Disabled Submit",
                                _ => "",
                            };
                            let mut w = DbusWriter::new();
                            w.write_signature("s");
                            w.write_string(val);
                            let _ = send_dbus_reply(&mut stream, serial, "v", &w.into_bytes());
                        } else if extra == "CharacterCount" {
                            let count = match p {
                                "/app/entry_note" => 5,
                                "/app/pwd_field" | "/app/sensitive_field" => 20,
                                _ => 0,
                            };
                            let mut w = DbusWriter::new();
                            w.write_signature("i");
                            w.write_i32(count);
                            let _ = send_dbus_reply(&mut stream, serial, "v", &w.into_bytes());
                        } else if extra == "NActions" {
                            let mut w = DbusWriter::new();
                            w.write_signature("i");
                            w.write_i32(1);
                            let _ = send_dbus_reply(&mut stream, serial, "v", &w.into_bytes());
                        } else {
                            let mut w = DbusWriter::new();
                            w.write_signature("s");
                            w.write_string("");
                            let _ = send_dbus_reply(&mut stream, serial, "v", &w.into_bytes());
                        }
                    }
                    (p, "GetText") => {
                        let txt = match p {
                            "/app/entry_note" => "Hello",
                            _ => "SHOULD-NEVER-BE-READ",
                        };
                        let mut w = DbusWriter::new();
                        w.write_string(txt);
                        let _ = send_dbus_reply(&mut stream, serial, "s", &w.into_bytes());
                    }
                    (_, "GetExtents") => {
                        let mut w = DbusWriter::new();
                        w.align(8);
                        w.write_i32(100);
                        w.write_i32(200);
                        w.write_i32(120);
                        w.write_i32(32);
                        let _ = send_dbus_reply(&mut stream, serial, "(iiii)", &w.into_bytes());
                    }
                    (_, "GetName") => {
                        let mut w = DbusWriter::new();
                        w.write_string("click");
                        let _ = send_dbus_reply(&mut stream, serial, "s", &w.into_bytes());
                    }
                    (p, "DoAction") => {
                        let idx = DbusReader::new(&body_buf, is_be).read_i32().unwrap_or(0);
                        log.lock().unwrap().actions_done.push((p.to_string(), idx));
                        let mut w = DbusWriter::new();
                        w.write_bool(true);
                        let _ = send_dbus_reply(&mut stream, serial, "b", &w.into_bytes());
                    }
                    (p, "SetTextContents") => {
                        let txt = DbusReader::new(&body_buf, is_be)
                            .read_string()
                            .unwrap_or_default();
                        log.lock().unwrap().filled_texts.push((p.to_string(), txt));
                        let mut w = DbusWriter::new();
                        w.write_bool(true);
                        let _ = send_dbus_reply(&mut stream, serial, "b", &w.into_bytes());
                    }
                    _ => {
                        let _ = send_dbus_error(
                            &mut stream,
                            serial,
                            "org.freedesktop.DBus.Error.UnknownMethod",
                            "Unknown mock method",
                        );
                    }
                }
            }
        })
    }

    #[test]
    fn parses_dbus_unix_path_and_abstract_addresses() {
        assert_eq!(
            parse_dbus_address("unix:path=/run/user/1000/at-spi/bus_0,guid=abc"),
            Some(DbusEndpoint::Path(
                "/run/user/1000/at-spi/bus_0".to_string()
            ))
        );
        assert_eq!(
            parse_dbus_address("unix:abstract=/tmp/dbus-test%20bus,guid=123"),
            Some(DbusEndpoint::Abstract("/tmp/dbus-test bus".to_string()))
        );
        assert_eq!(parse_dbus_address("tcp:host=127.0.0.1,port=1234"), None);
    }

    #[test]
    fn redacts_passwords_and_protected_controls_fail_closed_before_reading_name_or_text() {
        let dir = env::temp_dir().join(format!("astra-atspi-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let sock_path = dir.join("atspi.sock");
        let _ = fs::remove_file(&sock_path);

        let log = Arc::new(Mutex::new(MockCallLog {
            calls: Vec::new(),
            filled_texts: Vec::new(),
            actions_done: Vec::new(),
        }));
        let handle = spawn_mock_atspi_bus(&sock_path, Arc::clone(&log));

        let addr = format!("unix:path={}", sock_path.display());
        let conn = DbusConnection::connect(&addr).expect("connect mock atspi bus");
        let mut session = AtspiSession::new();
        session.conn = Some(conn);

        // 1) List controls
        let listed = session
            .list_controls(4242, "Astra Editor", "")
            .expect("list_controls succeeds");
        assert_eq!(listed.window, "Astra Editor");
        assert!(listed.redacted_any);

        let json_out = listed.to_json_fields();
        // NEVER leaks password label, protected label, or sensitive field text!
        assert!(!json_out.contains("SUPER-SECRET-PASSWORD-LABEL"));
        assert!(!json_out.contains("PROTECTED-SECRET-LABEL"));
        assert!(!json_out.contains("SHOULD-NEVER-BE-READ"));
        assert!(json_out.contains("\"name\":\"[REDACTED]\",\"value\":null"));
        assert!(json_out.contains("\"name\":\"Save Draft\""));
        assert!(json_out.contains("\"name\":\"Title\",\"value\":\"Hello\""));

        // Verify mock call log: Name, Description, and GetText were NEVER called on /app/pwd_field or /app/protected_field!
        {
            let guard = log.lock().unwrap();
            for (p, member, extra) in &guard.calls {
                if p == "/app/pwd_field" || p == "/app/protected_field" {
                    assert_ne!(
                        member, "GetText",
                        "GetText must NEVER be called on {p}"
                    );
                    assert!(
                        !(member == "Get" && (extra == "Name" || extra == "Description")),
                        "Name/Description must NEVER be read on {p} (got {member}/{extra})"
                    );
                }
                if p == "/app/sensitive_field" {
                    assert_ne!(
                        member, "GetText",
                        "GetText must NEVER be called on sensitive-named field"
                    );
                }
            }
        }

        // 2) Refuse press on password, protected, and disabled controls
        let pwd_n = listed
            .controls
            .iter()
            .find(|c| c.kind == "password field")
            .unwrap()
            .n;
        assert!(session
            .press_control(4242, "Astra Editor", "", Some(pwd_n), false, false)
            .is_err());
        assert!(session
            .press_control(4242, "Astra Editor", "Disabled Submit", None, false, false)
            .is_err());

        // 3) Succeed press on safe button via DoAction(0)
        let press_ok = session
            .press_control(4242, "Astra Editor", "Save Draft", None, false, false)
            .expect("press Save Draft succeeds");
        assert_eq!(press_ok.name, "Save Draft");
        assert_eq!(press_ok.kind, "button");

        // 4) Refuse fill on password, sensitive, and read-only fields
        assert!(session
            .fill_control(4242, "Astra Editor", "", Some(pwd_n), "hunter2", false)
            .is_err());
        assert!(session
            .fill_control(4242, "Astra Editor", "API Key Secret", None, "sk-123", false)
            .is_err());
        assert!(session
            .fill_control(4242, "Astra Editor", "Document ID", None, "999", false)
            .is_err());

        // 5) Succeed fill on safe editable field via EditableText.SetTextContents
        let fill_ok = session
            .fill_control(4242, "Astra Editor", "Title", None, "Updated Note", false)
            .expect("fill Title succeeds");
        assert_eq!(fill_ok.field, "Title");
        assert_eq!(fill_ok.now, "Updated Note");

        // Verify exact D-Bus side effects
        {
            let guard = log.lock().unwrap();
            assert_eq!(
                guard.actions_done,
                vec![("/app/btn_save".to_string(), 0)]
            );
            assert_eq!(
                guard.filled_texts,
                vec![("/app/entry_note".to_string(), "Updated Note".to_string())]
            );
        }

        drop(session);
        let _ = handle.join();
        let _ = fs::remove_file(&sock_path);
        let _ = fs::remove_dir(&dir);
    }

    #[test]
    fn enforces_dfs_bounds_and_cycle_detection() {
        assert_eq!(MAX_DEPTH, 16);
        assert_eq!(MAX_ELEMENTS, 200);
        assert_eq!(MAX_VISITED, 2000);

        let dir = env::temp_dir().join(format!("astra-atspi-cycle-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let sock_path = dir.join("atspi-cycle.sock");
        let _ = fs::remove_file(&sock_path);

        let listener = UnixListener::bind(&sock_path).expect("bind cycle mock socket");
        let handle = thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let mut nul = [0u8; 1];
            if stream.read_exact(&mut nul).is_err() {
                return;
            }
            let _ = read_crlf_line(&mut stream, 512);
            let _ = stream.write_all(b"OK 0123456789abcdef0123456789abcdef\r\n");
            let _ = stream.flush();
            let _ = read_crlf_line(&mut stream, 512);

            loop {
                let mut hdr = [0u8; 16];
                if stream.read_exact(&mut hdr).is_err() {
                    break;
                }
                let is_be = hdr[0] == b'B';
                let body_len = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as usize;
                let serial = u32::from_le_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);
                let fields_len = u32::from_le_bytes([hdr[12], hdr[13], hdr[14], hdr[15]]) as usize;
                let pad = (8 - ((16 + fields_len) % 8)) % 8;
                let mut fields_buf = vec![0u8; fields_len + pad];
                if stream.read_exact(&mut fields_buf).is_err() {
                    break;
                }
                let mut body_buf = vec![0u8; body_len];
                if body_len > 0 && stream.read_exact(&mut body_buf).is_err() {
                    break;
                }

                let mut r = DbusReader::new(&fields_buf[..fields_len], is_be);
                let mut path = String::new();
                let mut member = String::new();
                while r.remaining() > 0 {
                    let _ = r.align(8);
                    if r.remaining() == 0 {
                        break;
                    }
                    let code = r.read_u8().unwrap_or(0);
                    let sig = r.read_signature().unwrap_or_default();
                    match (code, sig.as_str()) {
                        (1, "o") => path = r.read_string().unwrap_or_default(),
                        (3, "s") => member = r.read_string().unwrap_or_default(),
                        _ => {
                            let mut idx = 0;
                            let _ = r.skip_single_type(sig.as_bytes(), &mut idx, 0);
                        }
                    }
                }

                match (path.as_str(), member.as_str()) {
                    ("/org/freedesktop/DBus", "Hello") => {
                        let mut w = DbusWriter::new();
                        w.write_string(":1.50");
                        let _ = send_dbus_reply(&mut stream, serial, "s", &w.into_bytes());
                    }
                    ("/org/freedesktop/DBus", "GetConnectionUnixProcessID") => {
                        let mut w = DbusWriter::new();
                        w.write_u32(777);
                        let _ = send_dbus_reply(&mut stream, serial, "u", &w.into_bytes());
                    }
                    ("/org/a11y/atspi/accessible/root", "GetChildren") => {
                        let mut elem = DbusWriter::new();
                        elem.align(8);
                        elem.write_string(":1.50");
                        elem.write_object_path("/app");
                        let eb = elem.into_bytes();
                        let mut w = DbusWriter::new();
                        w.write_u32(eb.len() as u32);
                        w.align(8);
                        w.buf.extend_from_slice(&eb);
                        let _ = send_dbus_reply(&mut stream, serial, "a(so)", &w.into_bytes());
                    }
                    ("/app", "GetChildren") => {
                        let mut elem = DbusWriter::new();
                        elem.align(8);
                        elem.write_string(":1.50");
                        elem.write_object_path("/d/0");
                        let eb = elem.into_bytes();
                        let mut w = DbusWriter::new();
                        w.write_u32(eb.len() as u32);
                        w.align(8);
                        w.buf.extend_from_slice(&eb);
                        let _ = send_dbus_reply(&mut stream, serial, "a(so)", &w.into_bytes());
                    }
                    (p, "GetChildren") if p.starts_with("/d/") => {
                        let d: usize = p.trim_start_matches("/d/").parse().unwrap_or(0);
                        let mut elem = DbusWriter::new();
                        // Cycle edge back to /d/0 plus next depth node up to 25 (past MAX_DEPTH=16!)
                        elem.align(8);
                        elem.write_string(":1.50");
                        elem.write_object_path("/d/0");
                        if d < 25 {
                            elem.align(8);
                            elem.write_string(":1.50");
                            elem.write_object_path(&format!("/d/{}", d + 1));
                        }
                        let eb = elem.into_bytes();
                        let mut w = DbusWriter::new();
                        w.write_u32(eb.len() as u32);
                        w.align(8);
                        w.buf.extend_from_slice(&eb);
                        let _ = send_dbus_reply(&mut stream, serial, "a(so)", &w.into_bytes());
                    }
                    (p, "GetRole") => {
                        let role = if p == "/d/0" {
                            ROLE_FRAME
                        } else {
                            ROLE_PUSH_BUTTON
                        };
                        let mut w = DbusWriter::new();
                        w.write_u32(role);
                        let _ = send_dbus_reply(&mut stream, serial, "u", &w.into_bytes());
                    }
                    (_, "GetState") => {
                        let showing_enabled = (1u32 << STATE_SHOWING) | (1u32 << STATE_ENABLED);
                        let mut w = DbusWriter::new();
                        w.write_u32(8);
                        w.write_u32(showing_enabled);
                        w.write_u32(0);
                        let _ = send_dbus_reply(&mut stream, serial, "au", &w.into_bytes());
                    }
                    (p, "Get") => {
                        let mut w = DbusWriter::new();
                        w.write_signature("s");
                        w.write_string(&format!("Btn {p}"));
                        let _ = send_dbus_reply(&mut stream, serial, "v", &w.into_bytes());
                    }
                    _ => {
                        let _ = send_dbus_error(
                            &mut stream,
                            serial,
                            "org.freedesktop.DBus.Error.UnknownMethod",
                            "none",
                        );
                    }
                }
            }
        });

        let addr = format!("unix:path={}", sock_path.display());
        let conn = DbusConnection::connect(&addr).expect("connect cycle mock");
        let mut session = AtspiSession::new();
        session.conn = Some(conn);

        let listed = session.list_controls(777, "", "").expect("bounded DFS completes");
        // Depth 0 is frame, depths 1..=16 are buttons (16 buttons); depths 17..=25 MUST NOT be visited!
        assert_eq!(listed.controls.len(), 16);
        assert!(listed.controls.iter().any(|c| c.name == "Btn /d/16"));
        assert!(!listed.controls.iter().any(|c| c.name == "Btn /d/17"));

        drop(session);
        let _ = handle.join();
        let _ = fs::remove_file(&sock_path);
        let _ = fs::remove_dir(&dir);
    }
}
