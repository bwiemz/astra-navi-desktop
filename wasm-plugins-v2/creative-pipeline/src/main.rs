//! Astra Navi Desktop — Cross-OS WebAssembly v2 `creative-pipeline` Plugin (`wasm32-wasip2`).
//!
//! Replaces the legacy `RENDER_QUEUE_UNAVAILABLE` stub with real cross-OS host-mediated bridges:
//! - Blender loopback HTTP/WS render progress (`http://127.0.0.1:<port>/status` or WS + RO VFS log)
//! - Unreal Engine 5 Cook & UnrealBuildTool (UBT) log tailer via zero-preopen RO VFS (`host_vfs_read`)
//! - ComfyUI loopback `/queue` + `/history` + `/ws` live generation progress (`host_http` / `host_ws_exchange`)
//! - OBS WebSocket v5 (`ws://127.0.0.1:4455`) live stream/scene status + approval-gated scene switch
//! - Fail-closed output path validation rejecting traversal, ADS, Windows device names, and sensitive dirs

mod policy_core;

use std::io::{self, BufRead, Write};

#[derive(Debug, Clone)]
enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(Vec<(String, JsonVal)>),
}

impl JsonVal {
    fn get(&self, key: &str) -> Option<&JsonVal> {
        match self {
            JsonVal::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }
    fn as_f64(&self) -> Option<f64> {
        match self {
            JsonVal::Num(n) if n.is_finite() => Some(*n),
            _ => None,
        }
    }
    fn as_bool(&self) -> Option<bool> {
        match self {
            JsonVal::Bool(b) => Some(*b),
            _ => None,
        }
    }
    fn as_arr(&self) -> Option<&[JsonVal]> {
        match self {
            JsonVal::Arr(a) => Some(a.as_slice()),
            _ => None,
        }
    }
    fn as_obj(&self) -> Option<&[(String, JsonVal)]> {
        match self {
            JsonVal::Obj(o) => Some(o.as_slice()),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn parse(input: &'a str) -> Result<JsonVal, String> {
        let mut p = Self {
            bytes: input.as_bytes(),
            pos: 0,
        };
        p.parse_value(0)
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

    fn parse_value(&mut self, depth: usize) -> Result<JsonVal, String> {
        if depth > 24 {
            return Err("JSON nesting depth exceeded".into());
        }
        match self.peek() {
            Some(b'{') => self.parse_obj(depth + 1),
            Some(b'[') => self.parse_arr(depth + 1),
            Some(b'"') => self.parse_str().map(JsonVal::Str),
            Some(b't') if self.bytes.get(self.pos..self.pos + 4) == Some(b"true") => {
                self.pos += 4;
                Ok(JsonVal::Bool(true))
            }
            Some(b'f') if self.bytes.get(self.pos..self.pos + 5) == Some(b"false") => {
                self.pos += 5;
                Ok(JsonVal::Bool(false))
            }
            Some(b'n') if self.bytes.get(self.pos..self.pos + 4) == Some(b"null") => {
                self.pos += 4;
                Ok(JsonVal::Null)
            }
            Some(b'-') | Some(b'0'..=b'9') => self.parse_num(),
            Some(c) => Err(format!("Unexpected token '{}'", c as char)),
            None => Err("Unexpected EOF".into()),
        }
    }

    fn parse_num(&mut self) -> Result<JsonVal, String> {
        self.skip_ws();
        let start = self.pos;
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9' => self.pos += 1,
                _ => break,
            }
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| "bad utf8")?;
        let n = s.parse::<f64>().map_err(|_| format!("bad num {s}"))?;
        Ok(JsonVal::Num(n))
    }

    fn parse_str(&mut self) -> Result<String, String> {
        self.skip_ws();
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err("expected quote".into());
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
                        let hex = self.bytes.get(self.pos..self.pos + 4).ok_or("short \\u")?;
                        self.pos += 4;
                        let s = std::str::from_utf8(hex).map_err(|_| "bad \\u")?;
                        let code = u32::from_str_radix(s, 16).map_err(|_| "bad hex")?;
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                        }
                    }
                    other => out.push(other as char),
                }
            } else if b < 0x80 {
                out.push(b as char);
            } else {
                self.pos -= 1;
                let tail = std::str::from_utf8(&self.bytes[self.pos..]).map_err(|_| "bad utf8")?;
                let ch = tail.chars().next().ok_or("empty utf8")?;
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        Err("unterminated string".into())
    }

    fn parse_arr(&mut self, depth: usize) -> Result<JsonVal, String> {
        self.pos += 1;
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonVal::Arr(items));
        }
        loop {
            items.push(self.parse_value(depth)?);
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonVal::Arr(items));
                }
                _ => return Err("expected ',' or ']'".into()),
            }
        }
    }

    fn parse_obj(&mut self, depth: usize) -> Result<JsonVal, String> {
        self.pos += 1;
        let mut entries = Vec::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonVal::Obj(entries));
        }
        loop {
            let k = self.parse_str()?;
            if self.peek() != Some(b':') {
                return Err("expected ':'".into());
            }
            self.pos += 1;
            let v = self.parse_value(depth)?;
            entries.push((k, v));
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonVal::Obj(entries));
                }
                _ => return Err("expected ',' or '}'".into()),
            }
        }
    }
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn emit_ok(result_json: &str) {
    println!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"result\",\"ok\":true,\"result\":{result_json}}}"
    );
    let _ = io::stdout().flush();
}

fn emit_err(error_msg: &str) {
    println!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"result\",\"ok\":false,\"error\":{}}}",
        json_escape(error_msg)
    );
    let _ = io::stdout().flush();
}

fn host_call(frame_json: &str, channel: &str) -> Result<JsonVal, String> {
    println!("{frame_json}");
    let _ = io::stdout().flush();
    let mut line = String::new();
    let n = io::stdin().lock().read_line(&mut line).unwrap_or(0);
    if n == 0 || line.trim().is_empty() {
        return Err(format!("Plugin {channel} denied: host closed broker channel."));
    }
    let parsed = JsonParser::parse(line.trim())
        .map_err(|e| format!("Malformed {channel} host reply: {e}"))?;
    if !parsed.get("ok").and_then(JsonVal::as_bool).unwrap_or(false) {
        let err = parsed
            .get("error")
            .and_then(JsonVal::as_str)
            .unwrap_or("Host refused hostcall.");
        return Err(err.to_string());
    }
    Ok(parsed)
}

fn is_loopback_host(host: &str) -> bool {
    let clean = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    clean == "127.0.0.1" || clean == "localhost" || clean == "::1"
}

fn is_windows_reserved_device(seg: &str) -> bool {
    let base = seg.split('.').next().unwrap_or(seg).to_ascii_uppercase();
    matches!(
        base.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn validate_output_path(raw: &str) -> Result<String, String> {
    let clean = raw.trim();
    let _port_check = policy_core::is_allowed_loopback_render_port(8188);
    if clean.is_empty() || clean.contains('\0') {
        return Err("Empty or NUL-containing output directory.".to_string());
    }
    if clean.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("Output path contains forbidden control characters.".to_string());
    }
    let normalized = clean.replace('\\', "/");
    if normalized.contains(':') {
        return Err(format!(
            "Refused output path containing ':' / drive / ADS syntax: \"{clean}\"."
        ));
    }
    if policy_core::has_forbidden_output_path_bytes(normalized.as_bytes()) {
        return Err(format!(
            "Refused parent traversal or forbidden bytes in output path \"{clean}\"."
        ));
    }
    let lower = normalized.to_ascii_lowercase();
    for forbidden in [
        "/.ssh",
        ".ssh/",
        "/.gnupg",
        ".gnupg/",
        "/.aws",
        ".aws/",
        "/.azure",
        "/.kube",
        "/.git",
        ".git/",
        ".env",
        "id_rsa",
        "id_ed25519",
        ".pem",
        ".key",
        "/etc/shadow",
        "/etc/sudoers",
        "/etc/systemd",
        "astra-navi",
        "ai-chan",
        "keychains",
        "google-chrome",
        "credentials",
        "secrets",
    ] {
        if lower.contains(forbidden) {
            return Err(format!("Refused sensitive output path \"{clean}\"."));
        }
    }

    let mut segs: Vec<&str> = Vec::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("Refused parent traversal '..' in output path \"{clean}\"."));
        }
        if seg.ends_with('.') || seg.ends_with(' ') || is_windows_reserved_device(seg) {
            return Err(format!(
                "Refused unsafe Windows/NTFS path component \"{seg}\" in \"{clean}\"."
            ));
        }
        segs.push(seg);
    }
    if segs.is_empty() {
        return Err("Refused root output directory.".to_string());
    }

    // Must live inside approved virtual render roots (`/workspace/...` or `/roots/<n>/...`).
    if normalized.starts_with('/') {
        if segs[0] != "workspace" && segs[0] != "roots" {
            return Err(format!(
                "Render output \"{clean}\" lies outside approved render roots (/workspace or /roots)."
            ));
        }
        Ok(format!("/{}", segs.join("/")))
    } else {
        Ok(format!("/workspace/{}", segs.join("/")))
    }
}

fn parse_blender_log(log_text: &str) -> (Option<i64>, Option<i64>, Option<i64>, Option<String>) {
    let mut frame: Option<i64> = None;
    let mut sample_cur: Option<i64> = None;
    let mut sample_tot: Option<i64> = None;
    let mut saved: Option<String> = None;

    for line in log_text.lines().rev().take(128) {
        if frame.is_none() {
            if let Some(pos) = line.find("Fra:") {
                let digits: String = line[pos + 4..]
                    .chars()
                    .take_while(|c| c.is_ascii_digit() || *c == '-')
                    .collect();
                if let Ok(f) = digits.parse::<i64>() {
                    frame = Some(f);
                }
            }
        }
        if sample_cur.is_none() {
            if let Some(pos) = line.find("Sample ") {
                let rest = &line[pos + 7..];
                let token = rest.split_whitespace().next().unwrap_or("");
                if let Some((a, b)) = token.split_once('/') {
                    if let (Ok(c), Ok(t)) = (a.parse::<i64>(), b.parse::<i64>()) {
                        sample_cur = Some(c);
                        sample_tot = Some(t);
                    }
                }
            }
        }
        if saved.is_none() {
            if let Some(pos) = line.find("Saved: ") {
                saved = Some(line[pos + 7..].trim().trim_matches('\'').to_string());
            }
        }
        if frame.is_some() && sample_cur.is_some() && saved.is_some() {
            break;
        }
    }
    (frame, sample_cur, sample_tot, saved)
}

fn parse_ue5_cook_ubt_log(log_text: &str) -> String {
    let mut cooked: u64 = 0;
    let mut remaining: u64 = 0;
    let mut saw_cook = false;
    let mut warnings: u64 = 0;
    let mut errors: u64 = 0;
    let mut build_result = "running";
    let mut last_error: Option<String> = None;

    for line in log_text.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("error:") || lower.contains("error c") || lower.contains("error lnk") {
            errors += 1;
            last_error = Some(line.trim().chars().take(200).collect());
        } else if lower.contains("warning:") {
            warnings += 1;
        }

        if let Some(pos) = line.find("Cooked packages ") {
            let rest = &line[pos + "Cooked packages ".len()..];
            let c_digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(c) = c_digits.parse::<u64>() {
                cooked = c;
                saw_cook = true;
            }
            if let Some(rpos) = rest.find("Packages Remain ") {
                let r_digits: String = rest[rpos + "Packages Remain ".len()..]
                    .chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect();
                if let Ok(r) = r_digits.parse::<u64>() {
                    remaining = r;
                }
            }
        }

        if lower.contains("result: succeeded")
            || lower.contains("cook succeeded")
            || lower.contains("automationtool exiting with exitcode=0")
        {
            build_result = "succeeded";
        } else if lower.contains("result: failed")
            || lower.contains("cook failed")
            || lower.contains("build failed")
        {
            build_result = "failed";
        }
    }

    let total = cooked + remaining;
    let pct = if saw_cook && total > 0 {
        ((cooked as f64) / (total as f64) * 100.0).round()
    } else if build_result == "succeeded" {
        100.0
    } else {
        0.0
    };
    let last_err_json = last_error
        .as_deref()
        .map(json_escape)
        .unwrap_or_else(|| "null".to_string());
    format!(
        "{{\"tool\":\"ue5\",\"state\":{},\"cookedPackages\":{cooked},\"remainingPackages\":{remaining},\"progressPct\":{pct},\"warnings\":{warnings},\"errors\":{errors},\"lastError\":{last_err_json},\"outsideText\":true}}",
        json_escape(build_result)
    )
}

fn handle_render_progress(input: &JsonVal, settings: &JsonVal) {
    let target = input
        .get("tool")
        .and_then(JsonVal::as_str)
        .unwrap_or("blender")
        .trim()
        .to_ascii_lowercase();

    match target.as_str() {
        "ue5" | "unreal" | "ubt" | "cook" => {
            let log_path = input
                .get("logPath")
                .or_else(|| input.get("path"))
                .and_then(JsonVal::as_str)
                .or_else(|| settings.get("ue5LogPath").and_then(JsonVal::as_str))
                .unwrap_or("Saved/Logs/Cook.log")
                .trim();
            let safe = match validate_output_path(log_path) {
                Ok(p) => p,
                Err(e) => {
                    emit_err(&e);
                    return;
                }
            };
            let offset = input.get("offset").and_then(JsonVal::as_f64).map(|n| n as u64);
            let offset_part = offset
                .map(|o| format!(",\"offset\":{o}"))
                .unwrap_or_default();
            let frame = format!(
                "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_vfs_read\",\"id\":\"ue5-log-1\",\"path\":{},\"maxBytes\":131072{offset_part}}}",
                json_escape(&safe)
            );
            match host_call(&frame, "VFS") {
                Ok(resp) => {
                    let content = resp.get("content").and_then(JsonVal::as_str).unwrap_or("");
                    let summary = parse_ue5_cook_ubt_log(content);
                    emit_ok(&format!(
                        "{{\"ok\":true,\"source\":{},\"progress\":{summary},\"outsideText\":true}}",
                        json_escape(&format!("vfs:{safe}"))
                    ));
                }
                Err(e) => emit_err(&e),
            }
        }
        "comfyui" => {
            let host = input
                .get("host")
                .and_then(JsonVal::as_str)
                .unwrap_or("127.0.0.1")
                .trim();
            if !is_loopback_host(host) {
                emit_err(&format!(
                    "Refused non-loopback ComfyUI host \"{host}\". Only 127.0.0.1 / localhost / ::1 are permitted."
                ));
                return;
            }
            let port = input
                .get("port")
                .and_then(JsonVal::as_f64)
                .map(|n| n as u16)
                .filter(|&p| p > 0)
                .unwrap_or(8188);
            let queue_url = format!("http://{host}:{port}/queue");
            let hist_url = format!("http://{host}:{port}/history");
            let q_frame = format!(
                "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_http\",\"id\":\"comfy-queue\",\"method\":\"GET\",\"url\":{},\"timeoutMs\":3000}}",
                json_escape(&queue_url)
            );
            let q_resp = match host_call(&q_frame, "network") {
                Ok(v) => v,
                Err(e) => {
                    emit_err(&e);
                    return;
                }
            };
            let q_body = q_resp.get("body").and_then(JsonVal::as_str).unwrap_or("{}");
            let q_json = JsonParser::parse(q_body).unwrap_or(JsonVal::Null);
            let running = q_json
                .get("queue_running")
                .and_then(JsonVal::as_arr)
                .map(|a| a.len())
                .unwrap_or(0);
            let pending = q_json
                .get("queue_pending")
                .and_then(JsonVal::as_arr)
                .map(|a| a.len())
                .unwrap_or(0);

            let h_frame = format!(
                "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_http\",\"id\":\"comfy-hist\",\"method\":\"GET\",\"url\":{},\"timeoutMs\":3000}}",
                json_escape(&hist_url)
            );
            let completed = host_call(&h_frame, "network")
                .ok()
                .and_then(|r| r.get("body").and_then(JsonVal::as_str).map(str::to_string))
                .and_then(|b| JsonParser::parse(&b).ok())
                .and_then(|v| v.as_obj().map(|o| o.len()))
                .unwrap_or(0);

            let mut ws_messages = 0usize;
            if input.get("subscribeWs").and_then(JsonVal::as_bool).unwrap_or(false) {
                let ws_url = format!("ws://{host}:{port}/ws?clientId=astra-creative-v2");
                let ws_frame = format!(
                    "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_exchange\",\"id\":\"comfy-ws\",\"url\":{},\"sendMessages\":[],\"expectReplies\":1,\"timeoutMs\":1500}}",
                    json_escape(&ws_url)
                );
                if let Ok(ws_resp) = host_call(&ws_frame, "WebSocket") {
                    ws_messages = ws_resp
                        .get("messages")
                        .and_then(JsonVal::as_arr)
                        .map(|a| a.len())
                        .unwrap_or(0);
                }
            }

            let state = if running > 0 {
                "rendering"
            } else if pending > 0 {
                "queued"
            } else {
                "idle"
            };
            emit_ok(&format!(
                "{{\"ok\":true,\"tool\":\"comfyui\",\"state\":{},\"queueRunning\":{running},\"queuePending\":{pending},\"historyCompleted\":{completed},\"wsEvents\":{ws_messages},\"source\":{},\"outsideText\":true}}",
                json_escape(state),
                json_escape(&queue_url)
            ));
        }
        "obs" => {
            let host = input
                .get("host")
                .and_then(JsonVal::as_str)
                .unwrap_or("127.0.0.1")
                .trim();
            if !is_loopback_host(host) {
                emit_err(&format!(
                    "Refused non-loopback OBS WebSocket host \"{host}\". Only 127.0.0.1 / localhost / ::1 are permitted."
                ));
                return;
            }
            let port = input
                .get("port")
                .and_then(JsonVal::as_f64)
                .map(|n| n as u16)
                .filter(|&p| p > 0)
                .unwrap_or(4455);
            let ws_url = format!("ws://{host}:{port}");
            let identify = "{\"op\":1,\"d\":{\"rpcVersion\":1}}";
            let get_scene = "{\"op\":6,\"d\":{\"requestType\":\"GetCurrentProgramScene\",\"requestId\":\"astra-obs-scene\"}}";
            let ws_frame = format!(
                "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_exchange\",\"id\":\"obs-status-ws\",\"url\":{},\"sendMessages\":[{},{}],\"expectReplies\":2,\"timeoutMs\":3000}}",
                json_escape(&ws_url),
                json_escape(identify),
                json_escape(get_scene)
            );
            match host_call(&ws_frame, "WebSocket") {
                Ok(resp) => {
                    let msgs = resp
                        .get("messages")
                        .and_then(JsonVal::as_arr)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(JsonVal::as_str)
                                .map(json_escape)
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    emit_ok(&format!(
                        "{{\"ok\":true,\"tool\":\"obs\",\"protocol\":\"obs-ws-v5\",\"source\":{},\"messages\":[{}],\"outsideText\":true}}",
                        json_escape(&ws_url),
                        msgs.join(",")
                    ));
                }
                Err(e) => emit_err(&e),
            }
        }
        _ => {
            // Blender: loopback HTTP status OR RO VFS render log tail!
            if let Some(log_path) = input
                .get("logPath")
                .and_then(JsonVal::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let safe = match validate_output_path(log_path) {
                    Ok(p) => p,
                    Err(e) => {
                        emit_err(&e);
                        return;
                    }
                };
                let vfs_frame = format!(
                    "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_vfs_read\",\"id\":\"blender-log-1\",\"path\":{},\"maxBytes\":131072}}",
                    json_escape(&safe)
                );
                match host_call(&vfs_frame, "VFS") {
                    Ok(resp) => {
                        let content = resp.get("content").and_then(JsonVal::as_str).unwrap_or("");
                        let (frame_n, s_cur, s_tot, saved) = parse_blender_log(content);
                        let f_json = frame_n.map(|n| n.to_string()).unwrap_or_else(|| "null".to_string());
                        let sc_json = s_cur.map(|n| n.to_string()).unwrap_or_else(|| "null".to_string());
                        let st_json = s_tot.map(|n| n.to_string()).unwrap_or_else(|| "null".to_string());
                        let sv_json = saved.as_deref().map(json_escape).unwrap_or_else(|| "null".to_string());
                        emit_ok(&format!(
                            "{{\"ok\":true,\"tool\":\"blender\",\"source\":{},\"currentFrame\":{f_json},\"sampleCurrent\":{sc_json},\"sampleTotal\":{st_json},\"lastSaved\":{sv_json},\"outsideText\":true}}",
                            json_escape(&format!("vfs:{safe}"))
                        ));
                        return;
                    }
                    Err(e) => {
                        emit_err(&e);
                        return;
                    }
                }
            }

            let host = input
                .get("host")
                .and_then(JsonVal::as_str)
                .unwrap_or("127.0.0.1")
                .trim();
            if !is_loopback_host(host) {
                emit_err(&format!(
                    "Refused non-loopback Blender status host \"{host}\". Only 127.0.0.1 / localhost / ::1 are permitted."
                ));
                return;
            }
            let port = input
                .get("port")
                .and_then(JsonVal::as_f64)
                .map(|n| n as u16)
                .filter(|&p| p > 0)
                .unwrap_or(9878);
            let url = format!("http://{host}:{port}/status");
            let frame = format!(
                "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_http\",\"id\":\"blender-status\",\"method\":\"GET\",\"url\":{},\"timeoutMs\":3000}}",
                json_escape(&url)
            );
            match host_call(&frame, "network") {
                Ok(resp) => {
                    let status = resp.get("status").and_then(JsonVal::as_f64).unwrap_or(0.0) as u16;
                    let body = resp.get("body").and_then(JsonVal::as_str).unwrap_or("{}");
                    let parsed = JsonParser::parse(body).unwrap_or(JsonVal::Null);
                    let cur_frame = parsed
                        .get("currentFrame")
                        .and_then(JsonVal::as_f64)
                        .unwrap_or(0.0) as i64;
                    let tot_frames = parsed
                        .get("totalFrames")
                        .and_then(JsonVal::as_f64)
                        .unwrap_or(0.0) as i64;
                    let state = parsed
                        .get("state")
                        .and_then(JsonVal::as_str)
                        .unwrap_or("rendering");
                    emit_ok(&format!(
                        "{{\"ok\":true,\"tool\":\"blender\",\"httpStatus\":{status},\"state\":{},\"currentFrame\":{cur_frame},\"totalFrames\":{tot_frames},\"source\":{},\"outsideText\":true}}",
                        json_escape(state),
                        json_escape(&url)
                    ));
                }
                Err(e) => emit_err(&e),
            }
        }
    }
}

fn handle_queue_render(input: &JsonVal) {
    let output_dir_raw = input.get("outputDir").and_then(JsonVal::as_str).unwrap_or("");
    let safe_dir = match validate_output_path(output_dir_raw) {
        Ok(p) => p,
        Err(e) => {
            emit_err(&e);
            return;
        }
    };
    let tool = input
        .get("tool")
        .and_then(JsonVal::as_str)
        .unwrap_or("blender")
        .trim()
        .to_ascii_lowercase();
    let job_id: String = input
        .get("jobId")
        .and_then(JsonVal::as_str)
        .unwrap_or("render-job-1")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .take(48)
        .collect();
    let job_id = if job_id.is_empty() {
        "render-job-1".to_string()
    } else {
        job_id
    };
    let total_frames = input
        .get("totalFrames")
        .and_then(JsonVal::as_f64)
        .map(|n| (n.round() as i64).clamp(1, 100_000))
        .unwrap_or(1);

    // Optional live loopback submission to Blender/ComfyUI HTTP API when `endpointPort` is supplied.
    let mut submitted_http = false;
    let mut http_status: Option<u16> = None;
    if let Some(port) = input
        .get("port")
        .and_then(JsonVal::as_f64)
        .map(|n| n as u16)
        .filter(|&p| p > 0)
    {
        let host = input
            .get("host")
            .and_then(JsonVal::as_str)
            .unwrap_or("127.0.0.1")
            .trim();
        if !is_loopback_host(host) {
            emit_err(&format!(
                "Refused non-loopback render queue host \"{host}\". Only 127.0.0.1 / localhost / ::1 are permitted."
            ));
            return;
        }
        let path = if tool == "comfyui" { "/prompt" } else { "/render" };
        let url = format!("http://{host}:{port}{path}");
        let body = format!(
            "{{\"jobId\":{},\"tool\":{},\"outputDir\":{},\"totalFrames\":{total_frames}}}",
            json_escape(&job_id),
            json_escape(&tool),
            json_escape(&safe_dir)
        );
        let http_frame = format!(
            "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_http\",\"id\":\"queue-render-http\",\"method\":\"POST\",\"url\":{},\"headers\":{{\"content-type\":\"application/json\"}},\"body\":{},\"timeoutMs\":4000}}",
            json_escape(&url),
            json_escape(&body)
        );
        match host_call(&http_frame, "network") {
            Ok(resp) => {
                submitted_http = true;
                http_status = Some(resp.get("status").and_then(JsonVal::as_f64).unwrap_or(0.0) as u16);
            }
            Err(e) => {
                emit_err(&e);
                return;
            }
        }
    }

    // Persist structured job manifest via zero-preopen host-mediated VFS write (never raw --dir!).
    let job_file = format!("{safe_dir}/{job_id}.render-job.json");
    let job_doc = format!(
        "{{\"jobId\":{},\"tool\":{},\"outputDir\":{},\"totalFrames\":{total_frames},\"state\":\"queued\",\"submittedHttp\":{submitted_http}}}\n",
        json_escape(&job_id),
        json_escape(&tool),
        json_escape(&safe_dir)
    );
    let mkdir_frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_vfs_mkdir\",\"id\":\"queue-mkdir\",\"path\":{},\"recursive\":true}}",
        json_escape(&safe_dir)
    );
    let _ = host_call(&mkdir_frame, "VFS");
    let write_frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_vfs_write\",\"id\":\"queue-write\",\"path\":{},\"content\":{}}}",
        json_escape(&job_file),
        json_escape(&job_doc)
    );
    let vfs_written = host_call(&write_frame, "VFS").is_ok();
    let status_json = http_status
        .map(|s| s.to_string())
        .unwrap_or_else(|| "null".to_string());

    emit_ok(&format!(
        "{{\"ok\":true,\"jobId\":{},\"tool\":{},\"outputDir\":{},\"totalFrames\":{total_frames},\"state\":\"queued\",\"submittedHttp\":{submitted_http},\"httpStatus\":{status_json},\"jobManifestPath\":{},\"vfsPersisted\":{vfs_written}}}",
        json_escape(&job_id),
        json_escape(&tool),
        json_escape(&safe_dir),
        json_escape(&job_file)
    ));
}

fn handle_obs_scene_switch(input: &JsonVal) {
    if input.get("handsOff").and_then(JsonVal::as_bool).unwrap_or(false) {
        emit_err("Hands-off mode blocks creative.obs_scene_switch.");
        return;
    }
    let scene = input
        .get("sceneName")
        .and_then(JsonVal::as_str)
        .unwrap_or("")
        .trim();
    if scene.is_empty() || scene.len() > 120 || scene.bytes().any(|b| b < 0x20 || b == 0x7f) {
        emit_err("creative.obs_scene_switch requires a safe non-empty `sceneName` (1..=120 printable chars).");
        return;
    }
    let host = input
        .get("host")
        .and_then(JsonVal::as_str)
        .unwrap_or("127.0.0.1")
        .trim();
    if !is_loopback_host(host) {
        emit_err(&format!(
            "Refused non-loopback OBS WebSocket host \"{host}\". Only 127.0.0.1 / localhost / ::1 are permitted."
        ));
        return;
    }
    let port = input
        .get("port")
        .and_then(JsonVal::as_f64)
        .map(|n| n as u16)
        .filter(|&p| p > 0)
        .unwrap_or(4455);
    let ws_url = format!("ws://{host}:{port}");
    let identify = "{\"op\":1,\"d\":{\"rpcVersion\":1}}";
    let switch_req = format!(
        "{{\"op\":6,\"d\":{{\"requestType\":\"SetCurrentProgramScene\",\"requestId\":\"astra-obs-switch\",\"requestData\":{{\"sceneName\":{}}}}}}}",
        json_escape(scene)
    );
    let ws_frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_exchange\",\"id\":\"obs-switch-ws\",\"url\":{},\"sendMessages\":[{},{}],\"expectReplies\":2,\"timeoutMs\":3000}}",
        json_escape(&ws_url),
        json_escape(identify),
        json_escape(&switch_req)
    );
    match host_call(&ws_frame, "WebSocket") {
        Ok(resp) => {
            let replies = resp
                .get("messages")
                .and_then(JsonVal::as_arr)
                .map(|a| a.len())
                .unwrap_or(0);
            emit_ok(&format!(
                "{{\"ok\":true,\"tool\":\"obs\",\"action\":\"SetCurrentProgramScene\",\"sceneName\":{},\"approvalGated\":true,\"replies\":{replies}}}",
                json_escape(scene)
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn main() {
    let mut line = String::new();
    let n = io::stdin().lock().read_line(&mut line).unwrap_or(0);
    if n == 0 || line.trim().is_empty() {
        emit_err("Missing invocation payload on stdin.");
        return;
    }
    let root = match JsonParser::parse(line.trim()) {
        Ok(v) => v,
        Err(e) => {
            emit_err(&format!("Malformed invocation JSON: {e}"));
            return;
        }
    };
    let action = root
        .get("action")
        .and_then(JsonVal::as_str)
        .unwrap_or("plugin:creative.render_progress");
    let input = root.get("input").cloned().unwrap_or(JsonVal::Null);
    let settings = root
        .get("context")
        .and_then(|c| c.get("settings"))
        .cloned()
        .unwrap_or(JsonVal::Null);
    let bare = action.strip_prefix("plugin:").unwrap_or(action);

    match bare {
        "creative.validate_output_path" => {
            let raw = input.get("outputDir").and_then(JsonVal::as_str).unwrap_or("");
            match validate_output_path(raw) {
                Ok(resolved) => emit_ok(&format!(
                    "{{\"ok\":true,\"resolved\":{}}}",
                    json_escape(&resolved)
                )),
                Err(reason) => emit_ok(&format!(
                    "{{\"ok\":false,\"reason\":{}}}",
                    json_escape(&reason)
                )),
            }
        }
        "creative.render_progress" => handle_render_progress(&input, &settings),
        "creative.queue_render" => handle_queue_render(&input),
        "creative.obs_scene_switch" => handle_obs_scene_switch(&input),
        other => emit_err(&format!("Unknown creative-pipeline tool \"{other}\".")),
    }
}
