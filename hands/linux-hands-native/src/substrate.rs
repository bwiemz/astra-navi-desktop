use std::collections::HashMap;
use std::env;
use std::fs::{File, OpenOptions};
use std::hint::black_box;
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
#[cfg(unix)]
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use crate::{
    atspi, find_in_path, handle_request, has_binary, hid, id_json, json_escape, InputSessionGuard,
    JsonParser, JsonVal, VERSION,
};

pub const FRAME_MAGIC: [u8; 4] = *b"ANHF";
pub const PROTOCOL_VERSION: u8 = 1;
pub const PROTOCOL_VERSION_V2: u8 = 2;
pub const HEADER_BYTES: usize = 12;
pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
pub const PCM_HEADER_BYTES: usize = 12;

pub const FRAME_HELLO: u8 = 0x01;
pub const FRAME_JSON_RPC_REQ: u8 = 0x02;
pub const FRAME_JSON_RPC_RES: u8 = 0x03;
pub const FRAME_BINARY_AUDIO_PCM: u8 = 0x04;
pub const FRAME_EVENT: u8 = 0x05;
pub const FRAME_PING: u8 = 0x06;
pub const FRAME_PONG: u8 = 0x07;
pub const FRAME_SHMEM_CONTROL: u8 = 0x08;
pub const FRAME_ACTION_RING_CMD: u8 = 0x09;
pub const FRAME_CAPTURE_DAMAGE_META: u8 = 0x0A;
pub const FRAME_TAKEOVER_SIGNAL: u8 = 0x0B;
pub const FRAME_ERROR: u8 = 0x7F;

pub const FLAG_NONE: u16 = 0x0000;
pub const FLAG_PRIVACY_REDACTED: u16 = 0x0002;

pub const PCM_FLAG_PCM16LE: u32 = 0x0000_0000;
pub const PCM_FLAG_LOOPBACK: u32 = 0x0000_0002;

const PROBE_TIMEOUT: Duration = Duration::from_millis(900);
const MAX_PROBE_STDOUT: usize = 256 * 1024;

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
            FrameError::BadMagic => "Invalid ANHF frame magic header.".to_string(),
            FrameError::UnsupportedVersion(v) => format!("Unsupported ANHF protocol version: {v}."),
            FrameError::InvalidType(t) => format!("Unsupported ANHF frame type: 0x{t:02x}."),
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
            | FRAME_JSON_RPC_REQ
            | FRAME_JSON_RPC_RES
            | FRAME_BINARY_AUDIO_PCM
            | FRAME_EVENT
            | FRAME_PING
            | FRAME_PONG
            | FRAME_SHMEM_CONTROL
            | FRAME_ACTION_RING_CMD
            | FRAME_CAPTURE_DAMAGE_META
            | FRAME_TAKEOVER_SIGNAL
            | FRAME_ERROR
    )
}

pub fn is_supported_protocol_version(v: u8) -> bool {
    v == PROTOCOL_VERSION || v == PROTOCOL_VERSION_V2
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
    if !is_supported_protocol_version(version) {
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

pub fn write_frame_versioned<W: Write>(
    writer: &mut W,
    version: u8,
    msg_type: u8,
    flags: u16,
    payload: &[u8],
) -> io::Result<()> {
    if !is_supported_protocol_version(version) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Unsupported ANHF protocol version",
        ));
    }
    if payload.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Payload exceeds MAX_FRAME_BYTES",
        ));
    }
    let mut header = [0u8; HEADER_BYTES];
    header[0..4].copy_from_slice(&FRAME_MAGIC);
    header[4] = version;
    header[5] = msg_type;
    header[6..8].copy_from_slice(&flags.to_be_bytes());
    header[8..12].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    writer.write_all(&header)?;
    if !payload.is_empty() {
        writer.write_all(payload)?;
    }
    writer.flush()
}

pub fn write_frame<W: Write>(
    writer: &mut W,
    msg_type: u8,
    flags: u16,
    payload: &[u8],
) -> io::Result<()> {
    write_frame_versioned(writer, PROTOCOL_VERSION, msg_type, flags, payload)
}

pub fn encode_binary_audio_pcm(
    sample_rate_hz: u32,
    channels: u16,
    bits_per_sample: u16,
    stream_flags: u32,
    pcm: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(PCM_HEADER_BYTES + pcm.len());
    out.extend_from_slice(&sample_rate_hz.to_be_bytes());
    out.extend_from_slice(&channels.to_be_bytes());
    out.extend_from_slice(&bits_per_sample.to_be_bytes());
    out.extend_from_slice(&stream_flags.to_be_bytes());
    out.extend_from_slice(pcm);
    out
}

/// Constant-time byte comparison that avoids early-exit timing leaks even on differing lengths.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let max_len = a.len().max(b.len());
    let mut diff: usize = a.len() ^ b.len();
    for i in 0..max_len {
        let ba = if i < a.len() { a[i] } else { 0 };
        let bb = if i < b.len() { b[i] } else { 0 };
        diff |= black_box((ba ^ bb) as usize);
    }
    black_box(diff) == 0
}

pub fn is_valid_session_token(token: &str) -> bool {
    token.len() >= 32
        && token.len() <= 128
        && token.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(unix)]
pub fn read_expected_token_from_fd(fd: i32) -> Result<String, String> {
    if fd != 3 {
        return Err(format!("Refused unsupported --auth-fd {fd} (only fd 3 is permitted)."));
    }
    // SAFETY: Parent supervisor passed a private read-end pipe on fd 3 exclusively for auth.
    // Owning it in `File` ensures fd 3 is immediately closed on drop before any child spawns.
    let file = unsafe { File::from_raw_fd(fd) };
    let mut buf = Vec::with_capacity(128);
    let mut limited = file.take(256);
    limited
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read auth token from fd 3: {e}"))?;
    drop(limited);
    let raw = String::from_utf8(buf).map_err(|_| "Auth token on fd 3 is not valid UTF-8.".to_string())?;
    let trimmed = raw.trim().to_string();
    if !is_valid_session_token(&trimmed) {
        return Err("Auth token on fd 3 is empty or malformed.".to_string());
    }
    Ok(trimmed)
}

#[cfg(not(unix))]
pub fn read_expected_token_from_fd(_fd: i32) -> Result<String, String> {
    Err("--auth-fd is only supported on Unix platforms.".to_string())
}

pub fn redact_private_window_title(app: &str, title: &str) -> (String, bool) {
    let app_lower = app.trim().to_ascii_lowercase();
    let title_lower = title.trim().to_ascii_lowercase();

    const SENSITIVE_APPS: &[&str] = &[
        "keepass",
        "1password",
        "bitwarden",
        "enpass",
        "dashlane",
        "lastpass",
        "passbolt",
        "polkit",
        "pinentry",
        "ssh-askpass",
        "gnome-keyring",
        "kwallet",
        "seahorse",
        "gpg",
    ];

    const SENSITIVE_TITLE_TOKENS: &[&str] = &[
        "incognito",
        "inprivate",
        "private browsing",
        "private window",
        "password",
        "passphrase",
        "two-factor",
        "2fa",
        "one-time",
        "authenticator",
        "sign in",
        "log in",
        "login",
        "credit card",
        "checkout",
        "secret",
        "api key",
        "private key",
        "seed phrase",
        "recovery code",
        "wallet",
    ];

    if SENSITIVE_APPS.iter().any(|pat| app_lower.contains(pat))
        || SENSITIVE_TITLE_TOKENS
            .iter()
            .any(|pat| title_lower.contains(pat))
    {
        return ("[REDACTED]".to_string(), true);
    }

    let mut sanitized = title.trim().to_string();
    let mut modified = false;

    // Strip URL query strings that could hold session tokens or secrets.
    if let Some(q_idx) = sanitized.find('?') {
        if sanitized[..q_idx].contains("://") || sanitized[q_idx..].contains('=') {
            sanitized.truncate(q_idx);
            sanitized.push_str("?[redacted]");
            modified = true;
        }
    }

    // Mask tokens containing '@' (email addresses / user@host identifiers).
    if sanitized.contains('@') {
        let mut parts: Vec<String> = Vec::new();
        for tok in sanitized.split_whitespace() {
            if tok.contains('@') && tok.len() >= 3 {
                parts.push("[email]".to_string());
                modified = true;
            } else {
                parts.push(tok.to_string());
            }
        }
        sanitized = parts.join(" ");
    }

    // Clamp to 120 UTF-8 characters.
    if sanitized.chars().count() > 120 {
        sanitized = sanitized.chars().take(120).collect();
        modified = true;
    }

    (sanitized, modified)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MicClient {
    pub pid: Option<i64>,
    pub app: String,
    pub stream_name: String,
}

pub fn parse_pactl_source_outputs(raw: &str, exclude_pids: &[i64]) -> Vec<MicClient> {
    let self_pid = std::process::id() as i64;
    let mut clients: Vec<MicClient> = Vec::new();
    let mut in_block = false;
    let mut corked = false;
    let mut is_monitor = false;
    let mut app_name = String::new();
    let mut app_id = String::new();
    let mut media_name = String::new();
    let mut binary_name = String::new();
    let mut node_name = String::new();
    let mut target_obj = String::new();
    let mut pid: Option<i64> = None;

    let flush = |in_block: bool,
                 corked: bool,
                 is_monitor: bool,
                 app_name: &str,
                 app_id: &str,
                 media_name: &str,
                 binary_name: &str,
                 node_name: &str,
                 target_obj: &str,
                 pid: Option<i64>,
                 clients: &mut Vec<MicClient>| {
        if !in_block || corked || is_monitor {
            return;
        }
        if let Some(p) = pid {
            if p == self_pid || exclude_pids.contains(&p) {
                return;
            }
        }
        let app = if !app_name.is_empty() {
            app_name.to_string()
        } else if !binary_name.is_empty() {
            binary_name.to_string()
        } else {
            "unknown".to_string()
        };
        let app_lower = app.to_ascii_lowercase();
        let app_id_lower = app_id.to_ascii_lowercase();
        let media_lower = media_name.to_ascii_lowercase();
        let node_lower = node_name.to_ascii_lowercase();
        let target_lower = target_obj.to_ascii_lowercase();
        let bin_lower = Path::new(binary_name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(binary_name)
            .to_ascii_lowercase();

        // Ignore Astra's own loopback/subtitle listeners, speaker `.monitor` captures, and level-meter UIs.
        if target_lower.ends_with(".monitor")
            || target_lower.contains("monitor_of")
            || node_lower.contains("peak-detect")
            || app_id_lower == "org.pulseaudio.pavucontrol"
            || app_id_lower == "org.kde.plasma.volume"
            || app_lower == "ai-chan"
            || app_lower.contains("astra navi")
            || app_lower.contains("astra-navi")
            || app_lower.contains("pulseaudio volume control")
            || app_lower == "plasma pa"
            || app_lower == "volume control"
            || bin_lower == "pavucontrol"
            || bin_lower == "pavucontrol-qt"
            || bin_lower == "parec"
            || bin_lower == "pacat"
            || bin_lower == "astra-navi"
            || bin_lower == "astra-navi-desktop"
            || media_lower.contains("peak detect")
            || media_lower.contains("peak-detect")
            || media_lower.contains("astra-navi")
            || media_lower.contains("live-subtitles")
            || media_lower.contains("what the pc is playing")
        {
            return;
        }

        clients.push(MicClient {
            pid,
            app,
            stream_name: media_name.to_string(),
        });
    };

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("Source Output #") {
            flush(
                in_block,
                corked,
                is_monitor,
                &app_name,
                &app_id,
                &media_name,
                &binary_name,
                &node_name,
                &target_obj,
                pid,
                &mut clients,
            );
            in_block = true;
            corked = false;
            is_monitor = false;
            app_name.clear();
            app_id.clear();
            media_name.clear();
            binary_name.clear();
            node_name.clear();
            target_obj.clear();
            pid = None;
            continue;
        }
        if !in_block {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("Corked:") {
            corked = rest.trim().eq_ignore_ascii_case("yes");
        } else if let Some(val) = extract_pactl_prop(trimmed, "stream.capture.sink") {
            if val.eq_ignore_ascii_case("true") {
                is_monitor = true;
            }
        } else if let Some(val) = extract_pactl_prop(trimmed, "application.name") {
            app_name = val;
        } else if let Some(val) = extract_pactl_prop(trimmed, "application.id") {
            app_id = val;
        } else if let Some(val) = extract_pactl_prop(trimmed, "media.name") {
            media_name = val;
        } else if let Some(val) = extract_pactl_prop(trimmed, "node.name") {
            node_name = val;
        } else if let Some(val) = extract_pactl_prop(trimmed, "target.object") {
            target_obj = val;
        } else if let Some(val) = extract_pactl_prop(trimmed, "node.target") {
            if target_obj.is_empty() {
                target_obj = val;
            }
        } else if let Some(val) = extract_pactl_prop(trimmed, "application.process.binary") {
            binary_name = val;
        } else if let Some(val) = extract_pactl_prop(trimmed, "application.process.id") {
            pid = val.parse::<i64>().ok();
        }
    }

    flush(
        in_block,
        corked,
        is_monitor,
        &app_name,
        &app_id,
        &media_name,
        &binary_name,
        &node_name,
        &target_obj,
        pid,
        &mut clients,
    );

    clients
}

fn extract_pactl_prop(trimmed: &str, key: &str) -> Option<String> {
    let rest = trimmed.strip_prefix(key)?;
    let rest = rest.trim_start();
    let rest = rest.strip_prefix('=')?.trim();
    Some(rest.trim_matches('"').to_string())
}

pub fn parse_mpris_busctl_list(raw: &str) -> Vec<String> {
    let mut services = Vec::new();
    for line in raw.lines() {
        let first = line.split_whitespace().next().unwrap_or("");
        if first.starts_with("org.mpris.MediaPlayer2.") && services.len() < 8 {
            services.push(first.to_string());
        }
    }
    services
}

fn run_argv_capture(
    cmd: &str,
    args: &[&str],
    timeout: Duration,
    max_stdout: usize,
) -> Result<String, String> {
    let resolved = find_in_path(cmd).ok_or_else(|| format!("{cmd} not found on PATH"))?;
    let mut command = Command::new(&resolved);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_remove("LD_PRELOAD")
        .env_remove("LD_LIBRARY_PATH")
        .env_remove("LD_AUDIT")
        .env_remove("GLIBC_TUNABLES")
        .env_remove("ASTRA_HANDS_AUTH_TOKEN");

    let mut child = command
        .spawn()
        .map_err(|e| format!("{cmd} spawn failed: {e}"))?;

    let mut stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| format!("{cmd} stdout unavailable"))?;
    let reader_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe.by_ref().take(max_stdout as u64).read_to_end(&mut buf);
        buf
    });

    let start = Instant::now();
    let exit_ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader_handle.join();
                    return Err(format!("{cmd} timed out"));
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader_handle.join();
                return Err(format!("{cmd} wait error: {e}"));
            }
        }
    };

    let bytes = reader_handle.join().unwrap_or_default();
    if !exit_ok {
        return Err(format!("{cmd} exited non-zero"));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveWindowProbe {
    pub id: String,
    pub app: String,
    pub title: String,
    pub pid: Option<i64>,
}

/// Parses `hyprctl activewindow -j` JSON into a safe active-window probe.
pub fn parse_hyprctl_activewindow_json(raw: &str) -> Option<ActiveWindowProbe> {
    let parsed = JsonParser::new(raw.trim()).parse_root().ok()?;
    let obj = parsed.as_obj()?;
    let addr = obj
        .get("address")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let app = obj
        .get("class")
        .or_else(|| obj.get("initialClass"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let title = obj
        .get("title")
        .or_else(|| obj.get("initialTitle"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let pid = obj
        .get("pid")
        .and_then(|v| v.as_i64())
        .filter(|&p| p > 0);
    if addr.is_empty() && app.is_empty() && title.is_empty() {
        return None;
    }
    Some(ActiveWindowProbe {
        id: addr,
        app,
        title,
        pid,
    })
}

/// Parses `hyprctl cursorpos` (`"123, 456"`) or `hyprctl cursorpos -j` (`{"x":123,"y":456}`).
pub fn parse_hyprctl_cursorpos(raw: &str) -> Option<(i64, i64)> {
    let trimmed = raw.trim();
    if trimmed.starts_with('{') {
        let parsed = JsonParser::new(trimmed).parse_root().ok()?;
        let obj = parsed.as_obj()?;
        let x = obj.get("x").and_then(|v| v.as_i64())?;
        let y = obj.get("y").and_then(|v| v.as_i64())?;
        return Some((x, y));
    }
    let mut parts = trimmed.split(',');
    let x = parts.next()?.trim().parse::<i64>().ok()?;
    let y = parts.next()?.trim().parse::<i64>().ok()?;
    Some((x, y))
}

fn find_sway_focused_node(val: &JsonVal, depth: usize) -> Option<ActiveWindowProbe> {
    if depth > 32 {
        return None;
    }
    let obj = val.as_obj()?;
    if matches!(obj.get("focused"), Some(JsonVal::Bool(true))) {
        let node_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if node_type == "con" || node_type == "floating_con" {
            let id = obj
                .get("id")
                .and_then(|v| v.as_i64())
                .map(|n| n.to_string())
                .unwrap_or_default();
            let title = obj
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let mut app = obj
                .get("app_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if app.is_empty() {
                if let Some(wp) = obj.get("window_properties").and_then(|v| v.as_obj()) {
                    app = wp
                        .get("class")
                        .or_else(|| wp.get("instance"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                }
            }
            let pid = obj.get("pid").and_then(|v| v.as_i64()).filter(|&p| p > 0);
            if !id.is_empty() || !app.is_empty() || !title.is_empty() {
                return Some(ActiveWindowProbe {
                    id,
                    app,
                    title,
                    pid,
                });
            }
        }
    }
    for key in ["nodes", "floating_nodes"] {
        if let Some(arr) = obj.get(key).and_then(|v| v.as_arr()) {
            for child in arr {
                if let Some(hit) = find_sway_focused_node(child, depth + 1) {
                    return Some(hit);
                }
            }
        }
    }
    None
}

/// Parses `swaymsg -t get_tree` JSON and returns the currently focused window node.
pub fn parse_sway_focused_window_json(raw: &str) -> Option<ActiveWindowProbe> {
    let parsed = JsonParser::new(raw.trim()).parse_root().ok()?;
    find_sway_focused_node(&parsed, 0)
}

fn probe_cursor_and_window_json() -> (String, bool) {
    let has_display = env::var_os("DISPLAY").is_some_and(|v| !v.is_empty());
    let has_wayland = env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
    let has_hyprland = env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some_and(|v| !v.is_empty());
    let has_sway = env::var_os("SWAYSOCK").is_some_and(|v| !v.is_empty());

    let mut cursor_x: i64 = 0;
    let mut cursor_y: i64 = 0;
    let mut cursor_ok = false;
    let mut win_id = String::new();
    let mut win_app = String::new();
    let mut win_title = String::new();
    let mut win_pid: Option<i64> = None;
    let mut source = "unavailable";

    if has_hyprland && has_binary("hyprctl") {
        source = "hyprland";
        if let Ok(out) = run_argv_capture("hyprctl", &["cursorpos"], PROBE_TIMEOUT, 256) {
            if let Some((cx, cy)) = parse_hyprctl_cursorpos(&out) {
                cursor_x = cx;
                cursor_y = cy;
                cursor_ok = true;
            }
        }
        if let Ok(out) = run_argv_capture("hyprctl", &["activewindow", "-j"], PROBE_TIMEOUT, 8192) {
            if let Some(win) = parse_hyprctl_activewindow_json(&out) {
                win_id = win.id;
                win_app = win.app;
                win_title = win.title;
                win_pid = win.pid;
            }
        }
    } else if has_sway && has_binary("swaymsg") {
        source = "sway";
        if let Ok(out) =
            run_argv_capture("swaymsg", &["-t", "get_tree"], PROBE_TIMEOUT, MAX_PROBE_STDOUT)
        {
            if let Some(win) = parse_sway_focused_window_json(&out) {
                win_id = win.id;
                win_app = win.app;
                win_title = win.title;
                win_pid = win.pid;
            }
        }
    } else if has_wayland && has_binary("kdotool") {
        source = "kwin";
        if let Ok(active_id) = run_argv_capture("kdotool", &["getactivewindow"], PROBE_TIMEOUT, 256)
        {
            let trimmed_id = active_id.trim().to_string();
            if !trimmed_id.is_empty()
                && trimmed_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'{' || b == b'}')
            {
                win_id = trimmed_id.clone();
                if let Ok(cls) = run_argv_capture(
                    "kdotool",
                    &["getwindowclassname", &trimmed_id],
                    PROBE_TIMEOUT,
                    1024,
                ) {
                    win_app = cls.trim().to_string();
                }
                if let Ok(pid_str) = run_argv_capture(
                    "kdotool",
                    &["getwindowpid", &trimmed_id],
                    PROBE_TIMEOUT,
                    128,
                ) {
                    win_pid = pid_str.trim().parse::<i64>().ok();
                }
                if let Ok(name) = run_argv_capture(
                    "kdotool",
                    &["getwindowname", &trimmed_id],
                    PROBE_TIMEOUT,
                    2048,
                ) {
                    win_title = name.trim().to_string();
                }
            }
        }
    } else if has_display && has_binary("xdotool") {
        source = "x11";
        if let Ok(out) = run_argv_capture(
            "xdotool",
            &["getmouselocation", "--shell"],
            PROBE_TIMEOUT,
            4096,
        ) {
            for line in out.lines() {
                if let Some(v) = line.strip_prefix("X=") {
                    if let Ok(n) = v.trim().parse::<i64>() {
                        cursor_x = n;
                        cursor_ok = true;
                    }
                } else if let Some(v) = line.strip_prefix("Y=") {
                    if let Ok(n) = v.trim().parse::<i64>() {
                        cursor_y = n;
                    }
                }
            }
        }
        if let Ok(active_id) = run_argv_capture("xdotool", &["getactivewindow"], PROBE_TIMEOUT, 256)
        {
            let trimmed_id = active_id.trim().to_string();
            if !trimmed_id.is_empty() && trimmed_id.bytes().all(|b| b.is_ascii_digit()) {
                win_id = trimmed_id.clone();
                if let Ok(cls) = run_argv_capture(
                    "xdotool",
                    &["getwindowclassname", &trimmed_id],
                    PROBE_TIMEOUT,
                    1024,
                ) {
                    win_app = cls.trim().to_string();
                }
                if let Ok(pid_str) = run_argv_capture(
                    "xdotool",
                    &["getwindowpid", &trimmed_id],
                    PROBE_TIMEOUT,
                    128,
                ) {
                    win_pid = pid_str.trim().parse::<i64>().ok();
                }
                if let Ok(name) = run_argv_capture(
                    "xdotool",
                    &["getwindowname", &trimmed_id],
                    PROBE_TIMEOUT,
                    2048,
                ) {
                    win_title = name.trim().to_string();
                }
            }
        }
    }

    let (safe_title, redacted) = if !win_app.is_empty() || !win_title.is_empty() {
        redact_private_window_title(&win_app, &win_title)
    } else {
        (String::new(), false)
    };

    let window_json = if !win_id.is_empty() || !win_app.is_empty() || !safe_title.is_empty() {
        let pid_part = match win_pid {
            Some(p) => format!(",\"pid\":{p}"),
            None => String::new(),
        };
        format!(
            "{{\"id\":{},\"app\":{},\"title\":{}{pid_part}}}",
            json_escape(&win_id),
            json_escape(&win_app),
            json_escape(&safe_title)
        )
    } else {
        "null".to_string()
    };

    let body = format!(
        "{{\"cursor\":{{\"x\":{cursor_x},\"y\":{cursor_y},\"available\":{cursor_ok}}},\"window\":{window_json},\"focusedElement\":null,\"titleRedacted\":{redacted},\"source\":{}}}",
        json_escape(source)
    );
    (body, redacted)
}

fn probe_media_state_json(exclude_pids: &[i64]) -> String {
    let mut mic_clients: Vec<MicClient> = Vec::new();
    let mut sources: Vec<&str> = Vec::new();

    if has_binary("pactl") {
        if let Ok(out) = run_argv_capture(
            "pactl",
            &["list", "source-outputs"],
            PROBE_TIMEOUT,
            MAX_PROBE_STDOUT,
        ) {
            mic_clients = parse_pactl_source_outputs(&out, exclude_pids);
            sources.push("pulseaudio");
        }
    }

    let mut players_json: Vec<String> = Vec::new();
    let mut media_playing = false;
    if has_binary("busctl") {
        if let Ok(out) = run_argv_capture(
            "busctl",
            &["--user", "list", "--no-legend"],
            PROBE_TIMEOUT,
            MAX_PROBE_STDOUT,
        ) {
            sources.push("mpris");
            for svc in parse_mpris_busctl_list(&out).into_iter().take(5) {
                let status = run_argv_capture(
                    "busctl",
                    &[
                        "--user",
                        "get-property",
                        &svc,
                        "/org/mpris/MediaPlayer2",
                        "org.mpris.MediaPlayer2.Player",
                        "PlaybackStatus",
                    ],
                    Duration::from_millis(400),
                    1024,
                )
                .ok()
                .map(|raw| {
                    let trimmed = raw.trim();
                    trimmed
                        .strip_prefix("s ")
                        .unwrap_or(trimmed)
                        .trim_matches('"')
                        .to_string()
                })
                .unwrap_or_else(|| "Unknown".to_string());

                if status.eq_ignore_ascii_case("Playing") {
                    media_playing = true;
                }
                let player_name = svc
                    .strip_prefix("org.mpris.MediaPlayer2.")
                    .unwrap_or(&svc);
                players_json.push(format!(
                    "{{\"player\":{},\"status\":{}}}",
                    json_escape(player_name),
                    json_escape(&status)
                ));
            }
        }
    }

    let clients_json: Vec<String> = mic_clients
        .iter()
        .map(|c| {
            let pid_part = match c.pid {
                Some(p) => format!("\"pid\":{p},"),
                None => String::new(),
            };
            format!(
                "{{{pid_part}\"app\":{},\"streamName\":{}}}",
                json_escape(&c.app),
                json_escape(&c.stream_name)
            )
        })
        .collect();

    let mic_active = !mic_clients.is_empty();
    let source = if sources.is_empty() {
        "unavailable".to_string()
    } else {
        sources.join("+")
    };

    format!(
        "{{\"mediaPlaying\":{media_playing},\"players\":[{}],\"micActive\":{mic_active},\"micActiveClients\":[{}],\"source\":{}}}",
        players_json.join(","),
        clients_json.join(","),
        json_escape(&source)
    )
}

fn capabilities_json() -> String {
    let hid_caps = hid::probe_hid_capabilities();
    let has_busctl = has_binary("busctl");
    let has_atspi = atspi::is_atspi_available();
    let has_pactl = has_binary("pactl");
    let has_pw_dump = has_binary("pw-dump");
    let can_input = hid_caps.can_input;
    let pipewire_or_pulse = has_pactl || has_pw_dump;
    let evdev_probe = probe_evdev_read_access();

    format!(
        "{{\"platform\":\"linux\",\"backend\":\"linux-hands-native\",\"version\":{},\"protocolVersion\":{PROTOCOL_VERSION},\"shmemProtocolVersion\":{PROTOCOL_VERSION_V2},\"supportedProtocolVersions\":[1,2],\"framing\":\"ANHF/1\",\"shmemFraming\":\"ANHF/2\",\"shmemControlPlaneBytes\":{SHMEM_CONTROL_PLANE_BYTES},\"actionRingSlots\":{ACTION_RING_SLOTS},\"binaryAudioPcm\":true,\"cursorAndWindow\":true,\"mediaState\":true,\"controlsImplemented\":true,\"controls\":{has_atspi},\"input\":{can_input},\"atspiDbus\":{has_atspi},\"uinputSupported\":{},\"uinputWritable\":{},\"eisSupported\":{},\"eisAvailable\":{},\"hidBackend\":{},\"pipewire\":{pipewire_or_pulse},\"mpris\":{has_busctl},\"zeroCopyCapture\":{{\"combinedPortal\":true,\"pipewireDmaBuf\":true,\"spaDataDmaBuf\":{SPA_DATA_DMA_BUF},\"spaMetaVideoDamage\":{SPA_META_VIDEO_DAMAGE},\"memfdFallback\":true}},\"physicalTakeover\":{{\"waylandDefaultTier\":\"cursor_divergence_global_shortcuts\",\"evdevFastPathSupported\":true,\"evdevReadable\":{},\"evdevDeviceCount\":{}}}}}",
        json_escape(VERSION),
        hid_caps.uinput_supported,
        hid_caps.uinput_writable,
        hid_caps.eis_supported,
        hid_caps.eis_available,
        json_escape(hid_caps.preferred_backend),
        evdev_probe.readable,
        evdev_probe.device_count
    )
}

fn write_error_frame<W: Write>(writer: &mut W, code: &str, message: &str) -> io::Result<()> {
    let body = format!(
        "{{\"code\":{},\"message\":{}}}",
        json_escape(code),
        json_escape(message)
    );
    write_frame(writer, FRAME_ERROR, FLAG_NONE, body.as_bytes())
}

fn write_rpc_ok<W: Write>(
    writer: &mut W,
    id_str: &str,
    result_raw_json: &str,
    flags: u16,
) -> io::Result<()> {
    let body = format!("{{\"id\":{id_str},\"ok\":true,\"result\":{result_raw_json}}}");
    write_frame(writer, FRAME_JSON_RPC_RES, flags, body.as_bytes())
}

fn write_rpc_err<W: Write>(writer: &mut W, id_str: &str, message: &str) -> io::Result<()> {
    let body = format!(
        "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
        json_escape(message)
    );
    write_frame(writer, FRAME_JSON_RPC_RES, FLAG_NONE, body.as_bytes())
}

fn extract_exclude_pids(params: Option<&HashMap<String, JsonVal>>) -> Vec<i64> {
    let mut out = Vec::new();
    let Some(map) = params else {
        return out;
    };
    if let Some(arr) = map.get("excludePids").and_then(|v| v.as_arr()) {
        for item in arr {
            if let Some(pid) = item.as_i64() {
                out.push(pid);
            }
        }
    }
    out
}

/// Runs the persistent binary-framed `serve` session over any `Read`/`Write` transport.
/// Returns process exit code (`0` on clean EOF/shutdown, `1` on auth/protocol violation).
pub fn serve_session<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    expected_token: Option<&str>,
    guard: &mut InputSessionGuard,
) -> i32 {
    let mut authenticated = false;

    loop {
        let frame = match read_frame(reader, MAX_FRAME_BYTES) {
            Ok(Some(f)) => f,
            Ok(None) => {
                guard.release_all();
                return 0;
            }
            Err(err) => {
                let _ = write_error_frame(writer, err.code(), &err.message());
                guard.release_all();
                return 1;
            }
        };

        if !authenticated {
            if frame.msg_type != FRAME_HELLO {
                let _ = write_error_frame(
                    writer,
                    "UNAUTHENTICATED",
                    "Authenticate with HELLO frame first.",
                );
                guard.release_all();
                return 1;
            }

            let Ok(text) = std::str::from_utf8(&frame.payload) else {
                let _ = write_error_frame(writer, "AUTH_FAILED", "HELLO payload must be UTF-8 JSON.");
                guard.release_all();
                return 1;
            };
            let Ok(parsed) = JsonParser::new(text).parse_root() else {
                let _ = write_error_frame(writer, "AUTH_FAILED", "HELLO payload is invalid JSON.");
                guard.release_all();
                return 1;
            };
            let Some(obj) = parsed.as_obj() else {
                let _ = write_error_frame(writer, "AUTH_FAILED", "HELLO payload must be a JSON object.");
                guard.release_all();
                return 1;
            };

            let provided = obj.get("token").and_then(|v| v.as_str()).unwrap_or("");
            let nonce = obj.get("nonce").and_then(|v| v.as_str()).unwrap_or("");

            let auth_ok = match expected_token {
                Some(expected) => {
                    is_valid_session_token(provided)
                        && constant_time_eq(provided.as_bytes(), expected.as_bytes())
                }
                None => is_valid_session_token(provided),
            };

            if !auth_ok {
                let _ = write_error_frame(
                    writer,
                    "AUTH_FAILED",
                    "Session authentication token rejected.",
                );
                guard.release_all();
                return 1;
            }

            authenticated = true;
            let nonce_part = if nonce.is_empty() {
                String::new()
            } else {
                format!(",\"nonceEcho\":{}", json_escape(nonce))
            };
            let reply = format!(
                "{{\"ok\":true,\"authenticated\":true,\"backend\":\"linux-hands-native\",\"platform\":\"linux\",\"version\":{},\"protocolVersion\":{PROTOCOL_VERSION},\"shmemProtocolVersion\":{PROTOCOL_VERSION_V2}{nonce_part},\"capabilities\":[\"hello\",\"ping\",\"capabilities\",\"cursor_and_window\",\"media_state\",\"audio_pcm_probe\",\"controls\",\"press\",\"fill\",\"pointer\",\"key\",\"scroll\",\"rest\",\"shutdown\",\"shm_status\",\"shm_attach\",\"shm_control\",\"portal_capture_session\",\"wayland_takeover_probe\"]}}",
                json_escape(VERSION)
            );
            if write_frame(writer, FRAME_HELLO, FLAG_NONE, reply.as_bytes()).is_err() {
                guard.release_all();
                return 0;
            }
            continue;
        }

        match frame.msg_type {
            FRAME_PING => {
                if write_frame(writer, FRAME_PONG, FLAG_NONE, &frame.payload).is_err() {
                    guard.release_all();
                    return 0;
                }
            }
            FRAME_HELLO => {
                let _ = write_error_frame(writer, "ALREADY_AUTHENTICATED", "Session already authenticated.");
            }
            FRAME_SHMEM_CONTROL => {
                match guard.shm.apply_control_plane_bytes(&frame.payload) {
                    Ok(snap_bytes) => {
                        if guard.shm.is_halted() {
                            guard.release_all();
                        }
                        if write_frame_versioned(
                            writer,
                            PROTOCOL_VERSION_V2,
                            FRAME_SHMEM_CONTROL,
                            FLAG_NONE,
                            &snap_bytes,
                        )
                        .is_err()
                        {
                            guard.release_all();
                            return 0;
                        }
                    }
                    Err(err) => {
                        let _ = write_error_frame(writer, "SHMEM_INVALID", &err);
                    }
                }
            }
            FRAME_ACTION_RING_CMD => {
                match guard.dispatch_binary_action_slot(&frame.payload) {
                    Ok(receipt_bytes) => {
                        if write_frame_versioned(
                            writer,
                            PROTOCOL_VERSION_V2,
                            FRAME_ACTION_RING_CMD,
                            FLAG_NONE,
                            &receipt_bytes,
                        )
                        .is_err()
                        {
                            guard.release_all();
                            return 0;
                        }
                    }
                    Err(err) => {
                        let _ = write_error_frame(writer, "ACTION_RING_ERROR", &err);
                    }
                }
            }
            FRAME_CAPTURE_DAMAGE_META => {
                if let Ok(meta) = parse_pipewire_damage_meta_bytes(&frame.payload) {
                    if !meta.fast_skip && meta.roi_hash != 0 {
                        guard
                            .shm
                            .control()
                            .last_roi_hash
                            .store(meta.roi_hash, Ordering::SeqCst);
                    }
                    let ack = format!(
                        "{{\"frameSeq\":{},\"spaDataType\":{},\"fastSkip\":{},\"damageRectCount\":{},\"roiHash\":\"{}\"}}",
                        meta.frame_seq,
                        meta.spa_data_type,
                        meta.fast_skip,
                        meta.damage_rects.len(),
                        meta.roi_hash
                    );
                    if write_frame_versioned(
                        writer,
                        PROTOCOL_VERSION_V2,
                        FRAME_CAPTURE_DAMAGE_META,
                        FLAG_NONE,
                        ack.as_bytes(),
                    )
                    .is_err()
                    {
                        guard.release_all();
                        return 0;
                    }
                } else {
                    let _ = write_error_frame(
                        writer,
                        "INVALID_DAMAGE_META",
                        "Malformed CAPTURE_DAMAGE_META binary payload.",
                    );
                }
            }
            FRAME_TAKEOVER_SIGNAL => {
                let tier = if frame.payload.len() >= 4 {
                    u32::from_le_bytes([
                        frame.payload[0],
                        frame.payload[1],
                        frame.payload[2],
                        frame.payload[3],
                    ])
                } else {
                    TAKEOVER_TIER_WAYLAND_CURSOR_DIVERGENCE
                };
                let snap_bytes = guard.trigger_physical_takeover(tier);
                if write_frame_versioned(
                    writer,
                    PROTOCOL_VERSION_V2,
                    FRAME_TAKEOVER_SIGNAL,
                    FLAG_NONE,
                    &snap_bytes,
                )
                .is_err()
                {
                    guard.release_all();
                    return 0;
                }
            }
            FRAME_JSON_RPC_REQ => {
                let Ok(text) = std::str::from_utf8(&frame.payload) else {
                    let _ = write_rpc_err(writer, "null", "JSON_RPC_REQ payload must be UTF-8.");
                    continue;
                };
                let parsed = match JsonParser::new(text).parse_root() {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = write_rpc_err(writer, "null", &e);
                        continue;
                    }
                };
                let Some(obj) = parsed.as_obj() else {
                    let _ = write_rpc_err(writer, "null", "RPC request must be a JSON object.");
                    continue;
                };
                let id_str = id_json(obj.get("id"));
                let method = obj
                    .get("method")
                    .or_else(|| obj.get("op"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let params = obj.get("params").and_then(|v| v.as_obj());

                match method {
                    "hello" | "ping" => {
                        let res = format!(
                            "{{\"alive\":true,\"backend\":\"linux-hands-native\",\"platform\":\"linux\",\"version\":{}}}",
                            json_escape(VERSION)
                        );
                        if write_rpc_ok(writer, &id_str, &res, FLAG_NONE).is_err() {
                            guard.release_all();
                            return 0;
                        }
                    }
                    "capabilities" => {
                        let res = capabilities_json();
                        if write_rpc_ok(writer, &id_str, &res, FLAG_NONE).is_err() {
                            guard.release_all();
                            return 0;
                        }
                    }
                    "cursor_and_window" => {
                        let (res, redacted) = probe_cursor_and_window_json();
                        let flags = if redacted {
                            FLAG_PRIVACY_REDACTED
                        } else {
                            FLAG_NONE
                        };
                        if write_rpc_ok(writer, &id_str, &res, flags).is_err() {
                            guard.release_all();
                            return 0;
                        }
                    }
                    "media_state" => {
                        let exclude = extract_exclude_pids(params);
                        let res = probe_media_state_json(&exclude);
                        if write_rpc_ok(writer, &id_str, &res, FLAG_NONE).is_err() {
                            guard.release_all();
                            return 0;
                        }
                    }
                    "audio_pcm_probe" => {
                        let test_frames = params
                            .and_then(|p| p.get("testToneFrames"))
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        if test_frames > 0 {
                            let count = test_frames.clamp(1, 48_000) as usize;
                            let mut pcm = Vec::with_capacity(count * 2);
                            for i in 0..count {
                                let sample: i16 = (((i * 257) % 16_384) as i16) - 8_192;
                                pcm.extend_from_slice(&sample.to_le_bytes());
                            }
                            let bin = encode_binary_audio_pcm(
                                16_000,
                                1,
                                16,
                                PCM_FLAG_PCM16LE | PCM_FLAG_LOOPBACK,
                                &pcm,
                            );
                            if write_frame(writer, FRAME_BINARY_AUDIO_PCM, FLAG_NONE, &bin).is_err()
                            {
                                guard.release_all();
                                return 0;
                            }
                            let res = format!(
                                "{{\"streamed\":true,\"sampleRateHz\":16000,\"channels\":1,\"bitsPerSample\":16,\"bytes\":{}}}",
                                pcm.len()
                            );
                            if write_rpc_ok(writer, &id_str, &res, FLAG_NONE).is_err() {
                                guard.release_all();
                                return 0;
                            }
                        } else {
                            let res = "{\"streamed\":false,\"reason\":\"Live capture not requested.\"}";
                            if write_rpc_ok(writer, &id_str, res, FLAG_NONE).is_err() {
                                guard.release_all();
                                return 0;
                            }
                        }
                    }
                    "shutdown" => {
                        guard.release_all();
                        let _ = write_rpc_ok(writer, &id_str, "{\"shuttingDown\":true}", FLAG_NONE);
                        return 0;
                    }
                    "rest" => {
                        guard.release_all();
                        if write_rpc_ok(writer, &id_str, "{\"rested\":true}", FLAG_NONE).is_err() {
                            return 0;
                        }
                    }
                    "controls" => {
                        let pid = params
                            .and_then(|p| p.get("pid"))
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        let title = params
                            .and_then(|p| p.get("title"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let words = params
                            .and_then(|p| p.get("words").or_else(|| p.get("name")))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        match guard.atspi.list_controls(pid, title, words) {
                            Ok(res) => {
                                let flags = if res.redacted_any {
                                    FLAG_PRIVACY_REDACTED
                                } else {
                                    FLAG_NONE
                                };
                                let body = format!(
                                    "{{{}}}",
                                    res.to_json_fields()
                                );
                                if write_rpc_ok(writer, &id_str, &body, flags).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                            Err(err) => {
                                if write_rpc_err(writer, &id_str, &err).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                        }
                    }
                    "press" => {
                        let pid = params
                            .and_then(|p| p.get("pid"))
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        let title = params
                            .and_then(|p| p.get("title"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let name = params
                            .and_then(|p| p.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let which = params
                            .and_then(|p| p.get("which"))
                            .and_then(|v| v.as_i64())
                            .and_then(|n| if n > 0 { Some(n as usize) } else { None });
                        let rehearse = matches!(
                            params.and_then(|p| p.get("rehearse")),
                            Some(JsonVal::Bool(true))
                        );
                        match guard.atspi.press_control(
                            pid,
                            title,
                            name,
                            which,
                            rehearse,
                            has_binary("xdotool"),
                        ) {
                            Ok(res) => {
                                let on_part = match res.on {
                                    Some(b) => format!(",\"on\":{b}"),
                                    None => String::new(),
                                };
                                let body = format!(
                                    "{{\"kind\":{},\"name\":{}{on_part}}}",
                                    json_escape(&res.kind),
                                    json_escape(&res.name)
                                );
                                if write_rpc_ok(writer, &id_str, &body, FLAG_NONE).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                            Err(err) => {
                                if write_rpc_err(writer, &id_str, &err).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                        }
                    }
                    "fill" => {
                        let pid = params
                            .and_then(|p| p.get("pid"))
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        let title = params
                            .and_then(|p| p.get("title"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let name = params
                            .and_then(|p| p.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let which = params
                            .and_then(|p| p.get("which"))
                            .and_then(|v| v.as_i64())
                            .and_then(|n| if n > 0 { Some(n as usize) } else { None });
                        let text = params
                            .and_then(|p| p.get("text"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let rehearse = matches!(
                            params.and_then(|p| p.get("rehearse")),
                            Some(JsonVal::Bool(true))
                        );
                        match guard
                            .atspi
                            .fill_control(pid, title, name, which, text, rehearse)
                        {
                            Ok(res) => {
                                let body = format!(
                                    "{{\"field\":{},\"now\":{}}}",
                                    json_escape(&res.field),
                                    json_escape(&res.now)
                                );
                                if write_rpc_ok(writer, &id_str, &body, FLAG_NONE).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                            Err(err) => {
                                if write_rpc_err(writer, &id_str, &err).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                        }
                    }
                    "shm_status" => {
                        let res = guard.shm_status_json();
                        if write_rpc_ok(writer, &id_str, &res, FLAG_NONE).is_err() {
                            guard.release_all();
                            return 0;
                        }
                    }
                    "shm_attach" => {
                        let path = params
                            .and_then(|p| p.get("path"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        match guard.shm.attach_file_nofollow(path) {
                            Ok(()) => {
                                let res = guard.shm_status_json();
                                if write_rpc_ok(writer, &id_str, &res, FLAG_NONE).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                            Err(err) => {
                                if write_rpc_err(writer, &id_str, &err).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                        }
                    }
                    "shm_control" => {
                        let action = params
                            .and_then(|p| p.get("action"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let res = guard.handle_shm_control_rpc(action, params);
                        match res {
                            Ok(json_body) => {
                                if write_rpc_ok(writer, &id_str, &json_body, FLAG_NONE).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                            Err(err) => {
                                if write_rpc_err(writer, &id_str, &err).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                        }
                    }
                    "portal_capture_session" => {
                        let restore_token = params
                            .and_then(|p| p.get("restoreToken"))
                            .and_then(|v| v.as_str());
                        let next_token = params
                            .and_then(|p| p.get("nextRestoreToken"))
                            .and_then(|v| v.as_str());
                        let fps = params
                            .and_then(|p| p.get("fps"))
                            .and_then(|v| v.as_i64())
                            .unwrap_or(60)
                            .clamp(1, 240) as u32;
                        let body = guard.handle_portal_capture_rpc(restore_token, next_token, fps);
                        match body {
                            Ok(json_body) => {
                                if write_rpc_ok(writer, &id_str, &json_body, FLAG_NONE).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                            Err(err) => {
                                if write_rpc_err(writer, &id_str, &err).is_err() {
                                    guard.release_all();
                                    return 0;
                                }
                            }
                        }
                    }
                    "wayland_takeover_probe" => {
                        let evdev_opt_in = matches!(
                            params.and_then(|p| p.get("evdevOptIn")),
                            Some(JsonVal::Bool(true))
                        );
                        let res = guard.wayland_takeover_status_json(evdev_opt_in);
                        if write_rpc_ok(writer, &id_str, &res, FLAG_NONE).is_err() {
                            guard.release_all();
                            return 0;
                        }
                    }
                    "pointer" | "scroll" | "key" | "watch" | "unwatch" => {
                        let mut legacy_obj = params.cloned().unwrap_or_default();
                        legacy_obj.insert("op".to_string(), JsonVal::Str(method.to_string()));
                        if let Some(id_val) = obj.get("id") {
                            legacy_obj.insert("id".to_string(), id_val.clone());
                        }
                        let legacy_json = handle_request(&legacy_obj, guard);
                        if write_rpc_ok(writer, &id_str, &legacy_json, FLAG_NONE).is_err() {
                            guard.release_all();
                            return 0;
                        }
                    }
                    other => {
                        let _ = write_rpc_err(
                            writer,
                            &id_str,
                            &format!("Unknown RPC method \"{other}\"."),
                        );
                    }
                }
            }
            _ => {
                let _ = write_error_frame(
                    writer,
                    "UNEXPECTED_FRAME",
                    "Unexpected frame type received from client.",
                );
            }
        }
    }
}

pub fn run_serve_cli(args: &[String]) -> i32 {
    let mut auth_fd: Option<i32> = None;
    let mut i = 0usize;
    while i < args.len() {
        if args[i] == "--auth-fd" {
            let Some(val) = args.get(i + 1) else {
                eprintln!("Missing value for --auth-fd");
                return 2;
            };
            match val.parse::<i32>() {
                Ok(fd) => auth_fd = Some(fd),
                Err(_) => {
                    eprintln!("Invalid --auth-fd value");
                    return 2;
                }
            }
            i += 2;
            continue;
        }
        i += 1;
    }

    let expected_token: Option<String> = if let Some(fd) = auth_fd {
        match read_expected_token_from_fd(fd) {
            Ok(tok) => Some(tok),
            Err(err) => {
                eprintln!("{err}");
                return 1;
            }
        }
    } else if let Ok(env_tok) = env::var("ASTRA_HANDS_AUTH_TOKEN") {
        // Clear from process environment immediately before serving or spawning probes.
        env::remove_var("ASTRA_HANDS_AUTH_TOKEN");
        let trimmed = env_tok.trim().to_string();
        if !is_valid_session_token(&trimmed) {
            eprintln!("ASTRA_HANDS_AUTH_TOKEN is malformed.");
            return 1;
        }
        Some(trimmed)
    } else {
        None
    };

    let mut guard = InputSessionGuard::new(has_binary("xdotool"));
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    serve_session(&mut reader, &mut writer, expected_token.as_deref(), &mut guard)
}

// ---------- ANHF v2: Lock-Free 64-Byte ShmemControlPlane, 64-Slot ActionCommandRing, ----------
// ---------- PipeWire DMA-BUF Portal Session & Dual-Tier Wayland Physical Takeover   ----------

pub const SHMEM_CONTROL_PLANE_BYTES: usize = 64;
pub const SHMEM_CONTROL_PLANE_VERSION: u32 = 2;
pub const ACTION_RING_SLOTS: usize = 64;
pub const ACTION_SLOT_BYTES: usize = 64;
pub const SHMEM_REGION_BYTES: usize = SHMEM_CONTROL_PLANE_BYTES + ACTION_RING_SLOTS * ACTION_SLOT_BYTES;
pub const ACTION_COORD_FP_SCALE: i32 = 1_000_000;
pub const MAX_CAPTURE_FPS: u32 = 240;

pub const SAFETY_NONE: u32 = 0;
pub const SAFETY_TAKEOVER_ABORT: u32 = 1 << 0;
pub const SAFETY_ANTICHEAT_HID_LOCKED: u32 = 1 << 1;
pub const SAFETY_MODAL_GUARD_PAUSE: u32 = 1 << 2;
pub const SAFETY_VOICE_PAUSE: u32 = 1 << 3;
pub const SAFETY_ALL_FLAGS: u32 =
    SAFETY_TAKEOVER_ABORT | SAFETY_ANTICHEAT_HID_LOCKED | SAFETY_MODAL_GUARD_PAUSE | SAFETY_VOICE_PAUSE;

pub const LEASE_NONE: u32 = 0;
pub const LEASE_ACTIVE_DESKTOP: u32 = 1;
pub const LEASE_ACTIVE_GAME_REFLEX: u32 = 2;
pub const LEASE_PAUSED_VOICE: u32 = 3;
pub const LEASE_REVOKED_TAKEOVER: u32 = 4;
pub const LEASE_LOCKED_ANTICHEAT: u32 = 5;

pub const TAKEOVER_TIER_NONE: u32 = 0;
pub const TAKEOVER_TIER_WAYLAND_CURSOR_DIVERGENCE: u32 = 1;
pub const TAKEOVER_TIER_LINUX_EVDEV_FASTPATH: u32 = 2;

pub const CAP_CAPTURE_ACTIVE: u32 = 1 << 0;
pub const CAP_HID_READY: u32 = 1 << 1;
pub const CAP_EVDEV_OPT_IN: u32 = 1 << 2;
pub const CAP_DMABUF_ZERO_COPY: u32 = 1 << 3;

pub const OP_POINTER_MOVE: u16 = 1;
pub const OP_POINTER_CLICK: u16 = 2;
pub const OP_KEY_TAP: u16 = 3;
pub const OP_KEY_HOLD: u16 = 4;
pub const OP_KEY_RELEASE: u16 = 5;
pub const OP_SCROLL: u16 = 6;
pub const OP_RELEASE_ALL: u16 = 7;

pub const CMD_FLAG_REQUIRE_ROI_MATCH: u16 = 1 << 0;
pub const CMD_FLAG_ALLOW_GAME_REFLEX: u16 = 1 << 1;
pub const CMD_FLAG_REHEARSE: u16 = 1 << 2;

#[allow(dead_code)]
pub const CMD_STATUS_EMPTY: u32 = 0;
pub const CMD_STATUS_QUEUED: u32 = 1;
pub const CMD_STATUS_COMMITTED: u32 = 2;
pub const CMD_STATUS_ABORTED_EPOCH: u32 = 3;
pub const CMD_STATUS_ABORTED_SAFETY: u32 = 4;
pub const CMD_STATUS_ABORTED_ROI_MISMATCH: u32 = 5;
pub const CMD_STATUS_ABORTED_MODAL: u32 = 6;
pub const CMD_STATUS_ABORTED_ANTICHEAT: u32 = 7;
pub const CMD_STATUS_ABORTED_BOUNDS: u32 = 8;

/// PipeWire SPA buffer/meta protocol constants (spa/buffer/buffer.h & spa/buffer/meta.h).
pub const SPA_DATA_MEM_FD: u32 = 2;
pub const SPA_DATA_DMA_BUF: u32 = 3;
pub const SPA_META_VIDEO_DAMAGE: u32 = 5;

#[cfg(target_os = "linux")]
const CLOCK_MONOTONIC_RAW: i32 = 4;
#[cfg(target_os = "linux")]
const MFD_CLOEXEC: u32 = 0x0001;
#[cfg(target_os = "linux")]
const PROT_READ: i32 = 0x1;
#[cfg(target_os = "linux")]
const PROT_WRITE: i32 = 0x2;
#[cfg(target_os = "linux")]
const MAP_SHARED: i32 = 0x01;
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const O_NOFOLLOW_FLAG: i32 = 0o100000;
#[cfg(all(target_os = "linux", not(target_arch = "aarch64")))]
const O_NOFOLLOW_FLAG: i32 = 0o400000;
#[cfg(target_os = "linux")]
const O_NONBLOCK_FLAG: i32 = 0o4000;
#[cfg(target_os = "linux")]
const O_CLOEXEC_FLAG: i32 = 0o2000000;
#[cfg(target_os = "linux")]
const SYS_MEMFD_CREATE_X86_64: i64 = 319;
#[cfg(target_os = "linux")]
#[allow(dead_code)]
const SYS_MEMFD_CREATE_AARCH64: i64 = 279;

#[cfg(target_os = "linux")]
#[repr(C)]
struct Timespec {
    tv_sec: i64,
    tv_nsec: i64,
}

#[cfg(target_os = "linux")]
extern "C" {
    fn clock_gettime(clk_id: i32, tp: *mut Timespec) -> i32;
    fn syscall(num: i64, ...) -> i64;
    fn ftruncate(fd: i32, length: i64) -> i32;
    fn mmap(
        addr: *mut u8,
        length: usize,
        prot: i32,
        flags: i32,
        fd: i32,
        offset: i64,
    ) -> *mut u8;
    fn munmap(addr: *mut u8, length: usize) -> i32;
    fn close(fd: i32) -> i32;
    fn ioctl(fd: i32, request: u64, ...) -> i32;
    fn geteuid() -> u32;
}

pub fn monotonic_raw_ns() -> u64 {
    #[cfg(target_os = "linux")]
    {
        let mut ts = Timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        let rc = unsafe { clock_gettime(CLOCK_MONOTONIC_RAW, &mut ts as *mut Timespec) };
        if rc == 0 && ts.tv_sec >= 0 && ts.tv_nsec >= 0 {
            return (ts.tv_sec as u64)
                .saturating_mul(1_000_000_000)
                .saturating_add(ts.tv_nsec as u64);
        }
    }
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

/// Exact 64-bit FNV-1a ROI hash matching `computeRoiHash64` in `nativeSubstrate.ts`.
pub fn compute_roi_hash64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    if hash == 0 { 1 } else { hash }
}

/// Exact 64-byte cache-line-aligned `ShmemControlPlane` (`ANHF v2`).
#[repr(C, align(64))]
pub struct ShmemControlPlane {
    pub magic: [u8; 4],
    pub version: AtomicU32,
    pub control_epoch: AtomicU64,
    pub safety_flags: AtomicU32,
    pub lease_state: AtomicU32,
    pub lease_target_pid: AtomicU32,
    pub active_capture_fps: AtomicU32,
    pub last_takeover_ns: AtomicU64,
    pub ring_head: AtomicU32,
    pub ring_tail: AtomicU32,
    pub takeover_tier: AtomicU32,
    pub capability_bits: AtomicU32,
    pub last_roi_hash: AtomicU64,
}

/// Exact 64-byte binary slot inside the 64-slot `ActionCommandRing`.
#[repr(C, align(64))]
pub struct ActionCommandSlot {
    pub epoch: AtomicU64,
    pub expected_roi_hash: AtomicU64,
    pub enqueued_ns: AtomicU64,
    pub seq: AtomicU32,
    pub opcode_and_flags: AtomicU32,
    pub x_norm_fp: AtomicU32,
    pub y_norm_fp: AtomicU32,
    pub button_or_keycode: AtomicU32,
    pub aux: AtomicU32,
    pub target_pid: AtomicU32,
    pub status: AtomicU32,
    pub completed_ns: AtomicU64,
}

#[repr(C, align(64))]
pub struct ShmemRegion {
    pub control: ShmemControlPlane,
    pub slots: [ActionCommandSlot; ACTION_RING_SLOTS],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedActionSlot {
    pub epoch: u64,
    pub expected_roi_hash: u64,
    pub enqueued_ns: u64,
    pub seq: u32,
    pub opcode: u16,
    pub flags: u16,
    pub x_norm_fp: i32,
    pub y_norm_fp: i32,
    pub button_or_keycode: u32,
    pub aux: i32,
    pub target_pid: u32,
    pub status: u32,
    pub completed_ns: u64,
}

impl DecodedActionSlot {
    pub fn from_bytes(raw: &[u8]) -> Result<Self, String> {
        if raw.len() < ACTION_SLOT_BYTES {
            return Err(format!(
                "ActionCommandSlot too short ({} < {ACTION_SLOT_BYTES}).",
                raw.len()
            ));
        }
        Ok(Self {
            epoch: u64::from_le_bytes(raw[0..8].try_into().unwrap()),
            expected_roi_hash: u64::from_le_bytes(raw[8..16].try_into().unwrap()),
            enqueued_ns: u64::from_le_bytes(raw[16..24].try_into().unwrap()),
            seq: u32::from_le_bytes(raw[24..28].try_into().unwrap()),
            opcode: u16::from_le_bytes(raw[28..30].try_into().unwrap()),
            flags: u16::from_le_bytes(raw[30..32].try_into().unwrap()),
            x_norm_fp: i32::from_le_bytes(raw[32..36].try_into().unwrap()),
            y_norm_fp: i32::from_le_bytes(raw[36..40].try_into().unwrap()),
            button_or_keycode: u32::from_le_bytes(raw[40..44].try_into().unwrap()),
            aux: i32::from_le_bytes(raw[44..48].try_into().unwrap()),
            target_pid: u32::from_le_bytes(raw[48..52].try_into().unwrap()),
            status: u32::from_le_bytes(raw[52..56].try_into().unwrap()),
            completed_ns: u64::from_le_bytes(raw[56..64].try_into().unwrap()),
        })
    }

    pub fn to_bytes(&self) -> [u8; ACTION_SLOT_BYTES] {
        let mut out = [0u8; ACTION_SLOT_BYTES];
        out[0..8].copy_from_slice(&self.epoch.to_le_bytes());
        out[8..16].copy_from_slice(&self.expected_roi_hash.to_le_bytes());
        out[16..24].copy_from_slice(&self.enqueued_ns.to_le_bytes());
        out[24..28].copy_from_slice(&self.seq.to_le_bytes());
        out[28..30].copy_from_slice(&self.opcode.to_le_bytes());
        out[30..32].copy_from_slice(&self.flags.to_le_bytes());
        out[32..36].copy_from_slice(&self.x_norm_fp.to_le_bytes());
        out[36..40].copy_from_slice(&self.y_norm_fp.to_le_bytes());
        out[40..44].copy_from_slice(&self.button_or_keycode.to_le_bytes());
        out[44..48].copy_from_slice(&self.aux.to_le_bytes());
        out[48..52].copy_from_slice(&self.target_pid.to_le_bytes());
        out[52..56].copy_from_slice(&self.status.to_le_bytes());
        out[56..64].copy_from_slice(&self.completed_ns.to_le_bytes());
        out
    }
}

impl ShmemControlPlane {
    pub fn init_in_place(&mut self) {
        self.magic = FRAME_MAGIC;
        self.version.store(SHMEM_CONTROL_PLANE_VERSION, Ordering::SeqCst);
        self.control_epoch.store(1, Ordering::SeqCst);
        self.safety_flags.store(SAFETY_NONE, Ordering::SeqCst);
        self.lease_state.store(LEASE_NONE, Ordering::SeqCst);
        self.lease_target_pid.store(0, Ordering::SeqCst);
        self.active_capture_fps.store(0, Ordering::SeqCst);
        self.last_takeover_ns.store(0, Ordering::SeqCst);
        self.ring_head.store(0, Ordering::SeqCst);
        self.ring_tail.store(0, Ordering::SeqCst);
        self.takeover_tier.store(TAKEOVER_TIER_NONE, Ordering::SeqCst);
        self.capability_bits
            .store(CAP_HID_READY | CAP_DMABUF_ZERO_COPY, Ordering::SeqCst);
        self.last_roi_hash.store(0, Ordering::SeqCst);
    }

    pub fn validate_header(&self) -> Result<(), String> {
        if self.magic != FRAME_MAGIC {
            return Err("Invalid ShmemControlPlane magic header.".to_string());
        }
        let ver = self.version.load(Ordering::Acquire);
        if ver != SHMEM_CONTROL_PLANE_VERSION {
            return Err(format!("Unsupported ShmemControlPlane version: {ver}."));
        }
        Ok(())
    }

    pub fn control_epoch(&self) -> u64 {
        self.control_epoch.load(Ordering::SeqCst)
    }

    pub fn safety_flags(&self) -> u32 {
        self.safety_flags.load(Ordering::SeqCst)
    }

    pub fn lease_state(&self) -> u32 {
        self.lease_state.load(Ordering::SeqCst)
    }

    pub fn trigger_physical_takeover(&self, tier: u32) -> (u64, u64) {
        let ts = monotonic_raw_ns();
        self.safety_flags
            .fetch_or(SAFETY_TAKEOVER_ABORT, Ordering::SeqCst);
        self.lease_state
            .store(LEASE_REVOKED_TAKEOVER, Ordering::SeqCst);
        self.takeover_tier.store(tier, Ordering::SeqCst);
        self.last_takeover_ns.store(ts, Ordering::SeqCst);
        let epoch = self.control_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        (epoch, ts)
    }

    pub fn trigger_anticheat_lock(&self) -> (u64, u64) {
        let ts = monotonic_raw_ns();
        self.safety_flags
            .fetch_or(SAFETY_ANTICHEAT_HID_LOCKED, Ordering::SeqCst);
        self.lease_state
            .store(LEASE_LOCKED_ANTICHEAT, Ordering::SeqCst);
        self.active_capture_fps.store(0, Ordering::SeqCst);
        self.lease_target_pid.store(0, Ordering::SeqCst);
        self.capability_bits
            .fetch_and(!CAP_CAPTURE_ACTIVE, Ordering::SeqCst);
        self.last_takeover_ns.store(ts, Ordering::SeqCst);
        let epoch = self.control_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        (epoch, ts)
    }

    pub fn release_anticheat_lock(&self) -> u64 {
        self.safety_flags
            .fetch_and(!SAFETY_ANTICHEAT_HID_LOCKED, Ordering::SeqCst);
        let _ = self.lease_state.compare_exchange(
            LEASE_LOCKED_ANTICHEAT,
            LEASE_NONE,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
        self.control_epoch.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn trigger_modal_pause(&self) -> u64 {
        self.safety_flags
            .fetch_or(SAFETY_MODAL_GUARD_PAUSE, Ordering::SeqCst);
        self.last_takeover_ns
            .store(monotonic_raw_ns(), Ordering::SeqCst);
        self.control_epoch.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn clear_modal_pause(&self) -> u64 {
        self.safety_flags
            .fetch_and(!SAFETY_MODAL_GUARD_PAUSE, Ordering::SeqCst);
        self.control_epoch.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn set_lease(&self, state: u32, target_pid: u32, capture_fps: u32) -> Result<u64, String> {
        if state > LEASE_LOCKED_ANTICHEAT {
            return Err(format!("Invalid lease_state: {state}."));
        }
        let active = state == LEASE_ACTIVE_DESKTOP || state == LEASE_ACTIVE_GAME_REFLEX;
        if active && (self.safety_flags() & SAFETY_ANTICHEAT_HID_LOCKED) != 0 {
            return Err("Refused active lease while SHM ANTICHEAT_HID_LOCKED is set.".to_string());
        }
        self.lease_target_pid.store(target_pid, Ordering::SeqCst);
        self.active_capture_fps
            .store(capture_fps.min(MAX_CAPTURE_FPS), Ordering::SeqCst);
        self.lease_state.store(state, Ordering::SeqCst);
        if active {
            self.safety_flags.fetch_and(
                !(SAFETY_TAKEOVER_ABORT | SAFETY_MODAL_GUARD_PAUSE | SAFETY_VOICE_PAUSE),
                Ordering::SeqCst,
            );
            self.capability_bits
                .fetch_or(CAP_CAPTURE_ACTIVE, Ordering::SeqCst);
        } else {
            self.capability_bits
                .fetch_and(!CAP_CAPTURE_ACTIVE, Ordering::SeqCst);
        }
        Ok(self.control_epoch.fetch_add(1, Ordering::SeqCst) + 1)
    }

    pub fn trigger_voice_barge_in(&self, game_reflex: bool, explicit_stop: bool) -> (bool, u64) {
        if game_reflex && !explicit_stop {
            return (false, self.control_epoch());
        }
        let bits = if explicit_stop {
            SAFETY_VOICE_PAUSE | SAFETY_TAKEOVER_ABORT
        } else {
            SAFETY_VOICE_PAUSE
        };
        self.safety_flags.fetch_or(bits, Ordering::SeqCst);
        self.lease_state.store(LEASE_PAUSED_VOICE, Ordering::SeqCst);
        self.last_takeover_ns
            .store(monotonic_raw_ns(), Ordering::SeqCst);
        let epoch = self.control_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        (true, epoch)
    }

    pub fn pre_commit_validate(&self, slot: &DecodedActionSlot) -> Result<(), u32> {
        if slot.status != CMD_STATUS_QUEUED {
            return Err(CMD_STATUS_ABORTED_BOUNDS);
        }
        if !matches!(
            slot.opcode,
            OP_POINTER_MOVE
                | OP_POINTER_CLICK
                | OP_KEY_TAP
                | OP_KEY_HOLD
                | OP_KEY_RELEASE
                | OP_SCROLL
                | OP_RELEASE_ALL
        ) || slot.x_norm_fp < 0
            || slot.x_norm_fp > ACTION_COORD_FP_SCALE
            || slot.y_norm_fp < 0
            || slot.y_norm_fp > ACTION_COORD_FP_SCALE
        {
            return Err(CMD_STATUS_ABORTED_BOUNDS);
        }

        let flags = self.safety_flags.load(Ordering::SeqCst);
        let lease = self.lease_state.load(Ordering::SeqCst);
        if (flags & SAFETY_ANTICHEAT_HID_LOCKED) != 0 || lease == LEASE_LOCKED_ANTICHEAT {
            return Err(CMD_STATUS_ABORTED_ANTICHEAT);
        }
        if (flags & SAFETY_TAKEOVER_ABORT) != 0 || lease == LEASE_REVOKED_TAKEOVER {
            return Err(CMD_STATUS_ABORTED_SAFETY);
        }
        if (flags & SAFETY_MODAL_GUARD_PAUSE) != 0 {
            return Err(CMD_STATUS_ABORTED_MODAL);
        }
        let allow_reflex =
            (slot.flags & CMD_FLAG_ALLOW_GAME_REFLEX) != 0 && lease == LEASE_ACTIVE_GAME_REFLEX;
        if (flags & SAFETY_VOICE_PAUSE) != 0 && !allow_reflex {
            return Err(CMD_STATUS_ABORTED_SAFETY);
        }
        let live_epoch = self.control_epoch.load(Ordering::SeqCst);
        if slot.epoch != live_epoch {
            return Err(CMD_STATUS_ABORTED_EPOCH);
        }
        let requires_roi =
            (slot.flags & CMD_FLAG_REQUIRE_ROI_MATCH) != 0 || slot.expected_roi_hash != 0;
        if requires_roi {
            let live_roi = self.last_roi_hash.load(Ordering::SeqCst);
            if slot.expected_roi_hash == 0 || live_roi == 0 || slot.expected_roi_hash != live_roi {
                return Err(CMD_STATUS_ABORTED_ROI_MISMATCH);
            }
        }
        let leased_pid = self.lease_target_pid.load(Ordering::SeqCst);
        if leased_pid > 0 && slot.target_pid > 0 && leased_pid != slot.target_pid {
            return Err(CMD_STATUS_ABORTED_BOUNDS);
        }

        // Final atomic fence immediately before HID syscall dispatch.
        let blocking_mask = if allow_reflex {
            SAFETY_TAKEOVER_ABORT | SAFETY_ANTICHEAT_HID_LOCKED | SAFETY_MODAL_GUARD_PAUSE
        } else {
            SAFETY_ALL_FLAGS
        };
        if self.control_epoch.load(Ordering::SeqCst) != slot.epoch
            || (self.safety_flags.load(Ordering::SeqCst) & blocking_mask) != 0
        {
            return Err(CMD_STATUS_ABORTED_EPOCH);
        }
        Ok(())
    }

    pub fn to_bytes(&self) -> [u8; SHMEM_CONTROL_PLANE_BYTES] {
        let mut out = [0u8; SHMEM_CONTROL_PLANE_BYTES];
        out[0..4].copy_from_slice(&self.magic);
        out[4..8].copy_from_slice(&self.version.load(Ordering::SeqCst).to_le_bytes());
        out[8..16].copy_from_slice(&self.control_epoch.load(Ordering::SeqCst).to_le_bytes());
        out[16..20].copy_from_slice(&self.safety_flags.load(Ordering::SeqCst).to_le_bytes());
        out[20..24].copy_from_slice(&self.lease_state.load(Ordering::SeqCst).to_le_bytes());
        out[24..28].copy_from_slice(&self.lease_target_pid.load(Ordering::SeqCst).to_le_bytes());
        out[28..32].copy_from_slice(&self.active_capture_fps.load(Ordering::SeqCst).to_le_bytes());
        out[32..40].copy_from_slice(&self.last_takeover_ns.load(Ordering::SeqCst).to_le_bytes());
        out[40..44].copy_from_slice(&self.ring_head.load(Ordering::SeqCst).to_le_bytes());
        out[44..48].copy_from_slice(&self.ring_tail.load(Ordering::SeqCst).to_le_bytes());
        out[48..52].copy_from_slice(&self.takeover_tier.load(Ordering::SeqCst).to_le_bytes());
        out[52..56].copy_from_slice(&self.capability_bits.load(Ordering::SeqCst).to_le_bytes());
        out[56..64].copy_from_slice(&self.last_roi_hash.load(Ordering::SeqCst).to_le_bytes());
        out
    }

    pub fn apply_bytes(&self, raw: &[u8]) -> Result<[u8; SHMEM_CONTROL_PLANE_BYTES], String> {
        if raw.len() < SHMEM_CONTROL_PLANE_BYTES {
            return Err(format!(
                "ShmemControlPlane payload too short ({} < {SHMEM_CONTROL_PLANE_BYTES}).",
                raw.len()
            ));
        }
        if raw[0..4] != FRAME_MAGIC {
            return Err("Invalid ShmemControlPlane magic bytes.".to_string());
        }
        let ver = u32::from_le_bytes(raw[4..8].try_into().unwrap());
        if ver != SHMEM_CONTROL_PLANE_VERSION {
            return Err(format!("Unsupported ShmemControlPlane version: {ver}."));
        }
        let remote_epoch = u64::from_le_bytes(raw[8..16].try_into().unwrap());
        let remote_flags = u32::from_le_bytes(raw[16..20].try_into().unwrap()) & SAFETY_ALL_FLAGS;
        let remote_lease = u32::from_le_bytes(raw[20..24].try_into().unwrap());
        let remote_pid = u32::from_le_bytes(raw[24..28].try_into().unwrap());
        let remote_fps = u32::from_le_bytes(raw[28..32].try_into().unwrap());
        if remote_fps > MAX_CAPTURE_FPS {
            return Err(format!("Out-of-bounds active_capture_fps: {remote_fps}."));
        }
        let remote_takeover_ns = u64::from_le_bytes(raw[32..40].try_into().unwrap());
        let remote_tier = u32::from_le_bytes(raw[48..52].try_into().unwrap());
        let remote_roi = u64::from_le_bytes(raw[56..64].try_into().unwrap());

        let local_epoch = self.control_epoch.load(Ordering::SeqCst);
        if remote_epoch > local_epoch {
            self.control_epoch.store(remote_epoch, Ordering::SeqCst);
        }
        // Preserve active critical safety locks fail-closed unless explicitly cleared via RPC.
        let critical = self.safety_flags.load(Ordering::SeqCst)
            & (SAFETY_ANTICHEAT_HID_LOCKED | SAFETY_TAKEOVER_ABORT | SAFETY_MODAL_GUARD_PAUSE);
        let merged = critical | remote_flags;
        self.safety_flags.store(merged, Ordering::SeqCst);
        if (merged & SAFETY_ANTICHEAT_HID_LOCKED) != 0 || remote_lease == LEASE_LOCKED_ANTICHEAT {
            self.lease_state
                .store(LEASE_LOCKED_ANTICHEAT, Ordering::SeqCst);
            self.active_capture_fps.store(0, Ordering::SeqCst);
        } else if (merged & SAFETY_TAKEOVER_ABORT) != 0 || remote_lease == LEASE_REVOKED_TAKEOVER {
            self.lease_state
                .store(LEASE_REVOKED_TAKEOVER, Ordering::SeqCst);
        } else if (merged & SAFETY_MODAL_GUARD_PAUSE) != 0 {
            self.lease_state
                .store(LEASE_PAUSED_VOICE, Ordering::SeqCst);
        } else if remote_lease <= LEASE_LOCKED_ANTICHEAT {
            self.lease_state.store(remote_lease, Ordering::SeqCst);
            self.active_capture_fps.store(remote_fps, Ordering::SeqCst);
        }
        self.lease_target_pid.store(remote_pid, Ordering::SeqCst);
        if remote_takeover_ns > self.last_takeover_ns.load(Ordering::SeqCst) {
            self.last_takeover_ns
                .store(remote_takeover_ns, Ordering::SeqCst);
        }
        if remote_tier != TAKEOVER_TIER_NONE {
            self.takeover_tier.store(remote_tier, Ordering::SeqCst);
        }
        if remote_roi != 0 {
            self.last_roi_hash.store(remote_roi, Ordering::SeqCst);
        }
        Ok(self.to_bytes())
    }
}

/// Owned memory-mapped `ShmemRegion` backed by either Linux `memfd_create` or a symlink-proof
/// `O_NOFOLLOW` POSIX file mapping.
pub struct ShmemMapping {
    ptr: *mut ShmemRegion,
    len: usize,
    fd: Option<RawFd>,
    backing_kind: &'static str,
}

unsafe impl Send for ShmemMapping {}
unsafe impl Sync for ShmemMapping {}

impl ShmemMapping {
    pub fn new_memfd_or_boxed() -> Self {
        #[cfg(target_os = "linux")]
        {
            if let Ok(mapped) = Self::create_memfd() {
                return mapped;
            }
        }
        let mut boxed: Box<ShmemRegion> = unsafe { Box::new_zeroed().assume_init() };
        boxed.control.init_in_place();
        let ptr = Box::into_raw(boxed);
        Self {
            ptr,
            len: SHMEM_REGION_BYTES,
            fd: None,
            backing_kind: "heap",
        }
    }

    #[cfg(target_os = "linux")]
    pub fn create_memfd() -> Result<Self, String> {
        let name = b"astra-anhf-v2\0";
        #[cfg(target_arch = "x86_64")]
        let sys_num = SYS_MEMFD_CREATE_X86_64;
        #[cfg(target_arch = "aarch64")]
        let sys_num = SYS_MEMFD_CREATE_AARCH64;
        #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
        return Err("memfd_create syscall number unsupported on this architecture".to_string());

        let fd = unsafe { syscall(sys_num, name.as_ptr(), MFD_CLOEXEC) } as i32;
        if fd < 0 {
            return Err(format!("memfd_create failed: {}", io::Error::last_os_error()));
        }
        if unsafe { ftruncate(fd, SHMEM_REGION_BYTES as i64) } != 0 {
            let err = io::Error::last_os_error();
            unsafe {
                let _ = close(fd);
            }
            return Err(format!("memfd ftruncate failed: {err}"));
        }
        let raw = unsafe {
            mmap(
                std::ptr::null_mut(),
                SHMEM_REGION_BYTES,
                PROT_READ | PROT_WRITE,
                MAP_SHARED,
                fd,
                0,
            )
        };
        if raw.is_null() || raw as isize == -1 {
            let err = io::Error::last_os_error();
            unsafe {
                let _ = close(fd);
            }
            return Err(format!("memfd mmap failed: {err}"));
        }
        let ptr = raw as *mut ShmemRegion;
        unsafe {
            (*ptr).control.init_in_place();
        }
        Ok(Self {
            ptr,
            len: SHMEM_REGION_BYTES,
            fd: Some(fd),
            backing_kind: "memfd",
        })
    }

    #[cfg(target_os = "linux")]
    pub fn attach_file_nofollow(path: &str) -> Result<Self, String> {
        let trimmed = path.trim();
        if trimmed.is_empty()
            || !trimmed.starts_with('/')
            || trimmed.contains("..")
            || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
        {
            return Err("Refused unsafe SHM file path.".to_string());
        }
        let target_path = Path::new(trimmed);
        let parent_dir = target_path
            .parent()
            .ok_or_else(|| "SHM file path missing parent directory.".to_string())?;
        let mut walk = std::path::PathBuf::new();
        for comp in parent_dir.components() {
            walk.push(comp.as_os_str());
            let dir_meta = std::fs::symlink_metadata(&walk)
                .map_err(|e| format!("Failed to inspect SHM ancestor directory: {e}"))?;
            if dir_meta.file_type().is_symlink() {
                return Err("Refused SHM file under symlinked ancestor directory.".to_string());
            }
            if !dir_meta.is_dir() {
                return Err("SHM ancestor path component is not a directory.".to_string());
            }
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(O_NOFOLLOW_FLAG | O_CLOEXEC_FLAG)
            .open(trimmed)
            .map_err(|e| format!("Failed to open SHM file without following symlinks: {e}"))?;
        let meta = file
            .metadata()
            .map_err(|e| format!("Failed to stat SHM file: {e}"))?;
        if !meta.is_file() {
            return Err("SHM target is not a regular file.".to_string());
        }
        if (meta.mode() & 0o022) != 0 {
            return Err(format!(
                "Refused group/world-writable SHM file (mode {:o}).",
                meta.mode() & 0o777
            ));
        }
        let my_uid = unsafe { geteuid() };
        if meta.uid() != my_uid {
            return Err("Refused SHM file not owned by current user.".to_string());
        }
        if (meta.len() as usize) < SHMEM_CONTROL_PLANE_BYTES {
            return Err(format!(
                "SHM file too small ({} < {SHMEM_CONTROL_PLANE_BYTES}).",
                meta.len()
            ));
        }
        let map_len = if (meta.len() as usize) >= SHMEM_REGION_BYTES {
            SHMEM_REGION_BYTES
        } else {
            SHMEM_CONTROL_PLANE_BYTES
        };
        let raw = unsafe {
            mmap(
                std::ptr::null_mut(),
                map_len,
                PROT_READ | PROT_WRITE,
                MAP_SHARED,
                file.as_raw_fd(),
                0,
            )
        };
        if raw.is_null() || raw as isize == -1 {
            return Err(format!("SHM mmap failed: {}", io::Error::last_os_error()));
        }
        let ptr = raw as *mut ShmemRegion;
        let header_ok = unsafe { (*ptr).control.validate_header() };
        if let Err(err) = header_ok {
            unsafe {
                let _ = munmap(raw, map_len);
            }
            return Err(err);
        }
        Ok(Self {
            ptr,
            len: map_len,
            fd: None,
            backing_kind: "posix_file_mmap",
        })
    }

    pub fn control(&self) -> &ShmemControlPlane {
        unsafe { &(*self.ptr).control }
    }

    pub fn backing_kind(&self) -> &'static str {
        self.backing_kind
    }

    #[cfg(target_os = "linux")]
    pub fn raw_fd(&self) -> Option<RawFd> {
        self.fd
    }
}

impl Drop for ShmemMapping {
    fn drop(&mut self) {
        if self.backing_kind == "heap" {
            unsafe {
                let _ = Box::from_raw(self.ptr);
            }
            return;
        }
        #[cfg(target_os = "linux")]
        unsafe {
            let _ = munmap(self.ptr as *mut u8, self.len);
            if let Some(fd) = self.fd.take() {
                let _ = close(fd);
            }
        }
    }
}

/// Combined single-portal `ScreenCast` + `RemoteDesktop` session contract with atomic
/// single-use `restore_token` rotation and PipeWire `SPA_DATA_DmaBuf` / `SPA_META_VideoDamage`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DamageRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PipeWireDmaBufFrameMeta {
    pub frame_seq: u64,
    pub spa_data_type: u32,
    pub width: u32,
    pub height: u32,
    pub drm_format_fourcc: u32,
    pub drm_modifier: u64,
    pub damage_rects: Vec<DamageRect>,
    pub roi_hash: u64,
    pub fast_skip: bool,
}

/// Parses a compact binary `CAPTURE_DAMAGE_META` frame payload:
/// `[frame_seq: u64][spa_data_type: u32][width: u32][height: u32][drm_fourcc: u32][drm_modifier: u64][roi_hash: u64][rect_count: u32][rects: (i32,i32,u32,u32)*]`
pub fn parse_pipewire_damage_meta_bytes(raw: &[u8]) -> Result<PipeWireDmaBufFrameMeta, String> {
    if raw.len() < 44 {
        return Err("CAPTURE_DAMAGE_META payload shorter than 44-byte header.".to_string());
    }
    let frame_seq = u64::from_le_bytes(raw[0..8].try_into().unwrap());
    let spa_data_type = u32::from_le_bytes(raw[8..12].try_into().unwrap());
    let width = u32::from_le_bytes(raw[12..16].try_into().unwrap());
    let height = u32::from_le_bytes(raw[16..20].try_into().unwrap());
    let drm_format_fourcc = u32::from_le_bytes(raw[20..24].try_into().unwrap());
    let drm_modifier = u64::from_le_bytes(raw[24..32].try_into().unwrap());
    let roi_hash = u64::from_le_bytes(raw[32..40].try_into().unwrap());
    let rect_count = u32::from_le_bytes(raw[40..44].try_into().unwrap()) as usize;
    if rect_count > 64 || raw.len() < 44 + rect_count * 16 {
        return Err("CAPTURE_DAMAGE_META rect_count out of bounds.".to_string());
    }
    let mut damage_rects = Vec::with_capacity(rect_count);
    for i in 0..rect_count {
        let base = 44 + i * 16;
        damage_rects.push(DamageRect {
            x: i32::from_le_bytes(raw[base..base + 4].try_into().unwrap()),
            y: i32::from_le_bytes(raw[base + 4..base + 8].try_into().unwrap()),
            width: u32::from_le_bytes(raw[base + 8..base + 12].try_into().unwrap()),
            height: u32::from_le_bytes(raw[base + 12..base + 16].try_into().unwrap()),
        });
    }
    let fast_skip = evaluate_video_damage_fast_skip(&damage_rects);
    Ok(PipeWireDmaBufFrameMeta {
        frame_seq,
        spa_data_type,
        width,
        height,
        drm_format_fourcc,
        drm_modifier,
        damage_rects,
        roi_hash,
        fast_skip,
    })
}

/// Evaluates `SPA_META_VideoDamage` rectangles for zero-cost fast-skip (`~0.05 ms`, `0` vision tokens).
pub fn evaluate_video_damage_fast_skip(damage: &[DamageRect]) -> bool {
    if damage.is_empty() {
        return true;
    }
    damage.iter().all(|r| r.width == 0 || r.height == 0)
}

#[derive(Debug, Clone)]
pub struct CombinedPortalSessionState {
    pub session_handle: String,
    pub active_restore_token: Option<String>,
    pub consumed_tokens: Vec<String>,
    pub rotation_count: u32,
    pub capture_fps: u32,
    pub dmabuf_preferred: bool,
}

impl CombinedPortalSessionState {
    pub fn new() -> Self {
        Self {
            session_handle: format!(
                "/org/freedesktop/portal/desktop/session/astra_{}/combined_v2",
                std::process::id()
            ),
            active_restore_token: None,
            consumed_tokens: Vec::new(),
            rotation_count: 0,
            capture_fps: 60,
            dmabuf_preferred: true,
        }
    }

    /// Atomically validates & rotates a single-use XDG Portal `restore_token` (rejecting reuse!).
    pub fn rotate_restore_token(
        &mut self,
        presented_token: Option<&str>,
        next_token: &str,
    ) -> Result<(), String> {
        let next_clean = next_token.trim();
        if next_clean.len() < 8
            || next_clean.len() > 128
            || !next_clean
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err("Invalid XDG portal next restore_token format.".to_string());
        }
        if self.consumed_tokens.iter().any(|t| t == next_clean) {
            return Err("Refused replay of previously consumed XDG portal restore_token.".to_string());
        }
        if let Some(current) = self.active_restore_token.clone() {
            let p_clean = presented_token.map(str::trim).unwrap_or("");
            if p_clean.is_empty() {
                return Err(
                    "Active XDG portal restore_token must be presented to rotate session."
                        .to_string(),
                );
            }
            if self.consumed_tokens.iter().any(|t| t == p_clean) {
                return Err(
                    "Single-use XDG portal restore_token has already been consumed.".to_string(),
                );
            }
            if !constant_time_eq(current.as_bytes(), p_clean.as_bytes()) {
                return Err(
                    "Presented XDG portal restore_token does not match active token.".to_string(),
                );
            }
            if constant_time_eq(current.as_bytes(), next_clean.as_bytes()) {
                return Err(
                    "Next XDG portal restore_token must differ from the active token.".to_string(),
                );
            }
            self.consumed_tokens.push(current);
            if self.consumed_tokens.len() > 32 {
                self.consumed_tokens.remove(0);
            }
        } else if let Some(presented) = presented_token {
            let p_clean = presented.trim();
            if !p_clean.is_empty() && self.consumed_tokens.iter().any(|t| t == p_clean) {
                return Err(
                    "Single-use XDG portal restore_token has already been consumed.".to_string(),
                );
            }
        }
        self.active_restore_token = Some(next_clean.to_string());
        self.rotation_count = self.rotation_count.saturating_add(1);
        Ok(())
    }
}

/// Dual-Tier Wayland Physical Takeover:
/// - Tier 1 (Default, Zero-Privilege, `~6–15 ms`): Cursor-divergence + `GlobalShortcuts` + EIS pause.
/// - Tier 2 (Opt-In Read-Only `evdev`, `< 2 ms`): `/dev/input/event*` hardware monitor (`input` group).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvdevProbeStatus {
    pub readable: bool,
    pub device_count: usize,
}

#[cfg(target_os = "linux")]
const EVIOCGID: u64 = 0x8008_4502;

#[cfg(target_os = "linux")]
fn is_physical_evdev_device(fd: RawFd) -> bool {
    let mut id = hid::InputId {
        bustype: 0,
        vendor: 0,
        product: 0,
        version: 0,
    };
    let rc = unsafe { ioctl(fd, EVIOCGID, &mut id as *mut hid::InputId) };
    // BUS_VIRTUAL = 0x06 (exclude Astra's own virtual /dev/uinput device!)
    rc >= 0 && id.bustype != 0x06
}

pub fn probe_evdev_read_access() -> EvdevProbeStatus {
    #[cfg(target_os = "linux")]
    {
        let mut count = 0usize;
        if let Ok(entries) = std::fs::read_dir("/dev/input") {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(s) = name.to_str() else {
                    continue;
                };
                if !s.starts_with("event") {
                    continue;
                }
                if let Ok(file) = OpenOptions::new()
                    .read(true)
                    .custom_flags(O_NONBLOCK_FLAG | O_CLOEXEC_FLAG | O_NOFOLLOW_FLAG)
                    .open(entry.path())
                {
                    if is_physical_evdev_device(file.as_raw_fd()) {
                        count += 1;
                    }
                }
            }
        }
        EvdevProbeStatus {
            readable: count > 0,
            device_count: count,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        EvdevProbeStatus {
            readable: false,
            device_count: 0,
        }
    }
}

/// Evaluates whether a raw Linux `input_event` represents real physical user movement/keypress.
pub fn is_physical_user_input_event(ev: &hid::InputEvent) -> bool {
    match ev.ev_type {
        hid::EV_KEY => ev.value == 1, // key or mouse button press
        hid::EV_REL => ev.value != 0, // physical mouse motion or wheel
        hid::EV_ABS => true,          // touchpad / touchscreen / stylus input
        _ => false,
    }
}

/// Tier-1 zero-privilege Wayland cursor-divergence detector (`~6–15 ms`).
#[derive(Debug, Clone)]
pub struct WaylandCursorDivergenceDetector {
    last_injected_x: f64,
    last_injected_y: f64,
    has_injected: bool,
    divergence_threshold_px: f64,
}

impl WaylandCursorDivergenceDetector {
    pub fn new(divergence_threshold_px: f64) -> Self {
        Self {
            last_injected_x: 0.0,
            last_injected_y: 0.0,
            has_injected: false,
            divergence_threshold_px: divergence_threshold_px.max(4.0),
        }
    }

    pub fn record_injected_cursor(&mut self, x_px: f64, y_px: f64) {
        if x_px.is_finite() && y_px.is_finite() {
            self.last_injected_x = x_px;
            self.last_injected_y = y_px;
            self.has_injected = true;
        }
    }

    pub fn check_observed_cursor(&self, observed_x: f64, observed_y: f64) -> bool {
        if !self.has_injected || !observed_x.is_finite() || !observed_y.is_finite() {
            return false;
        }
        let dx = observed_x - self.last_injected_x;
        let dy = observed_y - self.last_injected_y;
        (dx * dx + dy * dy).sqrt() >= self.divergence_threshold_px
    }
}

/// Runtime SHM + Combined Portal + Dual-Tier Takeover container owned by `InputSessionGuard`.
pub struct ShmemRuntime {
    mapping: Arc<ShmemMapping>,
    pub portal: CombinedPortalSessionState,
    pub divergence: WaylandCursorDivergenceDetector,
    evdev_stop: Arc<AtomicBool>,
    evdev_enabled: bool,
}

impl ShmemRuntime {
    pub fn new() -> Self {
        Self {
            mapping: Arc::new(ShmemMapping::new_memfd_or_boxed()),
            portal: CombinedPortalSessionState::new(),
            divergence: WaylandCursorDivergenceDetector::new(12.0),
            evdev_stop: Arc::new(AtomicBool::new(false)),
            evdev_enabled: false,
        }
    }

    pub fn control(&self) -> &ShmemControlPlane {
        self.mapping.control()
    }

    pub fn is_halted(&self) -> bool {
        let f = self.control().safety_flags();
        let l = self.control().lease_state();
        (f & (SAFETY_TAKEOVER_ABORT | SAFETY_ANTICHEAT_HID_LOCKED | SAFETY_MODAL_GUARD_PAUSE)) != 0
            || l == LEASE_REVOKED_TAKEOVER
            || l == LEASE_LOCKED_ANTICHEAT
    }

    pub fn allows_hid(&self) -> Result<(), &'static str> {
        let f = self.control().safety_flags();
        let l = self.control().lease_state();
        if (f & SAFETY_ANTICHEAT_HID_LOCKED) != 0 || l == LEASE_LOCKED_ANTICHEAT {
            return Err("Blocked by SHM ANTICHEAT_HID_LOCKED.");
        }
        if (f & SAFETY_TAKEOVER_ABORT) != 0 || l == LEASE_REVOKED_TAKEOVER {
            return Err("Aborted due to physical user TAKEOVER_ABORT.");
        }
        if (f & SAFETY_MODAL_GUARD_PAUSE) != 0 {
            return Err("Paused due to SHM MODAL_GUARD_PAUSE.");
        }
        Ok(())
    }

    pub fn apply_control_plane_bytes(
        &self,
        raw: &[u8],
    ) -> Result<[u8; SHMEM_CONTROL_PLANE_BYTES], String> {
        self.control().apply_bytes(raw)
    }

    pub fn attach_file_nofollow(&mut self, path: &str) -> Result<(), String> {
        #[cfg(target_os = "linux")]
        {
            let next = ShmemMapping::attach_file_nofollow(path)?;
            self.mapping = Arc::new(next);
            Ok(())
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = path;
            Err("POSIX file-backed SHM attach is only supported on Linux.".to_string())
        }
    }

    pub fn process_evdev_event(&self, ev: &hid::InputEvent) -> bool {
        if is_physical_user_input_event(ev) {
            let _ = self
                .control()
                .trigger_physical_takeover(TAKEOVER_TIER_LINUX_EVDEV_FASTPATH);
            return true;
        }
        false
    }

    pub fn set_evdev_opt_in(&mut self, enabled: bool) -> EvdevProbeStatus {
        let probe = probe_evdev_read_access();
        self.evdev_enabled = enabled && probe.readable;
        if self.evdev_enabled {
            self.evdev_stop.store(false, Ordering::SeqCst);
            self.control()
                .capability_bits
                .fetch_or(CAP_EVDEV_OPT_IN, Ordering::SeqCst);
            self.spawn_evdev_monitor_if_readable();
        } else {
            self.evdev_stop.store(true, Ordering::SeqCst);
            self.control()
                .capability_bits
                .fetch_and(!CAP_EVDEV_OPT_IN, Ordering::SeqCst);
        }
        probe
    }

    #[cfg(target_os = "linux")]
    fn spawn_evdev_monitor_if_readable(&self) {
        let mut files: Vec<File> = Vec::new();
        if let Ok(entries) = std::fs::read_dir("/dev/input") {
            for entry in entries.flatten() {
                let name = entry.file_name();
                if !name.to_str().is_some_and(|s| s.starts_with("event")) {
                    continue;
                }
                if let Ok(file) = OpenOptions::new()
                    .read(true)
                    .custom_flags(O_NONBLOCK_FLAG | O_CLOEXEC_FLAG | O_NOFOLLOW_FLAG)
                    .open(entry.path())
                {
                    if is_physical_evdev_device(file.as_raw_fd()) {
                        files.push(file);
                    }
                }
            }
        }
        if files.is_empty() {
            return;
        }
        let mapping = Arc::clone(&self.mapping);
        let stop = Arc::clone(&self.evdev_stop);
        let _ = thread::Builder::new()
            .name("astra-evdev-takeover".to_string())
            .spawn(move || {
                let mut raw = [0u8; std::mem::size_of::<hid::InputEvent>()];
                while !stop.load(Ordering::Acquire) {
                    let mut saw_any = false;
                    for file in &mut files {
                        if let Ok(n) = file.read(&mut raw) {
                            if n == raw.len() {
                                saw_any = true;
                                let ev = unsafe {
                                    std::ptr::read_unaligned(raw.as_ptr() as *const hid::InputEvent)
                                };
                                if is_physical_user_input_event(&ev) {
                                    let _ = mapping
                                        .control()
                                        .trigger_physical_takeover(TAKEOVER_TIER_LINUX_EVDEV_FASTPATH);
                                }
                            }
                        }
                    }
                    if !saw_any {
                        thread::sleep(Duration::from_millis(1));
                    }
                }
            });
    }

    #[cfg(not(target_os = "linux"))]
    fn spawn_evdev_monitor_if_readable(&self) {}

    pub fn check_cursor_divergence_takeover(&self, observed_x: f64, observed_y: f64) -> bool {
        if self.divergence.check_observed_cursor(observed_x, observed_y) {
            let _ = self
                .control()
                .trigger_physical_takeover(TAKEOVER_TIER_WAYLAND_CURSOR_DIVERGENCE);
            return true;
        }
        false
    }

    pub fn status_json(&self) -> String {
        let cp = self.control();
        let evdev = probe_evdev_read_access();
        #[cfg(target_os = "linux")]
        let has_memfd = self.mapping.raw_fd().is_some();
        #[cfg(not(target_os = "linux"))]
        let has_memfd = false;
        format!(
            "{{\"protocolVersion\":{SHMEM_CONTROL_PLANE_VERSION},\"controlPlaneBytes\":{SHMEM_CONTROL_PLANE_BYTES},\"actionRingSlots\":{ACTION_RING_SLOTS},\"backing\":{},\"hasMemfd\":{has_memfd},\"controlEpoch\":{},\"safetyFlags\":{},\"leaseState\":{},\"leaseTargetPid\":{},\"activeCaptureFps\":{},\"lastTakeoverNs\":{},\"takeoverTier\":{},\"capabilityBits\":{},\"lastRoiHash\":{},\"portalSession\":{},\"dmabufPreferred\":{},\"restoreTokenRotations\":{},\"evdevOptIn\":{},\"evdevReadable\":{},\"evdevDeviceCount\":{}}}",
            json_escape(self.mapping.backing_kind()),
            cp.control_epoch(),
            cp.safety_flags(),
            cp.lease_state(),
            cp.lease_target_pid.load(Ordering::SeqCst),
            cp.active_capture_fps.load(Ordering::SeqCst),
            cp.last_takeover_ns.load(Ordering::SeqCst),
            cp.takeover_tier.load(Ordering::SeqCst),
            cp.capability_bits.load(Ordering::SeqCst),
            cp.last_roi_hash.load(Ordering::SeqCst),
            json_escape(&self.portal.session_handle),
            self.portal.dmabuf_preferred,
            self.portal.rotation_count,
            self.evdev_enabled,
            evdev.readable,
            evdev.device_count
        )
    }
}

impl Drop for ShmemRuntime {
    fn drop(&mut self) {
        self.evdev_stop.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn encode_test_frame(msg_type: u8, flags: u16, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        write_frame(&mut out, msg_type, flags, payload).unwrap();
        out
    }

    #[test]
    fn binary_frame_roundtrip_and_bounds_rejection() {
        let raw = encode_test_frame(FRAME_PING, FLAG_NONE, b"hello-anhf");
        let mut cur = Cursor::new(raw);
        let decoded = read_frame(&mut cur, MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(decoded.version, PROTOCOL_VERSION);
        assert_eq!(decoded.msg_type, FRAME_PING);
        assert_eq!(decoded.payload, b"hello-anhf");
        assert!(read_frame(&mut cur, MAX_FRAME_BYTES).unwrap().is_none());

        // Bad magic
        let mut bad_magic = Cursor::new(b"NOPE\x01\x06\x00\x00\x00\x00\x00\x00".to_vec());
        assert_eq!(
            read_frame(&mut bad_magic, MAX_FRAME_BYTES),
            Err(FrameError::BadMagic)
        );

        // Bad version
        let mut bad_ver = Cursor::new(b"ANHF\x09\x06\x00\x00\x00\x00\x00\x00".to_vec());
        assert_eq!(
            read_frame(&mut bad_ver, MAX_FRAME_BYTES),
            Err(FrameError::UnsupportedVersion(9))
        );

        // Oversized payload length rejected BEFORE allocating
        let mut huge_hdr = Vec::new();
        huge_hdr.extend_from_slice(&FRAME_MAGIC);
        huge_hdr.push(PROTOCOL_VERSION);
        huge_hdr.push(FRAME_JSON_RPC_REQ);
        huge_hdr.extend_from_slice(&0u16.to_be_bytes());
        huge_hdr.extend_from_slice(&(50_000_000u32).to_be_bytes());
        let mut huge_cur = Cursor::new(huge_hdr);
        assert_eq!(
            read_frame(&mut huge_cur, 1024),
            Err(FrameError::FrameTooLarge(50_000_000))
        );
    }

    #[test]
    fn constant_time_token_comparison_handles_equal_and_unequal_lengths() {
        let a = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let b = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdee";
        assert!(constant_time_eq(a.as_bytes(), a.as_bytes()));
        assert!(!constant_time_eq(a.as_bytes(), b.as_bytes()));
        assert!(!constant_time_eq(a.as_bytes(), b"short"));
        assert!(!constant_time_eq(b"", b"a"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn redacts_private_window_titles_and_sensitive_urls() {
        assert_eq!(
            redact_private_window_title("KeePassXC", "Vault.kdbx"),
            ("[REDACTED]".to_string(), true)
        );
        assert_eq!(
            redact_private_window_title("Firefox", "My Bank - Private Browsing"),
            ("[REDACTED]".to_string(), true)
        );
        assert_eq!(
            redact_private_window_title("Chrome", "Enter Password - Sign In"),
            ("[REDACTED]".to_string(), true)
        );
        let (safe_url, mod_url) = redact_private_window_title(
            "Chrome",
            "https://example.test/auth?access_token=supersecret123",
        );
        assert!(mod_url);
        assert!(!safe_url.contains("supersecret123"));

        let (normal, mod_normal) = redact_private_window_title("Code", "main.rs - Astra Navi");
        assert!(!mod_normal);
        assert_eq!(normal, "main.rs - Astra Navi");
    }

    #[test]
    fn parses_pactl_source_outputs_and_excludes_self_and_corked() {
        let sample = r#"
Source Output #41
	Corked: no
	Properties:
		media.name = "Voice Call"
		application.name = "Discord"
		application.process.id = "4242"
		application.process.binary = "Discord"

Source Output #42
	Corked: yes
	Properties:
		media.name = "Idle Mic"
		application.name = "Zoom"
		application.process.id = "5555"

Source Output #43
	Corked: no
	Properties:
		media.name = "what the PC is playing"
		application.name = "AI-chan"
		application.process.id = "7777"
		application.process.binary = "parec"

Source Output #44
	Corked: no
	Properties:
		media.name = "Live Capture"
		application.name = "OBS Studio"
		application.process.id = "9999"

Source Output #45
	Corked: no
	Properties:
		media.name = "Desktop Audio"
		application.name = "OBS Studio"
		application.process.id = "55100"
		stream.capture.sink = "true"
		node.target = "alsa_output.pci.analog-stereo.monitor"

Source Output #46
	Corked: no
	Properties:
		media.name = "Peak detect"
		application.name = "Plasma PA"
		application.id = "org.kde.plasma.volume"
		application.process.id = "61111"

Source Output #47
	Corked: no
	Properties:
		media.name = "astra-navi-live-subtitles-mic"
		application.name = "parec"
		application.process.binary = "/usr/bin/parec"
		application.process.id = "71111"
"#;
        let clients = parse_pactl_source_outputs(sample, &[9999]);
        assert_eq!(clients.len(), 1);
        assert_eq!(clients[0].app, "Discord");
        assert_eq!(clients[0].pid, Some(4242));
        assert_eq!(clients[0].stream_name, "Voice Call");
    }

    #[test]
    fn serve_session_rejects_unauthenticated_and_wrong_token_then_handles_authenticated_rpc() {
        let token = "a".repeat(64);
        let wrong = "b".repeat(64);

        // 1) Request before HELLO fails closed
        let mut input1 = Cursor::new(encode_test_frame(
            FRAME_JSON_RPC_REQ,
            FLAG_NONE,
            br#"{"id":"1","method":"ping"}"#,
        ));
        let mut out1 = Vec::new();
        let mut guard1 = InputSessionGuard::new(false);
        assert_eq!(serve_session(&mut input1, &mut out1, Some(&token), &mut guard1), 1);
        let err1 = read_frame(&mut Cursor::new(out1), MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(err1.msg_type, FRAME_ERROR);
        assert!(String::from_utf8(err1.payload).unwrap().contains("UNAUTHENTICATED"));

        // 2) Wrong token fails closed
        let mut input2 = Cursor::new(encode_test_frame(
            FRAME_HELLO,
            FLAG_NONE,
            format!("{{\"token\":\"{wrong}\",\"nonce\":\"n1\"}}").as_bytes(),
        ));
        let mut out2 = Vec::new();
        let mut guard2 = InputSessionGuard::new(false);
        assert_eq!(serve_session(&mut input2, &mut out2, Some(&token), &mut guard2), 1);
        let err2 = read_frame(&mut Cursor::new(out2), MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(err2.msg_type, FRAME_ERROR);
        assert!(String::from_utf8(err2.payload).unwrap().contains("AUTH_FAILED"));

        // 3) Valid HELLO + PING + capabilities + audio_pcm_probe + shutdown
        let mut stream = Vec::new();
        stream.extend(encode_test_frame(
            FRAME_HELLO,
            FLAG_NONE,
            format!("{{\"token\":\"{token}\",\"nonce\":\"nonce-xyz\"}}").as_bytes(),
        ));
        stream.extend(encode_test_frame(FRAME_PING, FLAG_NONE, b"beat-1"));
        stream.extend(encode_test_frame(
            FRAME_JSON_RPC_REQ,
            FLAG_NONE,
            br#"{"id":"c1","method":"capabilities","params":{}}"#,
        ));
        stream.extend(encode_test_frame(
            FRAME_JSON_RPC_REQ,
            FLAG_NONE,
            br#"{"id":"p1","method":"audio_pcm_probe","params":{"testToneFrames":16}}"#,
        ));
        stream.extend(encode_test_frame(
            FRAME_JSON_RPC_REQ,
            FLAG_NONE,
            br#"{"id":"s1","method":"shutdown","params":{}}"#,
        ));

        let mut input3 = Cursor::new(stream);
        let mut out3 = Vec::new();
        let mut guard3 = InputSessionGuard::new(false);
        assert_eq!(serve_session(&mut input3, &mut out3, Some(&token), &mut guard3), 0);

        let mut resp_cur = Cursor::new(out3);
        let f_hello = read_frame(&mut resp_cur, MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(f_hello.msg_type, FRAME_HELLO);
        let hello_str = String::from_utf8(f_hello.payload).unwrap();
        assert!(hello_str.contains("\"authenticated\":true"));
        assert!(hello_str.contains("\"nonceEcho\":\"nonce-xyz\""));

        let f_pong = read_frame(&mut resp_cur, MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(f_pong.msg_type, FRAME_PONG);
        assert_eq!(f_pong.payload, b"beat-1");

        let f_caps = read_frame(&mut resp_cur, MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(f_caps.msg_type, FRAME_JSON_RPC_RES);
        assert!(String::from_utf8(f_caps.payload).unwrap().contains("\"framing\":\"ANHF/1\""));

        let f_pcm = read_frame(&mut resp_cur, MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(f_pcm.msg_type, FRAME_BINARY_AUDIO_PCM);
        assert_eq!(f_pcm.payload.len(), PCM_HEADER_BYTES + 32);

        let f_pcm_ack = read_frame(&mut resp_cur, MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(f_pcm_ack.msg_type, FRAME_JSON_RPC_RES);
        assert!(String::from_utf8(f_pcm_ack.payload).unwrap().contains("\"streamed\":true"));

        let f_shut = read_frame(&mut resp_cur, MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(f_shut.msg_type, FRAME_JSON_RPC_RES);
        assert!(String::from_utf8(f_shut.payload).unwrap().contains("\"shuttingDown\":true"));
    }

    #[test]
    fn parses_hyprland_and_sway_active_window_fallbacks() {
        let hypr = parse_hyprctl_activewindow_json(
            r#"{"address":"0x55aabbcc","class":"firefox","title":"Docs - Firefox","pid":9123}"#,
        )
        .expect("parse hyprland activewindow");
        assert_eq!(hypr.id, "0x55aabbcc");
        assert_eq!(hypr.app, "firefox");
        assert_eq!(hypr.title, "Docs - Firefox");
        assert_eq!(hypr.pid, Some(9123));

        assert_eq!(parse_hyprctl_cursorpos("640, 480\n"), Some((640, 480)));
        assert_eq!(
            parse_hyprctl_cursorpos(r#"{"x":1280,"y":720}"#),
            Some((1280, 720))
        );

        let sway = parse_sway_focused_window_json(
            r#"{
                "id": 1,
                "type": "root",
                "focused": false,
                "nodes": [
                    {
                        "id": 2,
                        "type": "output",
                        "focused": false,
                        "floating_nodes": [
                            {
                                "id": 77,
                                "type": "floating_con",
                                "focused": true,
                                "name": "Vault.kdbx - KeePassXC",
                                "app_id": "org.keepassxc.KeePassXC",
                                "pid": 4444
                            }
                        ]
                    }
                ]
            }"#,
        )
        .expect("parse sway focused window");
        assert_eq!(sway.id, "77");
        assert_eq!(sway.app, "org.keepassxc.KeePassXC");
        assert_eq!(sway.pid, Some(4444));
        let (safe_title, redacted) = redact_private_window_title(&sway.app, &sway.title);
        assert!(redacted);
        assert_eq!(safe_title, "[REDACTED]");
    }

    #[test]
    fn shmem_control_plane_and_action_slot_are_exact_64_byte_cache_line_abi() {
        assert_eq!(std::mem::size_of::<ShmemControlPlane>(), 64);
        assert_eq!(std::mem::align_of::<ShmemControlPlane>(), 64);
        assert_eq!(std::mem::size_of::<ActionCommandSlot>(), 64);
        assert_eq!(std::mem::align_of::<ActionCommandSlot>(), 64);
        assert_eq!(std::mem::size_of::<ShmemRegion>(), SHMEM_REGION_BYTES);

        let mapping = ShmemMapping::new_memfd_or_boxed();
        let cp = mapping.control();
        assert!(cp.validate_header().is_ok());
        assert_eq!(cp.control_epoch(), 1);
        assert_eq!(cp.safety_flags(), SAFETY_NONE);
        assert_eq!(compute_roi_hash64(b"roi-test"), 8_872_850_329_451_583_452_u64);
        assert_ne!(compute_roi_hash64(b"roi-test"), compute_roi_hash64(b"roi-changed"));

        // Round-trip 64-byte wire representation
        let raw = cp.to_bytes();
        assert_eq!(&raw[0..4], b"ANHF");
        assert_eq!(u32::from_le_bytes(raw[4..8].try_into().unwrap()), 2);
        let mapping2 = ShmemMapping::new_memfd_or_boxed();
        assert!(mapping2.control().apply_bytes(&raw).is_ok());
        // Reject corrupted magic & version
        let mut bad_magic = raw;
        bad_magic[0] = b'X';
        assert!(mapping2.control().apply_bytes(&bad_magic).is_err());
        let mut bad_ver = raw;
        bad_ver[4..8].copy_from_slice(&99u32.to_le_bytes());
        assert!(mapping2.control().apply_bytes(&bad_ver).is_err());
    }

    #[test]
    fn epoch_fenced_pre_commit_guarantees_zero_post_takeover_and_anticheat_commits() {
        let mut guard = InputSessionGuard::new(false);
        let cp = guard.shm.control();
        let roi = compute_roi_hash64(b"clean-button-roi");
        cp.last_roi_hash.store(roi, Ordering::SeqCst);
        let epoch = cp.set_lease(LEASE_ACTIVE_DESKTOP, 4242, 120).unwrap();

        let valid_slot = DecodedActionSlot {
            epoch,
            expected_roi_hash: roi,
            enqueued_ns: monotonic_raw_ns(),
            seq: 1,
            opcode: OP_POINTER_CLICK,
            flags: CMD_FLAG_REQUIRE_ROI_MATCH | CMD_FLAG_REHEARSE,
            x_norm_fp: 500_000,
            y_norm_fp: 500_000,
            button_or_keycode: 1,
            aux: 1,
            target_pid: 4242,
            status: CMD_STATUS_QUEUED,
            completed_ns: 0,
        };
        let receipt_ok = DecodedActionSlot::from_bytes(
            &guard.dispatch_binary_action_slot(&valid_slot.to_bytes()).unwrap(),
        )
        .unwrap();
        assert_eq!(receipt_ok.status, CMD_STATUS_COMMITTED);

        // Dual-tier takeover: Tier 1 Wayland cursor divergence & Tier 2 evdev fast path
        guard.shm.divergence.record_injected_cursor(500.0, 500.0);
        assert!(!guard.shm.divergence.check_observed_cursor(504.0, 502.0));
        assert!(guard.shm.divergence.check_observed_cursor(540.0, 500.0));

        let phys_ev = hid::InputEvent {
            time: hid::Timeval::default(),
            ev_type: hid::EV_REL,
            code: 0,
            value: 5,
        };
        assert!(guard.shm.process_evdev_event(&phys_ev));
        assert_ne!(
            guard.shm.control().safety_flags() & SAFETY_TAKEOVER_ABORT,
            0
        );
        assert_eq!(
            guard.shm.control().takeover_tier.load(Ordering::SeqCst),
            TAKEOVER_TIER_LINUX_EVDEV_FASTPATH
        );

        // Stale-epoch command MUST abort pre-syscall (0 post-takeover commits!)
        let receipt_abort = DecodedActionSlot::from_bytes(
            &guard.dispatch_binary_action_slot(&valid_slot.to_bytes()).unwrap(),
        )
        .unwrap();
        assert_eq!(receipt_abort.status, CMD_STATUS_ABORTED_SAFETY);
        assert!(guard.shm.allows_hid().is_err());

        // Modal guard pause MUST survive incoming clean SHM control plane sync!
        let _ = guard.shm.control().trigger_modal_pause();
        let clean_cp = ShmemMapping::new_memfd_or_boxed();
        let synced = guard
            .shm
            .control()
            .apply_bytes(&clean_cp.control().to_bytes())
            .unwrap();
        let synced_flags = u32::from_le_bytes(synced[16..20].try_into().unwrap());
        assert_ne!(synced_flags & SAFETY_MODAL_GUARD_PAUSE, 0);

        // Anti-cheat hard lockout refuses lease activation and aborts commands immediately
        let _ = guard.shm.control().trigger_anticheat_lock();
        assert!(guard.shm.control().set_lease(LEASE_ACTIVE_DESKTOP, 4242, 60).is_err());
        let receipt_ac = DecodedActionSlot::from_bytes(
            &guard.dispatch_binary_action_slot(&valid_slot.to_bytes()).unwrap(),
        )
        .unwrap();
        assert_eq!(receipt_ac.status, CMD_STATUS_ABORTED_ANTICHEAT);
    }

    #[test]
    fn combined_portal_restore_token_rotation_and_pipewire_damage_fast_skip() {
        let mut portal = CombinedPortalSessionState::new();
        assert!(portal
            .rotate_restore_token(None, "tok-alpha-0001")
            .is_ok());
        assert!(portal
            .rotate_restore_token(Some("tok-alpha-0001"), "tok-beta-0002")
            .is_ok());
        // Replay of consumed single-use token is rejected fail-closed!
        assert!(portal
            .rotate_restore_token(Some("tok-alpha-0001"), "tok-gamma-0003")
            .is_err());
        assert!(portal
            .rotate_restore_token(Some("tok-beta-0002"), "tok-alpha-0001")
            .is_err());
        // Omitting/empty active token or reusing identical token MUST fail closed!
        assert!(portal
            .rotate_restore_token(None, "tok-hijack-0004")
            .is_err());
        assert!(portal
            .rotate_restore_token(Some(""), "tok-hijack-0005")
            .is_err());
        assert!(portal
            .rotate_restore_token(Some("tok-beta-0002"), "tok-beta-0002")
            .is_err());
        // Active token remains intact and can still rotate cleanly once presented.
        assert!(portal
            .rotate_restore_token(Some("tok-beta-0002"), "tok-delta-0006")
            .is_ok());

        assert!(evaluate_video_damage_fast_skip(&[]));
        assert!(evaluate_video_damage_fast_skip(&[DamageRect {
            x: 0,
            y: 0,
            width: 0,
            height: 0
        }]));
        assert!(!evaluate_video_damage_fast_skip(&[DamageRect {
            x: 100,
            y: 200,
            width: 64,
            height: 32
        }]));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn shm_file_attach_rejects_symlinks_and_supports_anhf_v2_serve_frames() {
        use std::os::unix::fs::PermissionsExt;
        let dir = format!("/tmp/astra-shm-test-{}", std::process::id());
        let _ = std::fs::remove_dir_all(&dir);
        let real_sub = format!("{dir}/real");
        let sym_sub = format!("{dir}/sym");
        std::fs::create_dir_all(&real_sub).unwrap();
        std::os::unix::fs::symlink(&real_sub, &sym_sub).unwrap();
        let target = format!("{real_sub}/region.shm");
        let target_via_sym_parent = format!("{sym_sub}/region.shm");
        let link = format!("{real_sub}/region-link.shm");
        let world_writable = format!("{real_sub}/world.shm");

        let mut region = vec![0u8; SHMEM_REGION_BYTES];
        let initial = ShmemMapping::new_memfd_or_boxed();
        region[..SHMEM_CONTROL_PLANE_BYTES].copy_from_slice(&initial.control().to_bytes());
        std::fs::write(&target, &region).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::write(&world_writable, &region).unwrap();
        std::fs::set_permissions(&world_writable, std::fs::Permissions::from_mode(0o666)).unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();

        // Direct symlink, symlinked parent dir, and world-writable SHM MUST all fail closed!
        assert!(ShmemMapping::attach_file_nofollow(&link).is_err());
        assert!(ShmemMapping::attach_file_nofollow(&target_via_sym_parent).is_err());
        assert!(ShmemMapping::attach_file_nofollow(&world_writable).is_err());
        let attached = ShmemMapping::attach_file_nofollow(&target).expect("attach regular SHM file");
        assert_eq!(attached.control().control_epoch(), 1);
        let _ = attached.control().trigger_anticheat_lock();
        assert_eq!(attached.control().lease_state(), LEASE_LOCKED_ANTICHEAT);

        // Live ANHF v2 serve_session framing round-trip with FRAME_SHMEM_CONTROL + FRAME_TAKEOVER_SIGNAL
        let token = "c".repeat(64);
        let mut stream = Vec::new();
        write_frame_versioned(
            &mut stream,
            PROTOCOL_VERSION_V2,
            FRAME_HELLO,
            FLAG_NONE,
            format!("{{\"token\":\"{token}\",\"nonce\":\"n-v2\"}}").as_bytes(),
        )
        .unwrap();
        write_frame_versioned(
            &mut stream,
            PROTOCOL_VERSION_V2,
            FRAME_TAKEOVER_SIGNAL,
            FLAG_NONE,
            &TAKEOVER_TIER_LINUX_EVDEV_FASTPATH.to_le_bytes(),
        )
        .unwrap();
        write_frame_versioned(
            &mut stream,
            PROTOCOL_VERSION_V2,
            FRAME_JSON_RPC_REQ,
            FLAG_NONE,
            br#"{"id":"shm1","method":"shm_status","params":{}}"#,
        )
        .unwrap();
        write_frame_versioned(
            &mut stream,
            PROTOCOL_VERSION_V2,
            FRAME_JSON_RPC_REQ,
            FLAG_NONE,
            br#"{"id":"s2","method":"shutdown","params":{}}"#,
        )
        .unwrap();

        let mut input = Cursor::new(stream);
        let mut out = Vec::new();
        let mut guard = InputSessionGuard::new(false);
        assert_eq!(serve_session(&mut input, &mut out, Some(&token), &mut guard), 0);

        let mut cur = Cursor::new(out);
        let f_hello = read_frame(&mut cur, MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(f_hello.msg_type, FRAME_HELLO);
        let f_takeover = read_frame(&mut cur, MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(f_takeover.version, PROTOCOL_VERSION_V2);
        assert_eq!(f_takeover.msg_type, FRAME_TAKEOVER_SIGNAL);
        assert_eq!(f_takeover.payload.len(), SHMEM_CONTROL_PLANE_BYTES);
        let flags = u32::from_le_bytes(f_takeover.payload[16..20].try_into().unwrap());
        assert_ne!(flags & SAFETY_TAKEOVER_ABORT, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
