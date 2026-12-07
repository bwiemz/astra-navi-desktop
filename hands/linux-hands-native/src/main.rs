mod substrate;

use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) const VERSION: &str = "1.0.0";
const WATCH_PATH: &str = "/app/astranavi/hands/Watch";
const WATCH_INTERFACE: &str = "app.astranavi.HandsWatch";
const MAX_LINE_BYTES: usize = 65_536;
const MAX_JSON_DEPTH: usize = 32;
const MAX_JSON_ITEMS: usize = 256;
const MAX_STR_LEN: usize = 4096;
const SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(5);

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

fn run_argv_timeout(cmd: &str, args: &[&str], timeout: Duration) -> Result<(), String> {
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
    !s.is_empty()
        && s.len() <= 32
        && !s.starts_with('-')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

pub(crate) struct InputSessionGuard {
    injected_live: bool,
    has_xdotool: bool,
}

impl InputSessionGuard {
    pub(crate) fn new(has_xdotool: bool) -> Self {
        Self {
            injected_live: false,
            has_xdotool,
        }
    }

    fn mark_injected(&mut self) {
        self.injected_live = true;
    }

    pub(crate) fn release_all(&mut self) {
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

enum LineReadOutcome {
    Line(String),
    TooLong,
    Eof,
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<LineReadOutcome> {
    let mut buf: Vec<u8> = Vec::with_capacity(256);
    let mut too_long = false;

    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if too_long {
                return Ok(LineReadOutcome::TooLong);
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
                } else {
                    buf.extend_from_slice(&available[..nl_idx]);
                }
            }
            reader.consume(nl_idx + 1);
            if too_long {
                return Ok(LineReadOutcome::TooLong);
            }
            let s = String::from_utf8(buf)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Invalid UTF-8 frame"))?;
            return Ok(LineReadOutcome::Line(s));
        }

        let len = available.len();
        if !too_long {
            if buf.len() + len > max_bytes {
                too_long = true;
                buf.clear();
            } else {
                buf.extend_from_slice(available);
            }
        }
        reader.consume(len);
    }
}

pub(crate) fn handle_request(req: &HashMap<String, JsonVal>, guard: &mut InputSessionGuard) -> String {
    let id = req.get("id");
    let id_str = id_json(id);
    let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
    let rehearse = matches!(req.get("rehearse"), Some(JsonVal::Bool(true)));

    let has_xdotool = has_binary("xdotool");
    let has_ydotool = has_binary("ydotool");
    let has_wtype = has_binary("wtype");
    let has_busctl = has_binary("busctl");
    let has_uinput = Path::new("/dev/uinput").exists();
    let can_input = has_xdotool || has_ydotool || has_wtype || has_uinput;
    if has_xdotool {
        guard.has_xdotool = true;
    }

    match op {
        "hello" | "abilities" | "ping" => {
            let problem = if has_busctl {
                ""
            } else {
                "busctl is unavailable for D-Bus introspection on this system."
            };
            format!(
                "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"backend\":\"linux-hands-native\",\"version\":{},\"controls\":{has_busctl},\"controlsProblem\":{},\"input\":{can_input}}}",
                json_escape(VERSION),
                json_escape(problem)
            )
        }
        "controls" => {
            let title = req.get("title").and_then(|v| v.as_str()).unwrap_or("");
            format!(
                "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"window\":{},\"controls\":[],\"more\":0,\"text\":[]}}",
                json_escape(title)
            )
        }
        "press" | "fill" => {
            format!("{{\"id\":{id_str},\"ok\":false,\"switchOn\":false,\"error\":\"NOMATCH\"}}")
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
            let screen_w = req
                .get("screenWidth")
                .and_then(|v| v.as_i64())
                .unwrap_or(1920)
                .clamp(1, 16_384) as f64;
            let screen_h = req
                .get("screenHeight")
                .and_then(|v| v.as_i64())
                .unwrap_or(1080)
                .clamp(1, 16_384) as f64;

            if rehearse || env::var_os("AI_CHAN_NO_VIRTUAL_INPUT").is_some() {
                return format!(
                    "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"rehearsed\":true,\"x\":{x},\"y\":{y}}}"
                );
            }
            if has_xdotool {
                let px = (x.clamp(0.0, 1.0) * screen_w).round() as i64;
                let py = (y.clamp(0.0, 1.0) * screen_h).round() as i64;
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
                    "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"pointer\":\"linux-hands-native\"}}"
                );
            }
            format!(
                "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                json_escape("No native virtual input tool (xdotool/ydotool) available on PATH.")
            )
        }
        "scroll" => {
            let notches = req.get("notches").and_then(|v| v.as_i64()).unwrap_or(0);
            if rehearse || env::var_os("AI_CHAN_NO_VIRTUAL_INPUT").is_some() {
                return format!("{{\"id\":{id_str},\"ok\":true,\"switchOn\":false}}");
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
            if has_xdotool {
                let combo = keys.join("+");
                let times = req.get("times").and_then(|v| v.as_i64()).unwrap_or(1).clamp(1, 20);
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
                let last = keys.last().cloned().unwrap_or_default();
                guard.mark_injected();
                if let Err(err) = run_argv_timeout("wtype", &["--", &last], SUBPROCESS_TIMEOUT) {
                    return format!(
                        "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                        json_escape(&err)
                    );
                }
                return format!("{{\"id\":{id_str},\"ok\":true,\"switchOn\":false}}");
            }
            format!(
                "{{\"id\":{id_str},\"ok\":false,\"error\":{}}}",
                json_escape("No native key injector (xdotool/wtype) available on PATH.")
            )
        }
        "watch" => format!(
            "{{\"id\":{id_str},\"ok\":true,\"switchOn\":false,\"bus\":\"session\",\"path\":{},\"interface\":{}}}",
            json_escape(WATCH_PATH),
            json_escape(WATCH_INTERFACE)
        ),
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
            Ok(LineReadOutcome::TooLong) => {
                emit(&format!(
                    "{{\"id\":null,\"ok\":false,\"error\":\"Input frame exceeded {MAX_LINE_BYTES} byte limit.\"}}"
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
                        emit(&format!(
                            "{{\"id\":null,\"ok\":false,\"error\":{}}}",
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
            LineReadOutcome::TooLong => {}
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
}
