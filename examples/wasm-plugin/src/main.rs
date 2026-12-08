//! Astra Navi Desktop — Reference Cross-Platform WebAssembly Plugin Component.
//!
//! Compiles with zero external dependencies directly to a genuine WebAssembly Component Model
//! binary (`wasm32-wasip2`, runnable under Wasmtime 46+ in BOTH WASI 0.2 `-S p3=n` and
//! WASI 0.3 `-S p3=y -W component-model-async=y` modes):
//!   rustc --target wasm32-wasip2 -C opt-level=z -C strip=symbols -C lto=yes -C panic=abort \
//!     examples/wasm-plugin/src/main.rs -o examples/wasm-plugin/plugin.wasm
//!
//! Speaks Astra's `astra-wasm-v1` NDJSON stdio framing (aligned with `wit/astra-plugin.wit`),
//! exercising host-mediated RO VFS, sealed per-plugin KV, local-only LocalEmbedder, mediated
//! HTTP, mediated WebSocket, and deterministic fuel/memory/timeout limits.

use std::fs;
use std::io::{self, BufRead, Write};
use std::net::TcpStream;
use std::time::Duration;

#[allow(dead_code)]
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
            JsonVal::Num(n) => Some(*n),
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
            JsonVal::Arr(items) => Some(items.as_slice()),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.bytes.get(self.pos).copied()
    }

    fn parse_value(&mut self, depth: usize) -> Result<JsonVal, String> {
        if depth > 32 {
            return Err("JSON nesting depth exceeded".into());
        }
        match self.peek() {
            Some(b'{') => self.parse_object(depth + 1),
            Some(b'[') => self.parse_array(depth + 1),
            Some(b'"') => self.parse_string().map(JsonVal::Str),
            Some(b't') => self.expect_lit("true", JsonVal::Bool(true)),
            Some(b'f') => self.expect_lit("false", JsonVal::Bool(false)),
            Some(b'n') => self.expect_lit("null", JsonVal::Null),
            Some(b'-') | Some(b'0'..=b'9') => self.parse_number(),
            Some(c) => Err(format!("Unexpected character '{}' at {}", c as char, self.pos)),
            None => Err("Unexpected end of JSON input".into()),
        }
    }

    fn expect_lit(&mut self, lit: &str, val: JsonVal) -> Result<JsonVal, String> {
        self.skip_ws();
        let end = self.pos + lit.len();
        if end <= self.bytes.len() && &self.bytes[self.pos..end] == lit.as_bytes() {
            self.pos = end;
            Ok(val)
        } else {
            Err(format!("Expected '{}' at {}", lit, self.pos))
        }
    }

    fn parse_number(&mut self) -> Result<JsonVal, String> {
        self.skip_ws();
        let start = self.pos;
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'-' {
            self.pos += 1;
        }
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-' => self.pos += 1,
                _ => break,
            }
        }
        let slice = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "Invalid UTF-8 in number".to_string())?;
        let n = slice
            .parse::<f64>()
            .map_err(|_| format!("Invalid JSON number '{}'", slice))?;
        Ok(JsonVal::Num(n))
    }

    fn parse_string(&mut self) -> Result<String, String> {
        self.skip_ws();
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err("Expected '\"'".into());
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
                if self.pos >= self.bytes.len() {
                    return Err("Unterminated escape sequence".into());
                }
                let esc = self.bytes[self.pos];
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000c}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        if self.pos + 4 > self.bytes.len() {
                            return Err("Short \\u escape".into());
                        }
                        let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
                            .map_err(|_| "Invalid \\u hex".to_string())?;
                        self.pos += 4;
                        let code = u32::from_str_radix(hex, 16)
                            .map_err(|_| "Invalid \\u hex digits".to_string())?;
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                        }
                    }
                    other => out.push(other as char),
                }
            } else if b < 0x80 {
                out.push(b as char);
            } else {
                let start = self.pos - 1;
                let width = if b & 0xe0 == 0xc0 {
                    2
                } else if b & 0xf0 == 0xe0 {
                    3
                } else if b & 0xf8 == 0xf0 {
                    4
                } else {
                    return Err("Invalid UTF-8 lead byte".into());
                };
                if start + width > self.bytes.len() {
                    return Err("Truncated UTF-8 sequence".into());
                }
                let s = std::str::from_utf8(&self.bytes[start..start + width])
                    .map_err(|_| "Invalid UTF-8".to_string())?;
                out.push_str(s);
                self.pos = start + width;
            }
        }
        Err("Unterminated JSON string".into())
    }

    fn parse_array(&mut self, depth: usize) -> Result<JsonVal, String> {
        self.skip_ws();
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
                _ => return Err("Expected ',' or ']' in array".into()),
            }
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<JsonVal, String> {
        self.skip_ws();
        self.pos += 1;
        let mut entries = Vec::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonVal::Obj(entries));
        }
        loop {
            let key = self.parse_string()?;
            if self.peek() != Some(b':') {
                return Err("Expected ':' in object".into());
            }
            self.pos += 1;
            let val = self.parse_value(depth)?;
            entries.push((key, val));
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonVal::Obj(entries));
                }
                _ => return Err("Expected ',' or '}' in object".into()),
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
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_stringify(val: &JsonVal) -> String {
    match val {
        JsonVal::Null => "null".to_string(),
        JsonVal::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        JsonVal::Num(n) => {
            if n.is_finite() {
                if n.fract() == 0.0 && *n >= -9007199254740991.0 && *n <= 9007199254740991.0 {
                    format!("{}", *n as i64)
                } else {
                    format!("{}", n)
                }
            } else {
                "null".to_string()
            }
        }
        JsonVal::Str(s) => json_escape(s),
        JsonVal::Arr(items) => {
            let mut out = String::from("[");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&json_stringify(item));
            }
            out.push(']');
            out
        }
        JsonVal::Obj(entries) => {
            let mut out = String::from("{");
            for (i, (k, v)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&json_escape(k));
                out.push(':');
                out.push_str(&json_stringify(v));
            }
            out.push('}');
            out
        }
    }
}

fn emit_ok(result_json: &str) {
    println!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"result\",\"ok\":true,\"result\":{}}}",
        result_json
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

fn host_call(frame_json: &str, channel_label: &str) -> Result<JsonVal, String> {
    println!("{}", frame_json);
    let _ = io::stdout().flush();

    let mut resp_line = String::new();
    let n = io::stdin().lock().read_line(&mut resp_line).unwrap_or(0);
    if n == 0 || resp_line.trim().is_empty() {
        return Err(format!(
            "Plugin {} access denied: host closed broker channel.",
            channel_label
        ));
    }
    let parsed = JsonParser::new(resp_line.trim())
        .parse_value(0)
        .map_err(|e| format!("Malformed {} hostcall response: {}", channel_label, e))?;
    let ok = parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if !ok {
        let err = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Host refused hostcall.");
        return Err(err.to_string());
    }
    Ok(parsed)
}

fn resolve_guest_path(input: &JsonVal, default_rel: &str) -> String {
    let raw = input
        .get("path")
        .and_then(|v| v.as_str())
        .or_else(|| input.get("filePath").and_then(|v| v.as_str()))
        .unwrap_or(default_rel);
    if raw.starts_with('/') {
        raw.to_string()
    } else {
        format!("/workspace/{}", raw)
    }
}

fn handle_broker_http(input: &JsonVal) {
    let url = match input.get("url").and_then(|v| v.as_str()) {
        Some(u) if !u.is_empty() => u,
        _ => {
            emit_err("broker_http requires a non-empty 'url' input.");
            return;
        }
    };
    let method = input
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("GET");
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_http\",\"id\":\"req-1\",\"method\":{},\"url\":{}}}",
        json_escape(method),
        json_escape(url)
    );
    match host_call(&frame, "network") {
        Ok(parsed) => {
            let status = parsed.get("status").and_then(|v| v.as_f64()).unwrap_or(0.0) as u16;
            let body = parsed.get("body").and_then(|v| v.as_str()).unwrap_or("");
            emit_ok(&format!(
                "{{\"status\":{},\"body\":{},\"mediated\":true}}",
                status,
                json_escape(body)
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn handle_vfs_read(input: &JsonVal) {
    let path = input
        .get("path")
        .and_then(|v| v.as_str())
        .or_else(|| input.get("filePath").and_then(|v| v.as_str()))
        .unwrap_or("hello.txt");
    let mut extras = String::new();
    if let Some(off) = input.get("offset").and_then(|v| v.as_f64()) {
        extras.push_str(&format!(",\"offset\":{}", off as i64));
    }
    if let Some(max_b) = input.get("maxBytes").and_then(|v| v.as_f64()) {
        extras.push_str(&format!(",\"maxBytes\":{}", max_b as i64));
    }
    if let Some(enc) = input.get("encoding").and_then(|v| v.as_str()) {
        extras.push_str(&format!(",\"encoding\":{}", json_escape(enc)));
    }
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_vfs_read\",\"id\":\"vfs-1\",\"path\":{}{}}}",
        json_escape(path),
        extras
    );
    match host_call(&frame, "VFS") {
        Ok(parsed) => {
            let out_path = parsed.get("path").and_then(|v| v.as_str()).unwrap_or(path);
            let content = parsed.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let bytes_read = parsed.get("bytesRead").and_then(|v| v.as_f64()).unwrap_or(0.0) as u64;
            let size = parsed.get("size").and_then(|v| v.as_f64()).unwrap_or(0.0) as u64;
            let truncated = parsed.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false);
            let read_only = parsed.get("readOnly").and_then(|v| v.as_bool()).unwrap_or(true);
            emit_ok(&format!(
                "{{\"path\":{},\"content\":{},\"bytesRead\":{},\"size\":{},\"truncated\":{},\"readOnly\":{},\"mediated\":true}}",
                json_escape(out_path),
                json_escape(content),
                bytes_read,
                size,
                truncated,
                read_only
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn handle_vfs_list(input: &JsonVal) {
    let path = input.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let mut extras = String::new();
    if let Some(limit) = input.get("limit").and_then(|v| v.as_f64()) {
        extras.push_str(&format!(",\"limit\":{}", limit as i64));
    }
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_vfs_list\",\"id\":\"vfs-2\",\"path\":{}{}}}",
        json_escape(path),
        extras
    );
    match host_call(&frame, "VFS") {
        Ok(parsed) => {
            let out_path = parsed.get("path").and_then(|v| v.as_str()).unwrap_or("/workspace");
            let entries_json = parsed
                .get("entries")
                .map(json_stringify)
                .unwrap_or_else(|| "[]".to_string());
            let truncated = parsed.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false);
            let read_only = parsed.get("readOnly").and_then(|v| v.as_bool()).unwrap_or(true);
            emit_ok(&format!(
                "{{\"path\":{},\"entries\":{},\"truncated\":{},\"readOnly\":{},\"mediated\":true}}",
                json_escape(out_path),
                entries_json,
                truncated,
                read_only
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn handle_vfs_stat(input: &JsonVal) {
    let path = input.get("path").and_then(|v| v.as_str()).unwrap_or("hello.txt");
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_vfs_stat\",\"id\":\"vfs-3\",\"path\":{}}}",
        json_escape(path)
    );
    match host_call(&frame, "VFS") {
        Ok(parsed) => {
            let out_path = parsed.get("path").and_then(|v| v.as_str()).unwrap_or(path);
            let exists = parsed.get("exists").and_then(|v| v.as_bool()).unwrap_or(false);
            let entry_kind = parsed
                .get("entryKind")
                .map(json_stringify)
                .unwrap_or_else(|| "null".to_string());
            let size = parsed.get("size").and_then(|v| v.as_f64()).unwrap_or(0.0) as u64;
            let read_only = parsed.get("readOnly").and_then(|v| v.as_bool()).unwrap_or(true);
            emit_ok(&format!(
                "{{\"path\":{},\"exists\":{},\"entryKind\":{},\"size\":{},\"readOnly\":{},\"mediated\":true}}",
                json_escape(out_path),
                exists,
                entry_kind,
                size,
                read_only
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn handle_kv_set(input: &JsonVal) {
    let key = input.get("key").and_then(|v| v.as_str()).unwrap_or("");
    let value = input.get("value").and_then(|v| v.as_str()).unwrap_or("");
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_kv_set\",\"id\":\"kv-set-1\",\"key\":{},\"value\":{}}}",
        json_escape(key),
        json_escape(value)
    );
    match host_call(&frame, "KV") {
        Ok(parsed) => {
            let bytes_written = parsed
                .get("bytesWritten")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0) as u64;
            let key_count = parsed
                .get("keyCount")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0) as u64;
            let total_bytes = parsed
                .get("totalBytes")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0) as u64;
            emit_ok(&format!(
                "{{\"key\":{},\"bytesWritten\":{},\"keyCount\":{},\"totalBytes\":{},\"sealed\":true}}",
                json_escape(key),
                bytes_written,
                key_count,
                total_bytes
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn handle_kv_get(input: &JsonVal) {
    let key = input.get("key").and_then(|v| v.as_str()).unwrap_or("");
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_kv_get\",\"id\":\"kv-get-1\",\"key\":{}}}",
        json_escape(key)
    );
    match host_call(&frame, "KV") {
        Ok(parsed) => {
            let found = parsed.get("found").and_then(|v| v.as_bool()).unwrap_or(false);
            let value_json = parsed
                .get("value")
                .map(json_stringify)
                .unwrap_or_else(|| "null".to_string());
            emit_ok(&format!(
                "{{\"key\":{},\"found\":{},\"value\":{}}}",
                json_escape(key),
                found,
                value_json
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn handle_kv_delete(input: &JsonVal) {
    let key = input.get("key").and_then(|v| v.as_str()).unwrap_or("");
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_kv_delete\",\"id\":\"kv-del-1\",\"key\":{}}}",
        json_escape(key)
    );
    match host_call(&frame, "KV") {
        Ok(parsed) => {
            let deleted = parsed.get("deleted").and_then(|v| v.as_bool()).unwrap_or(false);
            let key_count = parsed
                .get("keyCount")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0) as u64;
            let total_bytes = parsed
                .get("totalBytes")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0) as u64;
            emit_ok(&format!(
                "{{\"key\":{},\"deleted\":{},\"keyCount\":{},\"totalBytes\":{}}}",
                json_escape(key),
                deleted,
                key_count,
                total_bytes
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn handle_kv_list(input: &JsonVal) {
    let prefix = input.get("prefix").and_then(|v| v.as_str()).unwrap_or("");
    let mut extras = String::new();
    if let Some(limit) = input.get("limit").and_then(|v| v.as_f64()) {
        extras.push_str(&format!(",\"limit\":{}", limit as i64));
    }
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_kv_list\",\"id\":\"kv-list-1\",\"prefix\":{}{}}}",
        json_escape(prefix),
        extras
    );
    match host_call(&frame, "KV") {
        Ok(parsed) => {
            let keys_json = parsed
                .get("keys")
                .map(json_stringify)
                .unwrap_or_else(|| "[]".to_string());
            let total_keys = parsed
                .get("totalKeys")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0) as u64;
            let total_bytes = parsed
                .get("totalBytes")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0) as u64;
            let truncated = parsed.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false);
            emit_ok(&format!(
                "{{\"keys\":{},\"totalKeys\":{},\"totalBytes\":{},\"truncated\":{}}}",
                keys_json, total_keys, total_bytes, truncated
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn handle_embed(input: &JsonVal) {
    let texts_json = if let Some(arr) = input.get("texts") {
        json_stringify(arr)
    } else if let Some(single) = input.get("text").and_then(|v| v.as_str()) {
        format!("[{}]", json_escape(single))
    } else {
        "[]".to_string()
    };
    let embed_kind = input
        .get("embedKind")
        .or_else(|| input.get("kind"))
        .and_then(|v| v.as_str())
        .unwrap_or("passage");
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_embed\",\"id\":\"embed-1\",\"texts\":{},\"embedKind\":{}}}",
        texts_json,
        json_escape(embed_kind)
    );
    match host_call(&frame, "embed") {
        Ok(parsed) => {
            let dimensions = parsed
                .get("dimensions")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0) as u64;
            let vectors_json = parsed
                .get("vectors")
                .map(json_stringify)
                .unwrap_or_else(|| "[]".to_string());
            emit_ok(&format!(
                "{{\"dimensions\":{},\"vectors\":{},\"localOnly\":true}}",
                dimensions, vectors_json
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn handle_ws_exchange(input: &JsonVal) {
    let url = match input.get("url").and_then(|v| v.as_str()) {
        Some(u) if !u.is_empty() => u,
        _ => {
            emit_err("ws_exchange requires a non-empty 'url' input.");
            return;
        }
    };
    let msgs_json = if let Some(arr) = input.get("sendMessages").or_else(|| input.get("messages")) {
        json_stringify(arr)
    } else if let Some(single) = input.get("message").and_then(|v| v.as_str()) {
        format!("[{}]", json_escape(single))
    } else {
        "[]".to_string()
    };
    let mut extras = String::new();
    if let Some(expect_n) = input.get("expectReplies").and_then(|v| v.as_f64()) {
        extras.push_str(&format!(",\"expectReplies\":{}", expect_n as i64));
    }
    if let Some(t_ms) = input.get("timeoutMs").and_then(|v| v.as_f64()) {
        extras.push_str(&format!(",\"timeoutMs\":{}", t_ms as i64));
    }
    if let Some(protos) = input.get("protocols").filter(|v| v.as_arr().is_some()) {
        extras.push_str(&format!(",\"protocols\":{}", json_stringify(protos)));
    }
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_exchange\",\"id\":\"ws-ex-1\",\"url\":{},\"sendMessages\":{}{}}}",
        json_escape(url),
        msgs_json,
        extras
    );
    match host_call(&frame, "WebSocket") {
        Ok(parsed) => {
            let messages_json = parsed
                .get("messages")
                .map(json_stringify)
                .unwrap_or_else(|| "[]".to_string());
            let closed_cleanly = parsed
                .get("closedCleanly")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let proto = parsed
                .get("protocolSelected")
                .map(json_stringify)
                .unwrap_or_else(|| "null".to_string());
            emit_ok(&format!(
                "{{\"protocolSelected\":{},\"messages\":{},\"closedCleanly\":{},\"mediated\":true}}",
                proto, messages_json, closed_cleanly
            ));
        }
        Err(e) => emit_err(&e),
    }
}

fn handle_ws_session(input: &JsonVal) {
    let url = match input.get("url").and_then(|v| v.as_str()) {
        Some(u) if !u.is_empty() => u,
        _ => {
            emit_err("ws_session requires a non-empty 'url' input.");
            return;
        }
    };
    let open_frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_open\",\"id\":\"ws-open-1\",\"url\":{}}}",
        json_escape(url)
    );
    let opened = match host_call(&open_frame, "WebSocket") {
        Ok(v) => v,
        Err(e) => {
            emit_err(&e);
            return;
        }
    };
    let session_id = opened
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let mut second_open_blocked = false;
    let mut second_open_error = String::new();
    if input
        .get("attemptSecondOpen")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        let second_frame = format!(
            "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_open\",\"id\":\"ws-open-2\",\"url\":{}}}",
            json_escape(url)
        );
        if let Err(err) = host_call(&second_frame, "WebSocket") {
            second_open_blocked = true;
            second_open_error = err;
        }
    }

    let send_msg = input
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("ping");
    let send_frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_send\",\"id\":\"ws-send-1\",\"sessionId\":{},\"message\":{}}}",
        json_escape(&session_id),
        json_escape(send_msg)
    );
    if let Err(e) = host_call(&send_frame, "WebSocket") {
        let _ = host_call(
            &format!(
                "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_close\",\"id\":\"ws-close-err\",\"sessionId\":{}}}",
                json_escape(&session_id)
            ),
            "WebSocket",
        );
        emit_err(&e);
        return;
    }

    let recv_frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_recv\",\"id\":\"ws-recv-1\",\"sessionId\":{}}}",
        json_escape(&session_id)
    );
    let received = match host_call(&recv_frame, "WebSocket") {
        Ok(v) => v
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("")
            .to_string(),
        Err(e) => {
            let _ = host_call(
                &format!(
                    "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_close\",\"id\":\"ws-close-err2\",\"sessionId\":{}}}",
                    json_escape(&session_id)
                ),
                "WebSocket",
            );
            emit_err(&e);
            return;
        }
    };

    let close_frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_ws_close\",\"id\":\"ws-close-1\",\"sessionId\":{}}}",
        json_escape(&session_id)
    );
    let _ = host_call(&close_frame, "WebSocket");

    emit_ok(&format!(
        "{{\"sessionId\":{},\"received\":{},\"secondOpenBlocked\":{},\"secondOpenError\":{},\"mediated\":true}}",
        json_escape(&session_id),
        json_escape(&received),
        second_open_blocked,
        json_escape(&second_open_error)
    ));
}

fn main() {
    let mut line = String::new();
    if io::stdin().lock().read_line(&mut line).unwrap_or(0) == 0 {
        emit_err("Empty stdin invoke frame.");
        return;
    }
    let frame = match JsonParser::new(line.trim()).parse_value(0) {
        Ok(v) => v,
        Err(e) => {
            emit_err(&format!("Invalid invoke JSON: {}", e));
            return;
        }
    };

    let action = frame
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("plugin:wasm_demo.echo");
    let empty_obj = JsonVal::Obj(Vec::new());
    let input = frame.get("input").unwrap_or(&empty_obj);
    let context = frame.get("context").unwrap_or(&empty_obj);

    match action {
        "plugin:wasm_demo.echo" | "run" => {
            let msg = input
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("hello from wasi");
            let a = input.get("a").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let b = input.get("b").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let env_count = std::env::vars().count();
            let secret_echo = input
                .get("secretEcho")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let setting_label = context
                .get("settings")
                .and_then(|s| s.get("label"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let wasi_target = context
                .get("capabilities")
                .and_then(|c| c.get("wasiTarget"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let memory_cap_bytes = context
                .get("capabilities")
                .and_then(|c| c.get("memoryCapBytes"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0) as u64;
            emit_ok(&format!(
                "{{\"runtime\":\"wasm\",\"echo\":{},\"sum\":{},\"envVarCount\":{},\"settingLabel\":{},\"secretEcho\":{},\"wasiTarget\":{},\"memoryCapBytes\":{}}}",
                json_escape(msg),
                a + b,
                env_count,
                json_escape(setting_label),
                json_escape(secret_echo),
                json_escape(wasi_target),
                memory_cap_bytes
            ));
        }
        "plugin:wasm_demo.read_file" => {
            let path = resolve_guest_path(input, "hello.txt");
            match fs::read_to_string(&path) {
                Ok(content) => emit_ok(&format!(
                    "{{\"path\":{},\"bytes\":{},\"content\":{}}}",
                    json_escape(&path),
                    content.len(),
                    json_escape(&content)
                )),
                Err(e) => emit_err(&format!("Failed to read '{}': {}", path, e)),
            }
        }
        "plugin:wasm_demo.write_file" => {
            let path = resolve_guest_path(input, "attempt.txt");
            let content = input
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("wasm-write-payload");
            match fs::write(&path, content) {
                Ok(()) => emit_ok(&format!(
                    "{{\"wrote\":true,\"path\":{},\"bytes\":{}}}",
                    json_escape(&path),
                    content.len()
                )),
                Err(e) => emit_err(&format!("Write denied for '{}': {}", path, e)),
            }
        }
        "plugin:wasm_demo.escape_read" => {
            let target = input
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("/etc/passwd");
            match fs::read_to_string(target) {
                Ok(content) => emit_ok(&format!(
                    "{{\"escaped\":true,\"path\":{},\"bytes\":{}}}",
                    json_escape(target),
                    content.len()
                )),
                Err(e) => emit_err(&format!("Blocked file read '{}': {}", target, e)),
            }
        }
        "plugin:wasm_demo.vfs_read" => handle_vfs_read(input),
        "plugin:wasm_demo.vfs_list" => handle_vfs_list(input),
        "plugin:wasm_demo.vfs_stat" => handle_vfs_stat(input),
        "plugin:wasm_demo.kv_set" => handle_kv_set(input),
        "plugin:wasm_demo.kv_get" => handle_kv_get(input),
        "plugin:wasm_demo.kv_delete" => handle_kv_delete(input),
        "plugin:wasm_demo.kv_list" => handle_kv_list(input),
        "plugin:wasm_demo.embed" => handle_embed(input),
        "plugin:wasm_demo.ws_exchange" => handle_ws_exchange(input),
        "plugin:wasm_demo.ws_session" => handle_ws_session(input),
        "plugin:wasm_demo.raw_network" | "plugin:wasm_demo.raw_tcp" => {
            let addr = input
                .get("addr")
                .and_then(|v| v.as_str())
                .unwrap_or("127.0.0.1:80");
            match TcpStream::connect(addr) {
                Ok(_) => emit_ok(&format!(
                    "{{\"connected\":true,\"addr\":{}}}",
                    json_escape(addr)
                )),
                Err(e) => emit_err(&format!("Raw network denied for '{}': {}", addr, e)),
            }
        }
        "plugin:wasm_demo.broker_http" => {
            handle_broker_http(input);
        }
        "plugin:wasm_demo.infinite_loop" | "plugin:wasm_demo.spin_forever" => {
            let mut acc: u64 = 0;
            loop {
                acc = acc.wrapping_add(1);
                std::hint::black_box(acc);
            }
        }
        "plugin:wasm_demo.memory_bomb" | "plugin:wasm_demo.oom" => {
            let mut chunks: Vec<Vec<u8>> = Vec::new();
            loop {
                chunks.push(vec![0x5au8; 4 * 1024 * 1024]);
                std::hint::black_box(&chunks);
            }
        }
        "plugin:wasm_demo.sleep_timeout" | "plugin:wasm_demo.sleep" => {
            let ms = input
                .get("sleepMs")
                .and_then(|v| v.as_f64())
                .unwrap_or(10_000.0) as u64;
            std::thread::sleep(Duration::from_millis(ms));
            emit_ok("{\"slept\":true}");
        }
        other => {
            emit_err(&format!("Unknown WASM plugin action '{}'", other));
        }
    }
}
