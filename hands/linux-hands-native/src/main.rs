mod atspi;
mod hid;
mod substrate;

use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) const VERSION: &str = "1.0.0";
const WATCH_PATH: &str = "/app/astranavi/hands/Watch";
const WATCH_INTERFACE: &str = "app.astranavi.HandsWatch";
const MAX_LINE_BYTES: usize = 65_536;
const MAX_JSON_DEPTH: usize = 32;
const MAX_JSON_ITEMS: usize = 256;
const MAX_STR_LEN: usize = 60_000;
pub(crate) const SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug)]
pub(crate) enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(HashMap<String, JsonVal>),
}

impl JsonVal {
    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub(crate) fn as_f64(&self) -> Option<f64> {
        match self {
            JsonVal::Num(n) if n.is_finite() => Some(*n),
            _ => None,
        }
    }

    pub(crate) fn as_i64(&self) -> Option<i64> {
        self.as_f64().and_then(|n| {
            let t = n.trunc();
            if t >= (i64::MIN as f64) && t <= (i64::MAX as f64) {
                Some(t as i64)
            } else {
                None
            }
        })
    }

    pub(crate) fn as_arr(&self) -> Option<&Vec<JsonVal>> {
        match self {
            JsonVal::Arr(a) => Some(a),
            _ => None,
        }
    }

    pub(crate) fn as_obj(&self) -> Option<&HashMap<String, JsonVal>> {
        match self {
            JsonVal::Obj(o) => Some(o),
            _ => None,
        }
    }
}

pub(crate) struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    pub(crate) fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.bytes.get(self.pos).copied()
    }

    pub(crate) fn parse_root(&mut self) -> Result<JsonVal, String> {
        let val = self.parse_value(0)?;
        self.skip_ws();
        if self.pos != self.bytes.len() {
            return Err("trailing characters after JSON value".to_string());
        }
        Ok(val)
    }

    fn parse_value(&mut self, depth: usize) -> Result<JsonVal, String> {
        if depth > MAX_JSON_DEPTH {
            return Err(format!("JSON nesting exceeds max depth ({MAX_JSON_DEPTH})"));
        }
        match self.peek() {
            Some(b'{') => self.parse_obj(depth + 1),
            Some(b'[') => self.parse_arr(depth + 1),
            Some(b'"') => self.parse_str().map(JsonVal::Str),
            Some(b't') if self.starts_with(b"true") => {
                self.pos += 4;
                Ok(JsonVal::Bool(true))
            }
            Some(b'f') if self.starts_with(b"false") => {
                self.pos += 5;
                Ok(JsonVal::Bool(false))
            }
            Some(b'n') if self.starts_with(b"null") => {
                self.pos += 4;
                Ok(JsonVal::Null)
            }
            Some(b'-') | Some(b'0'..=b'9') => self.parse_num(),
            Some(c) => Err(format!("unexpected byte '{}'", c as char)),
            None => Err("unexpected EOF".to_string()),
        }
    }

    fn starts_with(&self, pat: &[u8]) -> bool {
        self.bytes.get(self.pos..self.pos + pat.len()) == Some(pat)
    }

    fn parse_str(&mut self) -> Result<String, String> {
        self.skip_ws();
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err("expected string quote".to_string());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            self.pos += 1;
            if b == b'"' {
                return Ok(out);
            }
            if b == b'\\' {
                let esc = *self.bytes.get(self.pos).ok_or("dangling escape")?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\x08'),
                    b'f' => out.push('\x0c'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let hex = self
                            .bytes
                            .get(self.pos..self.pos + 4)
                            .ok_or("short unicode escape")?;
                        let s = std::str::from_utf8(hex).map_err(|_| "bad utf8")?;
                        let code = u32::from_str_radix(s, 16).map_err(|_| "bad unicode hex")?;
                        self.pos += 4;
                        if code == 0 {
                            return Err("NUL byte not permitted in string".to_string());
                        }
                        let ch = char::from_u32(code).ok_or("invalid unicode scalar")?;
                        out.push(ch);
                    }
                    other => out.push(other as char),
                }
            } else if b == 0 {
                return Err("NUL byte not permitted in string".to_string());
            } else if b < 0x80 {
                out.push(b as char);
            } else {
                self.pos -= 1;
                let tail = std::str::from_utf8(&self.bytes[self.pos..])
                    .map_err(|_| "invalid utf-8 in json string")?;
                let ch = tail.chars().next().ok_or("empty utf-8 char")?;
                out.push(ch);
                self.pos += ch.len_utf8();
            }
            if out.len() > MAX_STR_LEN {
                return Err(format!("string exceeds max length ({MAX_STR_LEN})"));
            }
        }
        Err("unterminated string".to_string())
    }

    fn parse_num(&mut self) -> Result<JsonVal, String> {
        let start = self.pos;
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9' => self.pos += 1,
                _ => break,
            }
        }
        if self.pos - start > 64 {
            return Err("number literal too long".to_string());
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| "bad num")?;
        let n = s.parse::<f64>().map_err(|_| "invalid number".to_string())?;
        if !n.is_finite() {
            return Err("non-finite number".to_string());
        }
        Ok(JsonVal::Num(n))
    }

    fn parse_arr(&mut self, depth: usize) -> Result<JsonVal, String> {
        self.pos += 1;
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonVal::Arr(items));
        }
        loop {
            if items.len() >= MAX_JSON_ITEMS {
                return Err(format!("array exceeds max items ({MAX_JSON_ITEMS})"));
            }
            items.push(self.parse_value(depth)?);
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonVal::Arr(items));
                }
                _ => return Err("expected ',' or ']'".to_string()),
            }
        }
    }

    fn parse_obj(&mut self, depth: usize) -> Result<JsonVal, String> {
        self.pos += 1;
        let mut map = HashMap::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonVal::Obj(map));
        }
        loop {
            if map.len() >= MAX_JSON_ITEMS {
                return Err(format!("object exceeds max keys ({MAX_JSON_ITEMS})"));
            }
            let key = self.parse_str()?;
            if self.peek() != Some(b':') {
                return Err("expected ':'".to_string());
            }
            self.pos += 1;
            let val = self.parse_value(depth)?;
            map.insert(key, val);
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonVal::Obj(map));
                }
                _ => return Err("expected ',' or '}'".to_string()),
            }
        }
    }
}

pub(crate) fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub(crate) fn find_in_path(name: &str) -> Option<PathBuf> {
    if name.is_empty() || name.contains('/') {
        return None;
    }
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let cand = dir.join(name);
        if let Ok(meta) = fs::metadata(&cand) {
            if meta.is_file() && (meta.permissions().mode() & 0o111 != 0) {
                return Some(cand);
            }
        }
    }
    None
}

pub(crate) fn has_binary(name: &str) -> bool {
    find_in_path(name).is_some()
}

pub(crate) fn run_argv_timeout(cmd: &str, args: &[&str], timeout: Duration) -> Result<(), String> {
    let resolved = find_in_path(cmd).ok_or_else(|| format!("{cmd} not found on PATH"))?;
    let mut child = Command::new(&resolved)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("{cmd} spawn failed: {e}"))?;

    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                return Err(format!("{cmd} exited with status {status}"));
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{cmd} timed out after {}ms", timeout.as_millis()));
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{cmd} wait error: {e}"));
            }
        }
    }
}

fn emit(line: &str) {
    let mut out = io::stdout().lock();
    let _ = out.write_all(line.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

pub(crate) fn id_json(id: Option<&JsonVal>) -> String {
    match id {
        Some(JsonVal::Num(n)) => {
            if (n.fract()).abs() < 1e-9 && *n >= (i64::MIN as f64) && *n <= (i64::MAX as f64) {
                format!("{}", *n as i64)
            } else {
                format!("{n}")
            }
        }
        Some(JsonVal::Str(s)) => json_escape(s),
        _ => "null".to_string(),
    }
}

fn is_valid_key_token(s: &str) -> bool {
    if s.is_empty() || s.len() > 32 {
        return false;
    }
    if s.len() == 1 {
        let b = s.as_bytes()[0];
        return b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'+' | b'-'
                    | b'='
                    | b'['
                    | b']'
                    | b'\\'
                    | b';'
                    | b'\''
                    | b','
                    | b'.'
                    | b'/'
                    | b'`'
            );
    }
    !s.starts_with('-') && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn xdotool_keysym_name(token: &str) -> String {
    match token.to_ascii_lowercase().as_str() {
        "+" | "plus" => "plus".to_string(),
        "-" | "minus" => "minus".to_string(),
        "=" | "equal" => "equal".to_string(),
        "/" | "slash" => "slash".to_string(),
        "." | "period" | "dot" => "period".to_string(),
        "," | "comma" => "comma".to_string(),
        ";" | "semicolon" => "semicolon".to_string(),
        "'" | "apostrophe" => "apostrophe".to_string(),
        "`" | "grave" => "grave".to_string(),
        "[" | "bracketleft" => "bracketleft".to_string(),
        "]" | "bracketright" => "bracketright".to_string(),
        "\\" | "backslash" => "backslash".to_string(),
        _ => token.to_string(),
    }
}

fn wtype_modifier_name(token: &str) -> Option<&'static str> {
    match token.to_ascii_lowercase().as_str() {
        "ctrl" | "control" | "control_l" | "control_r" => Some("ctrl"),
        "shift" | "shift_l" | "shift_r" => Some("shift"),
        "alt" | "alt_l" | "alt_r" => Some("alt"),
        "super" | "meta" | "win" | "logo" | "super_l" | "super_r" => Some("logo"),
        "altgr" => Some("altgr"),
        _ => None,
    }
}

fn wtype_keysym_name(token: &str) -> String {
    match token.to_ascii_lowercase().as_str() {
        "enter" | "return" => "Return".to_string(),
        "esc" | "escape" => "Escape".to_string(),
        "tab" => "Tab".to_string(),
        "space" => "space".to_string(),
        "backspace" => "BackSpace".to_string(),
        "del" | "delete" | "forwarddelete" => "Delete".to_string(),
        "insert" => "Insert".to_string(),
        "home" => "Home".to_string(),
        "end" => "End".to_string(),
        "pageup" | "page_up" => "Page_Up".to_string(),
        "pagedown" | "page_down" => "Page_Down".to_string(),
        "up" | "arrowup" => "Up".to_string(),
        "down" | "arrowdown" => "Down".to_string(),
        "left" | "arrowleft" => "Left".to_string(),
        "right" | "arrowright" => "Right".to_string(),
        "f1" => "F1".to_string(),
        "f2" => "F2".to_string(),
        "f3" => "F3".to_string(),
        "f4" => "F4".to_string(),
        "f5" => "F5".to_string(),
        "f6" => "F6".to_string(),
        "f7" => "F7".to_string(),
        "f8" => "F8".to_string(),
        "f9" => "F9".to_string(),
        "f10" => "F10".to_string(),
        "f11" => "F11".to_string(),
        "f12" => "F12".to_string(),
        "+" | "plus" => "plus".to_string(),
        "-" | "minus" => "minus".to_string(),
        "=" | "equal" => "equal".to_string(),
        "/" | "slash" => "slash".to_string(),
        "." | "period" | "dot" => "period".to_string(),
        "," | "comma" => "comma".to_string(),
        ";" | "semicolon" => "semicolon".to_string(),
        "'" | "apostrophe" => "apostrophe".to_string(),
        "`" | "grave" => "grave".to_string(),
        "[" | "bracketleft" => "bracketleft".to_string(),
        "]" | "bracketright" => "bracketright".to_string(),
        "\\" | "backslash" => "backslash".to_string(),
        _ => token.to_string(),
    }
}

/// Builds proper `wtype` argv preserving held modifiers (`-M ctrl -k v -m ctrl`) and repeat counts.
pub(crate) fn build_wtype_args(keys: &[String], times: i64) -> Vec<String> {
    let repeat = times.clamp(1, 20) as usize;
    let mut modifiers: Vec<&'static str> = Vec::new();
    let mut main_keys: Vec<String> = Vec::new();

    for key in keys {
        if let Some(m) = wtype_modifier_name(key) {
            if !modifiers.contains(&m) {
                modifiers.push(m);
            }
        } else {
            main_keys.push(wtype_keysym_name(key));
        }
    }

    let mut args = Vec::new();
    if main_keys.is_empty() {
        // Modifier-only combo (e.g. ["super"]) -> press & release cleanly.
        for _ in 0..repeat {
            for &m in &modifiers {
                args.push("-M".to_string());
                args.push(m.to_string());
            }
            for &m in modifiers.iter().rev() {
                args.push("-m".to_string());
                args.push(m.to_string());
            }
        }
        return args;
    }

    for &m in &modifiers {
        args.push("-M".to_string());
        args.push(m.to_string());
    }
    for _ in 0..repeat {
        for k in &main_keys {
            args.push("-k".to_string());
            args.push(k.clone());
        }
    }
    for &m in modifiers.iter().rev() {
        args.push("-m".to_string());
        args.push(m.to_string());
    }
    args
}

pub(crate) struct InputSessionGuard {
    injected_live: bool,
    has_xdotool: bool,
    pub(crate) atspi: atspi::AtspiSession,
    pub(crate) hid: hid::NativeHidSession,
    pub(crate) shm: substrate::ShmemRuntime,
}

impl InputSessionGuard {
    pub(crate) fn new(has_xdotool: bool) -> Self {
        Self {
            injected_live: false,
            has_xdotool,
            atspi: atspi::AtspiSession::new(),
            hid: hid::NativeHidSession::new(),
            shm: substrate::ShmemRuntime::new(),
        }
    }

    pub(crate) fn trigger_physical_takeover(&mut self, tier: u32) -> [u8; substrate::SHMEM_CONTROL_PLANE_BYTES] {
        let _ = self.shm.control().trigger_physical_takeover(tier);
        self.release_all();
        self.shm.control().to_bytes()
    }

    pub(crate) fn shm_status_json(&self) -> String {
        self.shm.status_json()
    }

    pub(crate) fn wayland_takeover_status_json(&mut self, evdev_opt_in: bool) -> String {
        let probe = self.shm.set_evdev_opt_in(evdev_opt_in);
        let active_tier = if evdev_opt_in && probe.readable {
            "evdev_fastpath"
        } else {
            "cursor_divergence_global_shortcuts"
        };
        format!(
            "{{\"activeTier\":{},\"waylandDefaultTier\":\"cursor_divergence_global_shortcuts\",\"evdevOptIn\":{},\"evdevReadable\":{},\"evdevDeviceCount\":{},\"controlEpoch\":{}}}",
            json_escape(active_tier),
            evdev_opt_in && probe.readable,
            probe.readable,
            probe.device_count,
            self.shm.control().control_epoch()
        )
    }

    pub(crate) fn handle_portal_capture_rpc(
        &mut self,
        presented_token: Option<&str>,
        next_token: Option<&str>,
        fps: u32,
    ) -> Result<String, String> {
        if (self.shm.control().safety_flags() & substrate::SAFETY_ANTICHEAT_HID_LOCKED) != 0 {
            return Err("Refused zero-copy portal capture while SHM ANTICHEAT_HID_LOCKED is set.".to_string());
        }
        if let Some(next) = next_token {
            self.shm.portal.rotate_restore_token(presented_token, next)?;
        }
        self.shm.portal.capture_fps = fps.clamp(1, substrate::MAX_CAPTURE_FPS);
        Ok(format!(
            "{{\"sessionHandle\":{},\"combinedInterfaces\":[\"org.freedesktop.portal.ScreenCast\",\"org.freedesktop.portal.RemoteDesktop\"],\"spaDataDmaBuf\":{},\"spaDataMemFd\":{},\"spaMetaVideoDamage\":{},\"captureFps\":{},\"restoreTokenRotations\":{},\"hasRestoreToken\":{}}}",
            json_escape(&self.shm.portal.session_handle),
            substrate::SPA_DATA_DMA_BUF,
            substrate::SPA_DATA_MEM_FD,
            substrate::SPA_META_VIDEO_DAMAGE,
            self.shm.portal.capture_fps,
            self.shm.portal.rotation_count,
            self.shm.portal.active_restore_token.is_some()
        ))
    }

    pub(crate) fn handle_shm_control_rpc(
        &mut self,
        action: &str,
        params: Option<&HashMap<String, JsonVal>>,
    ) -> Result<String, String> {
        match action {
            "takeover" => {
                let tier = params
                    .and_then(|p| p.get("tier"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(substrate::TAKEOVER_TIER_WAYLAND_CURSOR_DIVERGENCE as i64)
                    .clamp(1, 5) as u32;
                let _ = self.trigger_physical_takeover(tier);
                Ok(self.shm.status_json())
            }
            "anticheat_lock" => {
                let _ = self.shm.control().trigger_anticheat_lock();
                self.release_all();
                Ok(self.shm.status_json())
            }
            "anticheat_unlock" => {
                let _ = self.shm.control().release_anticheat_lock();
                Ok(self.shm.status_json())
            }
            "modal_pause" => {
                let _ = self.shm.control().trigger_modal_pause();
                self.release_all();
                Ok(self.shm.status_json())
            }
            "modal_clear" => {
                let _ = self.shm.control().clear_modal_pause();
                Ok(self.shm.status_json())
            }
            "voice_pause" => {
                let game_reflex = matches!(
                    params.and_then(|p| p.get("gameReflex")),
                    Some(JsonVal::Bool(true))
                );
                let explicit_stop = matches!(
                    params.and_then(|p| p.get("explicitStop")),
                    Some(JsonVal::Bool(true))
                );
                let (paused, _) = self
                    .shm
                    .control()
                    .trigger_voice_barge_in(game_reflex, explicit_stop);
                if paused {
                    self.release_all();
                }
                Ok(self.shm.status_json())
            }
            "lease_start" => {
                let state = params
                    .and_then(|p| p.get("leaseState"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(substrate::LEASE_ACTIVE_DESKTOP as i64)
                    .clamp(0, 5) as u32;
                let pid = params
                    .and_then(|p| p.get("targetPid"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0)
                    .max(0) as u32;
                let fps = params
                    .and_then(|p| p.get("captureFps"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(60)
                    .clamp(0, substrate::MAX_CAPTURE_FPS as i64) as u32;
                let _ = self.shm.control().set_lease(state, pid, fps)?;
                Ok(self.shm.status_json())
            }
            "lease_stop" => {
                let _ = self.shm.control().set_lease(substrate::LEASE_NONE, 0, 0)?;
                self.release_all();
                Ok(self.shm.status_json())
            }
            "roi_hash" => {
                let parsed = if let Some(raw_text) = params.and_then(|p| p.get("roiSample")).and_then(|v| v.as_str()) {
                    substrate::compute_roi_hash64(raw_text.as_bytes())
                } else {
                    let hash_str = params
                        .and_then(|p| p.get("roiHash"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("0");
                    hash_str
                        .parse::<u64>()
                        .map_err(|_| "Invalid uint64 roiHash.".to_string())?
                };
                self.shm
                    .control()
                    .last_roi_hash
                    .store(parsed, std::sync::atomic::Ordering::SeqCst);
                Ok(self.shm.status_json())
            }
            "cursor_observe" => {
                let ox = params
                    .and_then(|p| p.get("x"))
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                let oy = params
                    .and_then(|p| p.get("y"))
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                if self.shm.check_cursor_divergence_takeover(ox, oy) {
                    self.release_all();
                }
                Ok(self.shm.status_json())
            }
            "evdev_event" => {
                let ev_type = params
                    .and_then(|p| p.get("evType"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0)
                    .clamp(0, u16::MAX as i64) as u16;
                let code = params
                    .and_then(|p| p.get("code"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0)
                    .clamp(0, u16::MAX as i64) as u16;
                let value = params
                    .and_then(|p| p.get("value"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0)
                    .clamp(i32::MIN as i64, i32::MAX as i64) as i32;
                let ev = hid::InputEvent {
                    time: hid::Timeval::default(),
                    ev_type,
                    code,
                    value,
                };
                if self.shm.process_evdev_event(&ev) {
                    self.release_all();
                }
                Ok(self.shm.status_json())
            }
            other => Err(format!("Unsupported shm_control action \"{other}\".")),
        }
    }

    pub(crate) fn dispatch_binary_action_slot(
        &mut self,
        raw: &[u8],
    ) -> Result<[u8; substrate::ACTION_SLOT_BYTES], String> {
        let mut slot = substrate::DecodedActionSlot::from_bytes(raw)?;
        let rehearse = (slot.flags & substrate::CMD_FLAG_REHEARSE) != 0
            || env::var_os("AI_CHAN_NO_VIRTUAL_INPUT").is_some();

        if let Err(abort_status) = self.shm.control().pre_commit_validate(&slot) {
            slot.status = abort_status;
            slot.completed_ns = substrate::monotonic_raw_ns();
            return Ok(slot.to_bytes());
        }

        if !rehearse {
            match slot.opcode {
                substrate::OP_POINTER_MOVE | substrate::OP_POINTER_CLICK => {
                    let x_norm = (slot.x_norm_fp as f64) / (substrate::ACTION_COORD_FP_SCALE as f64);
                    let y_norm = (slot.y_norm_fp as f64) / (substrate::ACTION_COORD_FP_SCALE as f64);
                    let button = match slot.button_or_keycode {
                        2 => "right",
                        3 => "middle",
                        _ => "left",
                    };
                    let clicks = if slot.opcode == substrate::OP_POINTER_CLICK {
                        slot.aux.clamp(1, 3) as i64
                    } else {
                        0
                    };
                    self.shm
                        .divergence
                        .record_injected_cursor(x_norm * 1920.0, y_norm * 1080.0);
                    let _ = self.hid.pointer(x_norm, y_norm, 1920.0, 1080.0, button, clicks);
                    self.mark_injected();
                }
                substrate::OP_SCROLL => {
                    let _ = self.hid.scroll(slot.aux as i64);
                    self.mark_injected();
                }
                substrate::OP_RELEASE_ALL => {
                    self.release_all();
                }
                _ => {
                    // Key opcodes committed after epoch & safety validation
                    self.mark_injected();
                }
            }
        }

        slot.status = substrate::CMD_STATUS_COMMITTED;
        slot.completed_ns = substrate::monotonic_raw_ns();
        Ok(slot.to_bytes())
    }

    fn mark_injected(&mut self) {
        self.injected_live = true;
    }

    pub(crate) fn release_all(&mut self) {
        self.atspi.switch_off();
        self.hid.release_all();
        if !self.injected_live {
            return;
        }
        self.injected_live = false;
        if !self.has_xdotool {
            return;
        }
        let _ = run_argv_timeout(
            "xdotool",
            &[
                "keyup",
                "Shift_L",
                "Shift_R",
                "Control_L",
                "Control_R",
                "Alt_L",
                "Alt_R",
                "Super_L",
                "Super_R",
            ],
            Duration::from_millis(800),
        );
        for btn in ["1", "2", "3"] {
            let _ = run_argv_timeout("xdotool", &["mouseup", btn], Duration::from_millis(400));
        }
    }
}

impl Drop for InputSessionGuard {
    fn drop(&mut self) {
        self.release_all();
    }
}

const MAX_ID_PREFIX_BYTES: usize = 1024;

pub(crate) fn extract_request_id_json(raw: &[u8]) -> String {
    let slice = &raw[..raw.len().min(MAX_ID_PREFIX_BYTES)];
    let needle = b"\"id\"";
    let Some(pos) = slice.windows(needle.len()).position(|w| w == needle) else {
        return "null".to_string();
    };
    let mut i = pos + needle.len();
    while i < slice.len() && slice[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= slice.len() || slice[i] != b':' {
        return "null".to_string();
    }
    i += 1;
    while i < slice.len() && slice[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= slice.len() {
        return "null".to_string();
    }
    if slice[i] == b'"' {
        let start = i + 1;
        let mut end = start;
        while end < slice.len() {
            if slice[end] == b'\\' {
                end = end.saturating_add(2);
                continue;
            }
            if slice[end] == b'"' {
                if let Ok(s) = std::str::from_utf8(&slice[start..end]) {
                    return json_escape(s);
                }
                return "null".to_string();
            }
            end += 1;
        }
        return "null".to_string();
    }
    let start = i;
    if slice[i] == b'-' {
        i += 1;
    }
    let digit_start = i;
    while i < slice.len() && slice[i].is_ascii_digit() {
        i += 1;
    }
    if i > digit_start {
        if let Ok(s) = std::str::from_utf8(&slice[start..i]) {
            return s.to_string();
        }
    }
    "null".to_string()
}

enum LineReadOutcome {
    Line(String),
    TooLong(Vec<u8>),
    Eof,
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<LineReadOutcome> {
    let mut buf: Vec<u8> = Vec::with_capacity(256);
    let mut id_prefix: Vec<u8> = Vec::new();
    let mut too_long = false;

    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if too_long {
                return Ok(LineReadOutcome::TooLong(id_prefix));
            }
            if buf.is_empty() {
                return Ok(LineReadOutcome::Eof);
            }
            let s = String::from_utf8_lossy(&buf).into_owned();
            return Ok(LineReadOutcome::Line(s));
        }

        if let Some(nl_idx) = available.iter().position(|&b| b == b'\n') {
            if !too_long {
                if buf.len() + nl_idx > max_bytes {
                    too_long = true;
                    if id_prefix.is_empty() {
                        id_prefix.extend_from_slice(&buf[..buf.len().min(MAX_ID_PREFIX_BYTES)]);
                    }
                    if id_prefix.len() < MAX_ID_PREFIX_BYTES {
                        let need = MAX_ID_PREFIX_BYTES - id_prefix.len();
                        id_prefix.extend_from_slice(&available[..nl_idx.min(need)]);
                    }
                } else {
                    buf.extend_from_slice(&available[..nl_idx]);
                }
            }
            reader.consume(nl_idx + 1);
            if too_long {
                return Ok(LineReadOutcome::TooLong(id_prefix));
            }
            let s = String::from_utf8(buf)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Invalid UTF-8 frame"))?;
            return Ok(LineReadOutcome::Line(s));
        }

        let len = available.len();
        if !too_long {
            if buf.len() + len > max_bytes {
                too_long = true;
                id_prefix.extend_from_slice(&buf[..buf.len().min(MAX_ID_PREFIX_BYTES)]);
                if id_prefix.len() < MAX_ID_PREFIX_BYTES {
                    let need = MAX_ID_PREFIX_BYTES - id_prefix.len();
                    id_prefix.extend_from_slice(&available[..len.min(need)]);
                }
                buf.clear();
            } else {
                buf.extend_from_slice(available);
            }
        }
        reader.consume(len);
    }
}

fn parse_display_geometry_output(output: &str) -> Option<(i64, i64)> {
    let trimmed = output.trim();
    // xdotool getdisplaygeometry format: "2560 1440"
    let mut parts = trimmed.split_whitespace();
    if let (Some(w_s), Some(h_s), None) = (parts.next(), parts.next(), parts.next()) {
        if let (Ok(w), Ok(h)) = (w_s.parse::<i64>(), h_s.parse::<i64>()) {
            if w > 0 && h > 0 {
                return Some((w.clamp(1, 16_384), h.clamp(1, 16_384)));
            }
        }
    }
    // xrandr --current format: "... current 3840 x 2160, ..."
    if let Some(idx) = trimmed.find("current ") {
        let rest = &trimmed[idx + "current ".len()..];
        let cleaned = rest.split(',').next().unwrap_or(rest).trim();
        let mut xparts = cleaned.split_whitespace();
        if let (Some(w_s), Some("x"), Some(h_s)) = (xparts.next(), xparts.next(), xparts.next()) {
            if let (Ok(w), Ok(h)) = (w_s.parse::<i64>(), h_s.parse::<i64>()) {
                if w > 0 && h > 0 {
                    return Some((w.clamp(1, 16_384), h.clamp(1, 16_384)));
                }
            }
        }
    }
    None
}

fn run_argv_capture_timeout(cmd: &str, args: &[&str], timeout: Duration) -> Result<String, String> {
    let resolved = find_in_path(cmd).ok_or_else(|| format!("{cmd} not found on PATH"))?;
    let mut child = Command::new(&resolved)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("{cmd} spawn failed: {e}"))?;

    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err(format!("{cmd} exited with status {status}"));
                }
                let mut buf = Vec::new();
                if let Some(mut stdout) = child.stdout.take() {
                    let _ = stdout.by_ref().take(8192).read_to_end(&mut buf);
                }
                return Ok(String::from_utf8_lossy(&buf).into_owned());
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{cmd} timed out after {}ms", timeout.as_millis()));
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{cmd} wait error: {e}"));
            }
        }
    }
}

fn detect_display_geometry() -> Option<(i64, i64)> {
    if let Ok(out) = run_argv_capture_timeout("xdotool", &["getdisplaygeometry"], SUBPROCESS_TIMEOUT) {
        if let Some(dims) = parse_display_geometry_output(&out) {
            return Some(dims);
        }
    }
    if let Ok(out) = run_argv_capture_timeout("xrandr", &["--current"], SUBPROCESS_TIMEOUT) {
        if let Some(dims) = parse_display_geometry_output(&out) {
            return Some(dims);
        }
    }
    None
}

fn resolve_pointer_screen_geometry(req: &HashMap<String, JsonVal>) -> (f64, f64, i64, i64) {
    let req_w = req.get("screenWidth").and_then(|v| v.as_i64()).filter(|w| *w > 0);
    let req_h = req.get("screenHeight").and_then(|v| v.as_i64()).filter(|h| *h > 0);
    let (w, h) = match (req_w, req_h) {
        (Some(w), Some(h)) => (w.clamp(1, 16_384), h.clamp(1, 16_384)),
        _ => {
            let detected = detect_display_geometry();
            (
                req_w.or(detected.map(|d| d.0)).unwrap_or(1920).clamp(1, 16_384),
                req_h.or(detected.map(|d| d.1)).unwrap_or(1080).clamp(1, 16_384),
            )
        }
    };
    let origin_x = req.get("originX").and_then(|v| v.as_i64()).unwrap_or(0).clamp(-32_768, 32_768);
    let origin_y = req.get("originY").and_then(|v| v.as_i64()).unwrap_or(0).clamp(-32_768, 32_768);
    (w as f64, h as f64, origin_x, origin_y)
}

pub(crate) fn handle_request(req: &HashMap<String, JsonVal>, guard: &mut InputSessionGuard) -> String {
    let id = req.get("id");
    let id_str = id_json(id);
    let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
    let rehearse = matches!(req.get("rehearse"), Some(JsonVal::Bool(true)));

    let hid_caps = hid::probe_hid_capabilities();
    let has_xdotool = hid_caps.has_xdotool;
    let has_wtype = hid_caps.has_wtype;
    let has_atspi = atspi::is_atspi_available();
    let can_input = hid_caps.can_input;
    if has_xdotool {
        guard.has_xdotool = true;
    }

    match op {
        "hello" | "abilities" | "ping" => {
            let problem = if has_atspi {
                ""
            } else {
                "AT-SPI2 D-Bus session socket is unavailable on this system."
            };
            format!(
                "{{\"id\":{id_str},\"ok\":true,\"switchOn\":{},\"backend\":\"linux-hands-native\",\"version\":{},\"controlsImplemented\":true,\"controls\":{has_atspi},\"atspiDbus\":{has_atspi},\"uinputSupported\":{},\"uinputWritable\":{},\"eisSupported\":{},\"eisAvailable\":{},\"hidBackend\":{},\"controlsProblem\":{},\"input\":{can_input}}}",
                guard.atspi.is_switch_on(),
                json_escape(VERSION),
                hid_caps.uinput_supported,
                hid_caps.uinput_writable,
                hid_caps.eis_supported,
                hid_caps.eis_available,
                json_escape(hid_caps.preferred_backend),
                json_escape(problem)
            )
        }
        "controls" => {
            let pid = req.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
            let title = req.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let words = req
                .get("words")
                .or_else(|| req.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            match guard.atspi.list_controls(pid, title, words) {
                Ok(res) => format!(
                    "{{\"id\":{id_str},\"ok\":true,\"switchOn\":{},{}}}",
                    guard.atspi.is_switch_on(),
                    res.to_json_fields()
                ),
                Err(err) => format!(
                    "{{\"id\":{id_str},\"ok\":false,\"switchOn\":{},\"error\":{}}}",
                    guard.atspi.is_switch_on(),
                    json_escape(&err)
                ),
            }
        }
        "press" => {
            let pid = req.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
            let title = req.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let name = req.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let which = req
                .get("which")
                .and_then(|v| v.as_i64())
                .and_then(|n| if n > 0 { Some(n as usize) } else { None });
            match guard
                .atspi
                .press_control(pid, title, name, which, rehearse, has_xdotool)
            {
                Ok(res) => {
                    let on_part = match res.on {
                        Some(b) => format!(",\"on\":{b}"),
                        None => String::new(),
                    };
                    let reh_part = if res.rehearsed {
                        ",\"rehearsed\":true"
                    } else {
                        ""
                    };
                    format!(
                        "{{\"id\":{id_str},\"ok\":true,\"switchOn\":{},\"pressed\":{{\"kind\":{},\"name\":{}}}{on_part}{reh_part}}}",
                        guard.atspi.is_switch_on(),
                        json_escape(&res.kind),
                        json_escape(&res.name)
                    )
                }
                Err(err) => format!(
                    "{{\"id\":{id_str},\"ok\":false,\"switchOn\":{},\"error\":{}}}",
                    guard.atspi.is_switch_on(),
                    json_escape(&err)
                ),
            }
        }
        "fill" => {
            let pid = req.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
            let title = req.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let name = req.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let which = req
                .get("which")
                .and_then(|v| v.as_i64())
                .and_then(|n| if n > 0 { Some(n as usize) } else { None });
            let text = req.get("text").and_then(|v| v.as_str()).unwrap_or("");
            match guard
                .atspi
                .fill_control(pid, title, name, which, text, rehearse)
            {
                Ok(res) => {
                    let reh_part = if res.rehearsed {
                        ",\"rehearsed\":true"
                    } else {
                        ""
                    };
                    format!(
                        "{{\"id\":{id_str},\"ok\":true,\"switchOn\":{},\"filled\":{},\"now\":{}{reh_part}}}",
                        guard.atspi.is_switch_on(),
                        json_escape(&res.field),
                        json_escape(&res.now)
                    )
                }
                Err(err) => format!(
                    "{{\"id\":{id_str},\"ok\":false,\"switchOn\":{},\"error\":{}}}",
                    guard.atspi.is_switch_on(),
                    json_escape(&err)
                ),
            }
        }
        "pointer" => {
            let Some(x) = req.get("x").and_then(|v| v.as_f64()) else {
                return format!(
                    "{{\"id\":{id_str},\"ok\":false,\"error\":\"Missing or non-finite pointer x coordinate.\"}}"
                );
            };
            let Some(y) = req.get("y").and_then(|v| v.as_f64()) else {
                return format!(
                    "{{\"id\":{id_str},\"ok\":false,\"error\":\"Missing or non-finite pointer y coordinate.\"}}"
                );
            };
            let clicks = req.get("clicks").and_then(|v| v.as_i64()).unwrap_or(0).clamp(0, 3);
            let button = req.get("button").and_then(|v| v.as_str()).unwrap_or("left");
            if !matches!(button, "left" | "middle" | "right") {
                return format!(
                    "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                    json_escape(&format!("Unsupported pointer button \"{button}\"."))
                );
            }
            let (screen_w, screen_h, origin_x, origin_y) = resolve_pointer_screen_geometry(req);

            if let Err(reason) = guard.shm.allows_hid() {
                return format!(
                    "{{\"id\":{id_str},\"ok\":false,\"switchOn\":false,\"error\":{}}}",
                    json_escape(reason)
                );
            }
            if rehearse || env::var_os("AI_CHAN_NO_VIRTUAL_INPUT").is_some() {
                return format!(
                    "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"rehearsed\":true,\"x\":{x},\"y\":{y},\"hidBackend\":{}}}",
                    json_escape(hid_caps.preferred_backend)
                );
            }
            if let Ok(backend) = guard.hid.pointer(x, y, screen_w, screen_h, button, clicks) {
                guard.mark_injected();
                return format!(
                    "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"pointer\":{}}}",
                    json_escape(backend)
                );
            }
            if has_xdotool {
                let px = origin_x + (x.clamp(0.0, 1.0) * screen_w).round() as i64;
                let py = origin_y + (y.clamp(0.0, 1.0) * screen_h).round() as i64;
                let px_s = px.to_string();
                let py_s = py.to_string();
                guard.mark_injected();
                if let Err(err) = run_argv_timeout(
                    "xdotool",
                    &["mousemove", "--", &px_s, &py_s],
                    SUBPROCESS_TIMEOUT,
                ) {
                    return format!(
                        "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                        json_escape(&err)
                    );
                }
                if clicks > 0 {
                    let btn = match button {
                        "right" => "3",
                        "middle" => "2",
                        _ => "1",
                    };
                    let rep = clicks.to_string();
                    if let Err(err) = run_argv_timeout(
                        "xdotool",
                        &["click", "--repeat", &rep, btn],
                        SUBPROCESS_TIMEOUT,
                    ) {
                        return format!(
                            "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                            json_escape(&err)
                        );
                    }
                }
                return format!(
                    "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"pointer\":\"xdotool\"}}"
                );
            }
            format!(
                "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                json_escape("No native virtual input backend (Wayland EIS, /dev/uinput, or xdotool) available.")
            )
        }
        "scroll" => {
            if let Err(reason) = guard.shm.allows_hid() {
                return format!(
                    "{{\"id\":{id_str},\"ok\":false,\"switchOn\":false,\"error\":{}}}",
                    json_escape(reason)
                );
            }
            let notches = req.get("notches").and_then(|v| v.as_i64()).unwrap_or(0);
            if rehearse || env::var_os("AI_CHAN_NO_VIRTUAL_INPUT").is_some() {
                return format!("{{\"id\":{id_str},\"ok\":true,\"switchOn\":false}}");
            }
            if notches != 0 {
                if let Ok(backend) = guard.hid.scroll(notches) {
                    guard.mark_injected();
                    return format!(
                        "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"hidBackend\":{}}}",
                        json_escape(backend)
                    );
                }
            }
            if has_xdotool && notches != 0 {
                let btn = if notches > 0 { "5" } else { "4" };
                let rep = notches.saturating_abs().min(20).to_string();
                guard.mark_injected();
                if let Err(err) = run_argv_timeout(
                    "xdotool",
                    &["click", "--repeat", &rep, btn],
                    SUBPROCESS_TIMEOUT,
                ) {
                    return format!(
                        "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                        json_escape(&err)
                    );
                }
                return format!("{{\"id\":{id_str},\"ok\":true,\"switchOn\":false}}");
            }
            format!("{{\"id\":{id_str},\"ok\":true,\"switchOn\":false}}")
        }
        "key" => {
            if let Err(reason) = guard.shm.allows_hid() {
                return format!(
                    "{{\"id\":{id_str},\"ok\":false,\"switchOn\":false,\"error\":{}}}",
                    json_escape(reason)
                );
            }
            let raw_keys = match req.get("keys").and_then(|v| v.as_arr()) {
                Some(arr) => arr,
                None => {
                    return format!(
                        "{{\"id\":{id_str},\"ok\":false,\"error\":\"Missing keys array.\"}}"
                    );
                }
            };
            if raw_keys.is_empty() || raw_keys.len() > 6 {
                return format!(
                    "{{\"id\":{id_str},\"ok\":false,\"error\":\"Keys array must contain 1..=6 valid key tokens.\"}}"
                );
            }
            let mut keys = Vec::with_capacity(raw_keys.len());
            for item in raw_keys {
                let Some(raw) = item.as_str() else {
                    return format!(
                        "{{\"id\":{id_str},\"ok\":false,\"error\":\"Key token must be a string.\"}}"
                    );
                };
                let trimmed = raw.trim();
                if !is_valid_key_token(trimmed) {
                    return format!(
                        "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                        json_escape(&format!("Rejected unsafe key token \"{trimmed}\"."))
                    );
                }
                keys.push(trimmed.to_string());
            }

            if rehearse || env::var_os("AI_CHAN_NO_VIRTUAL_INPUT").is_some() {
                return format!("{{\"id\":{id_str},\"ok\":true,\"switchOn\":false}}");
            }
            let times = req.get("times").and_then(|v| v.as_i64()).unwrap_or(1).clamp(1, 20);
            if let Ok(backend) = guard.hid.key(&keys, times) {
                guard.mark_injected();
                return format!(
                    "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"hidBackend\":{}}}",
                    json_escape(backend)
                );
            }
            if has_xdotool {
                let combo = keys
                    .iter()
                    .map(|k| xdotool_keysym_name(k))
                    .collect::<Vec<_>>()
                    .join("+");
                guard.mark_injected();
                for _ in 0..times {
                    if let Err(err) =
                        run_argv_timeout("xdotool", &["key", "--", &combo], SUBPROCESS_TIMEOUT)
                    {
                        return format!(
                            "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                            json_escape(&err)
                        );
                    }
                }
                return format!("{{\"id\":{id_str},\"ok\":true,\"switchOn\":false}}");
            }
            if has_wtype {
                let wtype_args = build_wtype_args(&keys, times);
                let wtype_refs: Vec<&str> = wtype_args.iter().map(|s| s.as_str()).collect();
                guard.mark_injected();
                if let Err(err) = run_argv_timeout("wtype", &wtype_refs, SUBPROCESS_TIMEOUT) {
                    return format!(
                        "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                        json_escape(&err)
                    );
                }
                return format!("{{\"id\":{id_str},\"ok\":true,\"switchOn\":false}}");
            }
            format!(
                "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                json_escape("No native key injector (Wayland EIS, /dev/uinput, xdotool, or wtype) available.")
            )
        }
        "read_selection" => {
            let fields = guard.atspi.read_selection();
            format!(
                "{{\"id\":{id_str},\"ok\":true,\"switchOn\":{},{fields}}}",
                guard.atspi.is_switch_on()
            )
        }
        "watch" => format!(
            "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"bus\":\"session\",\"path\":{},\"interface\":{}}}",
            json_escape(WATCH_PATH),
            json_escape(WATCH_INTERFACE)
        ),
        "shm_status" => format!(
            "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"shm\":{}}}",
            guard.shm_status_json()
        ),
        "shm_control" => {
            let action = req.get("action").and_then(|v| v.as_str()).unwrap_or("");
            match guard.handle_shm_control_rpc(action, Some(req)) {
                Ok(body) => format!("{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"shm\":{body}}}"),
                Err(err) => format!(
                    "{{\"id\":{id_str},\"ok\":false,\"switchOn\":false,\"error\":{}}}",
                    json_escape(&err)
                ),
            }
        }
        "unwatch" | "rest" => {
            guard.release_all();
            format!("{{\"id\":{id_str},\"ok\":true,\"switchOn\":false}}")
        }
        other => format!(
            "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
            json_escape(&format!("Unknown request \"{other}\"."))
        ),
    }
}

fn main() {
    let all_args: Vec<String> = env::args().skip(1).collect();
    if let Some(arg) = all_args.first() {
        match arg.as_str() {
            "ping" => {
                println!("pong");
                return;
            }
            "version" | "--version" | "-V" => {
                println!("linux-hands {VERSION}");
                return;
            }
            "serve" => {
                let code = substrate::run_serve_cli(&all_args[1..]);
                if code != 0 {
                    std::process::exit(code);
                }
                return;
            }
            _ => {}
        }
    }

    let mut guard = InputSessionGuard::new(has_binary("xdotool"));
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());

    loop {
        match read_bounded_line(&mut reader, MAX_LINE_BYTES) {
            Ok(LineReadOutcome::Eof) => break,
            Ok(LineReadOutcome::TooLong(prefix)) => {
                let req_id = extract_request_id_json(&prefix);
                emit(&format!(
                    "{{\"id\":{req_id},\"ok\":false,\"error\":\"Input frame exceeded {MAX_LINE_BYTES} byte limit.\"}}"
                ));
            }
            Ok(LineReadOutcome::Line(raw)) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match JsonParser::new(trimmed).parse_root() {
                    Ok(val) => {
                        if let Some(obj) = val.as_obj() {
                            emit(&handle_request(obj, &mut guard));
                        } else {
                            emit("{\"id\":null,\"ok\":false,\"error\":\"Request must be a JSON object.\"}");
                        }
                    }
                    Err(err) => {
                        let req_id = extract_request_id_json(trimmed.as_bytes());
                        emit(&format!(
                            "{{\"id\":{req_id},\"ok\":false,\"error\":{}}}",
                            json_escape(&err)
                        ));
                    }
                }
            }
            Err(err) => {
                emit(&format!(
                    "{{\"id\":null,\"ok\":false,\"error\":{}}}",
                    json_escape(&format!("I/O error: {err}"))
                ));
                break;
            }
        }
    }
    guard.release_all();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn rejects_overlong_lines_without_allocating_unbounded_buffer() {
        let mut payload = "a".repeat(256);
        payload.push('\n');
        payload.push_str("{\"id\":1,\"op\":\"ping\"}\n");
        let mut cursor = Cursor::new(payload.into_bytes());
        match read_bounded_line(&mut cursor, 64).unwrap() {
            LineReadOutcome::TooLong(_) => {}
            _ => panic!("expected TooLong"),
        }
        match read_bounded_line(&mut cursor, 64).unwrap() {
            LineReadOutcome::Line(s) => assert_eq!(s, "{\"id\":1,\"op\":\"ping\"}"),
            _ => panic!("expected second valid line"),
        }
    }

    #[test]
    fn enforces_json_depth_and_array_item_caps() {
        let deep = "[".repeat(40) + &"]".repeat(40);
        assert!(JsonParser::new(&deep).parse_root().is_err());

        let many = format!("[{}]", vec!["1"; 300].join(","));
        assert!(JsonParser::new(&many).parse_root().is_err());

        assert!(JsonParser::new("1e309").parse_root().is_err());
    }

    #[test]
    fn validates_key_tokens_pointer_buttons_and_saturating_scroll() {
        let mut guard = InputSessionGuard::new(false);

        let bad_key = JsonParser::new(r#"{"id":1,"op":"key","keys":["--clearmodifiers"]}"#)
            .parse_root()
            .unwrap();
        let resp = handle_request(bad_key.as_obj().unwrap(), &mut guard);
        assert!(resp.contains("\"ok\":false"));

        let bad_btn = JsonParser::new(r#"{"id":2,"op":"pointer","x":0.5,"y":0.5,"button":"side"}"#)
            .parse_root()
            .unwrap();
        let resp_btn = handle_request(bad_btn.as_obj().unwrap(), &mut guard);
        assert!(resp_btn.contains("\"ok\":false"));

        let min_scroll = JsonParser::new(r#"{"id":3,"op":"scroll","notches":-9223372036854775808,"rehearse":true}"#)
            .parse_root()
            .unwrap();
        let resp_scroll = handle_request(min_scroll.as_obj().unwrap(), &mut guard);
        assert!(resp_scroll.contains("\"ok\":true"));

        let rest = JsonParser::new(r#"{"id":4,"op":"rest"}"#).parse_root().unwrap();
        let resp_rest = handle_request(rest.as_obj().unwrap(), &mut guard);
        assert!(resp_rest.contains("\"ok\":true"));
        assert!(!guard.injected_live);
    }

    #[test]
    fn builds_wtype_modifier_combos_and_special_keys() {
        assert_eq!(
            build_wtype_args(&["ctrl".to_string(), "v".to_string()], 1),
            vec!["-M", "ctrl", "-k", "v", "-m", "ctrl"]
        );
        assert_eq!(
            build_wtype_args(
                &["ctrl".to_string(), "shift".to_string(), "s".to_string()],
                1
            ),
            vec!["-M", "ctrl", "-M", "shift", "-k", "s", "-m", "shift", "-m", "ctrl"]
        );
        assert_eq!(
            build_wtype_args(&["super".to_string(), "enter".to_string()], 2),
            vec!["-M", "logo", "-k", "Return", "-k", "Return", "-m", "logo"]
        );
        assert_eq!(
            build_wtype_args(&["escape".to_string()], 1),
            vec!["-k", "Escape"]
        );
    }

    #[test]
    fn preserves_reply_id_on_overlong_lines_and_handles_punctuation_shortcuts() {
        let long_payload = format!("{{\"id\":\"req-42\",\"op\":\"fill\",\"text\":\"{}\"}}\n", "x".repeat(200));
        let mut cursor = Cursor::new(long_payload.into_bytes());
        match read_bounded_line(&mut cursor, 64).unwrap() {
            LineReadOutcome::TooLong(prefix) => assert_eq!(extract_request_id_json(&prefix), "\"req-42\""),
            _ => panic!("expected TooLong"),
        }
        assert_eq!(extract_request_id_json(br#"{"id": 99, "op": "x"}"#), "99");
        assert!(is_valid_key_token("+"));
        assert!(is_valid_key_token("-"));
        assert!(is_valid_key_token("/"));
        assert!(!is_valid_key_token("--clearmodifiers"));
        assert_eq!(xdotool_keysym_name("+"), "plus");
        assert_eq!(xdotool_keysym_name("/"), "slash");
        assert_eq!(wtype_keysym_name("+"), "plus");
        assert_eq!(wtype_keysym_name("-"), "minus");

        let mut guard = InputSessionGuard::new(false);
        let sel = JsonParser::new(r#"{"id":7,"op":"read_selection"}"#).parse_root().unwrap();
        let resp = handle_request(sel.as_obj().unwrap(), &mut guard);
        assert!(resp.contains("\"id\":7") && resp.contains("\"ok\":true"), "{resp}");
    }

    #[test]
    fn parses_display_geometry_and_pointer_origin_overrides() {
        assert_eq!(parse_display_geometry_output("2560 1440\n"), Some((2560, 1440)));
        assert_eq!(
            parse_display_geometry_output(
                "Screen 0: minimum 8 x 8, current 3840 x 2160, maximum 32767 x 32767\nHDMI-1 connected"
            ),
            Some((3840, 2160))
        );
        assert_eq!(parse_display_geometry_output("invalid output"), None);

        let parsed = JsonParser::new(
            r#"{"id":9,"op":"pointer","x":0.5,"y":0.5,"screenWidth":3840,"screenHeight":1080,"originX":-1920,"originY":-120}"#,
        )
        .parse_root()
        .unwrap();
        let (w, h, ox, oy) = resolve_pointer_screen_geometry(parsed.as_obj().unwrap());
        assert_eq!((w, h, ox, oy), (3840.0, 1080.0, -1920, -120));
    }
}
