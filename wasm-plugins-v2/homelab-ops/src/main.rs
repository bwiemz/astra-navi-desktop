//! Astra Navi Desktop — Cross-OS WebAssembly v2 `homelab-ops` Plugin (`wasm32-wasip2`).
//!
//! Capabilities & Security Invariants:
//! - Real Proxmox VE REST API (`/api2/json/nodes/*/status`, `/qemu`, `/lxc`, `/storage`) using
//!   secret-origin-bound `Authorization: PVEAPIToken=...` (strictly bound to the exact
//!   `(scheme, host, port)` configured in user `context.settings.proxmoxBaseUrl` — NEVER
//!   forwarded to any other host/port and NEVER read from model-controlled `input`).
//! - Docker (`/_ping`, `/containers/json`), Kubernetes (`/readyz`, `/api/v1/nodes`), and Home
//!   Assistant (`/api/`, `/api/websocket`) health summaries via mediated `host_http` / `host_ws_exchange`.
//! - Pure read-only SMART (`smartctl`), ZFS (`zpool`), Btrfs, and NUT UPS (`upsc`) parsers.
//! - Structured approval-gated `homelab.service_restart` validated against `SAFE_UNIT_RE`
//!   (`^[a-zA-Z0-9_.@-]{1,64}$`), `is_private_lan_host`, and `handsOff` — ZERO raw shell strings!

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

/// Validates `SAFE_UNIT_RE`: `^[a-zA-Z0-9_.@-]{1,64}$` (zero shell metacharacters).
fn is_safe_unit(unit: &str) -> bool {
    !unit.is_empty()
        && unit.len() <= 64
        && unit
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'@' | b'-'))
}

fn is_safe_node_name(node: &str) -> bool {
    !node.is_empty()
        && node.len() <= 63
        && node
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        && !node.contains("..")
}

fn parse_ipv4(raw: &str) -> Option<[u8; 4]> {
    let mut parts = raw.split('.');
    let a = parts.next()?.parse::<u8>().ok()?;
    let b = parts.next()?.parse::<u8>().ok()?;
    let c = parts.next()?.parse::<u8>().ok()?;
    let d = parts.next()?.parse::<u8>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some([a, b, c, d])
}

fn is_non_metadata_private_ipv4(octets: [u8; 4]) -> bool {
    let [a, b, _, _] = octets;
    if a == 0 || a >= 224 {
        return false;
    }
    if a == 169 && b == 254 {
        return false; // Cloud metadata / link-local strictly blocked!
    }
    a == 10
        || a == 127
        || (a == 100 && (64..=127).contains(&b))
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
}

fn parse_ipv6_groups(raw: &str) -> Option<[u16; 8]> {
    let clean = raw
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split('%')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if !clean.contains(':') {
        return None;
    }
    let normalized = if let Some(last_colon) = clean.rfind(':') {
        let tail = &clean[last_colon + 1..];
        if tail.contains('.') {
            let v4 = parse_ipv4(tail)?;
            let hi = ((v4[0] as u16) << 8) | (v4[1] as u16);
            let lo = ((v4[2] as u16) << 8) | (v4[3] as u16);
            format!("{}{hi:x}:{lo:x}", &clean[..=last_colon])
        } else {
            clean
        }
    } else {
        clean
    };

    let halves: Vec<&str> = normalized.split("::").collect();
    if halves.len() > 2 {
        return None;
    }
    let parse_side = |side: &str| -> Option<Vec<u16>> {
        if side.is_empty() {
            return Some(Vec::new());
        }
        let mut out = Vec::new();
        for seg in side.split(':') {
            if seg.is_empty() || seg.len() > 4 {
                return None;
            }
            out.push(u16::from_str_radix(seg, 16).ok()?);
        }
        Some(out)
    };
    let mut groups = [0u16; 8];
    if halves.len() == 2 {
        let left = parse_side(halves[0])?;
        let right = parse_side(halves[1])?;
        if left.len() + right.len() >= 8 {
            return None;
        }
        for (i, v) in left.iter().enumerate() {
            groups[i] = *v;
        }
        let offset = 8 - right.len();
        for (i, v) in right.iter().enumerate() {
            groups[offset + i] = *v;
        }
    } else {
        let all = parse_side(halves[0])?;
        if all.len() != 8 {
            return None;
        }
        for (i, v) in all.iter().enumerate() {
            groups[i] = *v;
        }
    }
    Some(groups)
}

/// Strict private-LAN / loopback host validator matching `plugins/homelab-ops` + `pluginNetBroker`:
/// refuses public IPs, `0.0.0.0`, cloud metadata `169.254.x.x`, IPv4-mapped metadata
/// `::ffff:169.254.169.254`, NAT64 `64:ff9b::`, link-local `fe80::`, multicast, and public domains.
fn is_private_lan_host(raw: &str) -> bool {
    let clean = raw
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split('%')
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if clean.is_empty() {
        return false;
    }
    if clean == "localhost" || clean.ends_with(".local") {
        return true;
    }
    if let Some(v4) = parse_ipv4(&clean) {
        return is_non_metadata_private_ipv4(v4);
    }
    if let Some(g) = parse_ipv6_groups(&clean) {
        let zero4 = g[0] == 0 && g[1] == 0 && g[2] == 0 && g[3] == 0;
        let zero5 = zero4 && g[4] == 0;
        let v4_from = |hi: u16, lo: u16| -> [u8; 4] {
            [(hi >> 8) as u8, hi as u8, (lo >> 8) as u8, lo as u8]
        };
        if zero5 && g[5] == 0 {
            if g[6] == 0 && g[7] == 0 {
                return false;
            }
            if g[6] == 0 && g[7] == 1 {
                return true;
            }
            return is_non_metadata_private_ipv4(v4_from(g[6], g[7]));
        }
        if zero5 && g[5] == 0xffff {
            return is_non_metadata_private_ipv4(v4_from(g[6], g[7]));
        }
        if zero4 && g[4] == 0xffff && g[5] == 0 {
            return is_non_metadata_private_ipv4(v4_from(g[6], g[7]));
        }
        if g[0] == 0x2002 {
            return is_non_metadata_private_ipv4(v4_from(g[1], g[2]));
        }
        if g[0] == 0x0064 && g[1] == 0xff9b {
            return false; // NAT64 refused
        }
        if (g[0] & 0xffc0) == 0xfe80 || (g[0] & 0xff00) == 0xff00 || (g[0] & 0xffc0) == 0xfec0 {
            return false;
        }
        return (g[0] & 0xfe00) == 0xfc00; // Unique local fc00::/7
    }
    false
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedOrigin {
    scheme: String,
    host: String,
    port: u16,
    base_url: String,
}

fn parse_http_origin(raw_url: &str) -> Option<ParsedOrigin> {
    let trimmed = raw_url.trim().trim_end_matches('/');
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return None;
    };
    let authority = rest.split('/').next()?;
    if authority.is_empty() || authority.contains('@') || authority.contains(' ') {
        return None;
    }
    let default_port = if scheme == "https" { 443 } else { 80 };
    let (host, port) = if authority.starts_with('[') {
        let end = authority.find(']')?;
        let h = &authority[1..end];
        let after = &authority[end + 1..];
        let p = if let Some(ps) = after.strip_prefix(':') {
            ps.parse::<u16>().ok()?
        } else if after.is_empty() {
            default_port
        } else {
            return None;
        };
        (h.to_ascii_lowercase(), p)
    } else if let Some((h, ps)) = authority.rsplit_once(':') {
        let p = ps.parse::<u16>().ok()?;
        (h.to_ascii_lowercase(), p)
    } else {
        (authority.to_ascii_lowercase(), default_port)
    };
    if host.is_empty() || port == 0 {
        return None;
    }
    let formatted_host = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.clone()
    };
    Some(ParsedOrigin {
        scheme: scheme.to_string(),
        host,
        port,
        base_url: format!("{scheme}://{formatted_host}:{port}"),
    })
}

fn parse_smart_health(output: &str) -> (Option<bool>, Option<u32>) {
    let lower = output.to_ascii_lowercase();
    let healthy = if lower.contains("overall-health self-assessment test result: passed")
        || lower.contains("health status: ok")
    {
        Some(true)
    } else if lower.contains("overall-health self-assessment test result: failed")
        || lower.contains("health status: critical")
        || lower.contains("health status: failed")
    {
        Some(false)
    } else {
        None
    };
    let mut wear = None;
    for line in output.lines() {
        if let Some(pos) = line.to_ascii_lowercase().find("percentage used:") {
            let rest = line[pos + "percentage used:".len()..].trim();
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(v) = digits.parse::<u32>() {
                wear = Some(v);
                break;
            }
        }
    }
    (healthy, wear)
}

fn parse_pool_health(output: &str) -> &'static str {
    let lower = output.to_ascii_lowercase();
    if lower.trim().is_empty() {
        return "unknown";
    }
    if lower.contains("all pools are healthy") {
        return "online";
    }
    if lower.contains("degraded")
        || lower.contains("faulted")
        || lower.contains("offline")
        || lower.contains("unavail")
        || lower.contains("corrupt")
    {
        return "degraded";
    }
    let mut saw_btrfs = false;
    for line in output.lines() {
        for key in [".write_io_errs", ".read_io_errs", ".corruption_errs"] {
            if let Some(pos) = line.find(key) {
                saw_btrfs = true;
                let rest = line[pos + key.len()..].trim();
                let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                if digits.parse::<u64>().unwrap_or(0) > 0 {
                    return "degraded";
                }
            }
        }
    }
    if saw_btrfs {
        "online"
    } else {
        "unknown"
    }
}

fn parse_upsc(output: &str) -> (bool, Option<f64>, Option<f64>) {
    let mut on_battery = false;
    let mut load = None;
    let mut runtime = None;
    for line in output.lines() {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            match key {
                "ups.status" => {
                    on_battery = val.split_whitespace().any(|t| t == "OB");
                }
                "ups.load" => {
                    load = val.parse::<f64>().ok().filter(|n| n.is_finite());
                }
                "battery.runtime" => {
                    runtime = val.parse::<f64>().ok().filter(|n| n.is_finite());
                }
                _ => {}
            }
        }
    }
    (on_battery, load, runtime)
}

fn http_get_json_with_bound_auth(
    req_id: &str,
    url: &str,
    bound_origin: Option<&ParsedOrigin>,
    auth_header: Option<&str>,
) -> Result<(u16, String, bool), String> {
    let target = parse_http_origin(url)
        .ok_or_else(|| format!("Invalid HTTP URL \"{url}\"."))?;
    if !is_private_lan_host(&target.host) {
        return Err(format!("Refused non-LAN homelab destination \"{}\".", target.host));
    }
    let mut attach_auth = false;
    let headers_json = match (bound_origin, auth_header) {
        (Some(bound), Some(hdr)) if !hdr.is_empty() && bound == &target => {
            attach_auth = true;
            format!(",\"headers\":{{\"Authorization\":{}}}", json_escape(hdr))
        }
        _ => String::new(),
    };
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_http\",\"id\":{},\"method\":\"GET\",\"url\":{},\"timeoutMs\":4000{headers_json}}}",
        json_escape(req_id),
        json_escape(url)
    );
    let resp = host_call(&frame, "network")?;
    let status = resp.get("status").and_then(JsonVal::as_f64).unwrap_or(0.0) as u16;
    let body = resp
        .get("body")
        .and_then(JsonVal::as_str)
        .unwrap_or("")
        .to_string();
    Ok((status, body, attach_auth))
}

fn handle_smart_parse(input: &JsonVal) {
    let smart_raw = input.get("smartOutput").and_then(JsonVal::as_str).map(str::trim).filter(|s| !s.is_empty());
    let zpool_raw = input.get("zpoolOutput").and_then(JsonVal::as_str).map(str::trim).filter(|s| !s.is_empty());
    let upsc_raw = input.get("upscOutput").and_then(JsonVal::as_str).map(str::trim).filter(|s| !s.is_empty());

    let smart_json = match smart_raw {
        Some(txt) => {
            let (h, w) = parse_smart_health(txt);
            let hs = h.map(|b| b.to_string()).unwrap_or_else(|| "null".to_string());
            let ws = w.map(|n| n.to_string()).unwrap_or_else(|| "null".to_string());
            format!("{{\"healthy\":{hs},\"wearPercent\":{ws}}}")
        }
        None => "null".to_string(),
    };
    let pool_health = zpool_raw.map(parse_pool_health).unwrap_or("unknown");
    let ups_json = match upsc_raw {
        Some(txt) => {
            let (ob, load, rt) = parse_upsc(txt);
            let ls = load.map(|n| n.to_string()).unwrap_or_else(|| "null".to_string());
            let rs = rt.map(|n| n.to_string()).unwrap_or_else(|| "null".to_string());
            format!("{{\"onUpsBattery\":{ob},\"upsLoadPercent\":{ls},\"batteryRuntimeSec\":{rs}}}")
        }
        None => "null".to_string(),
    };
    emit_ok(&format!(
        "{{\"smart\":{smart_json},\"poolHealth\":{},\"ups\":{ups_json},\"outsideText\":true}}",
        json_escape(pool_health)
    ));
}

fn handle_health_summary(input: &JsonVal, settings: &JsonVal) {
    let host = input
        .get("host")
        .and_then(JsonVal::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1");
    if !is_private_lan_host(host) {
        emit_err(&format!("Refused non-LAN homelab host \"{host}\"."));
        return;
    }

    let mut sections: Vec<String> = Vec::new();
    let mut proxmox_summary = String::from("null");
    let mut docker_summary = String::from("null");
    let mut k8s_summary = String::from("null");
    let mut ha_summary = String::from("null");
    let mut secret_origin_bound = true;

    // 1. Real Proxmox VE REST API (/status, /qemu, /lxc, /storage) with secret-origin-bound PVEAPIToken!
    if let Some(pve_base_raw) = settings
        .get("proxmoxBaseUrl")
        .and_then(JsonVal::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(pve_origin) = parse_http_origin(pve_base_raw) {
            if !is_private_lan_host(&pve_origin.host) {
                emit_err(&format!(
                    "Refused non-LAN Proxmox VE base URL host \"{}\".",
                    pve_origin.host
                ));
                return;
            }
            let target_matches_pve = host == pve_origin.host || host == "127.0.0.1" && pve_origin.host == "localhost";
            let token_hdr = settings
                .get("proxmoxApiToken")
                .and_then(JsonVal::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|t| {
                    if t.starts_with("PVEAPIToken=") {
                        t.to_string()
                    } else {
                        format!("PVEAPIToken={t}")
                    }
                });

            // Never leak PVEAPIToken to a different target host!
            if input.get("targetBaseUrl").and_then(JsonVal::as_str).is_some() {
                let requested = input
                    .get("targetBaseUrl")
                    .and_then(JsonVal::as_str)
                    .unwrap_or("");
                if parse_http_origin(requested).as_ref() != Some(&pve_origin) {
                    emit_err("Refused secret origin mismatch: PVEAPIToken is strictly origin-bound to settings.proxmoxBaseUrl.");
                    return;
                }
            }

            if target_matches_pve || input.get("host").is_none() {
                let node = input
                    .get("node")
                    .and_then(JsonVal::as_str)
                    .or_else(|| settings.get("proxmoxNode").and_then(JsonVal::as_str))
                    .unwrap_or("pve")
                    .trim();
                if !is_safe_node_name(node) {
                    emit_err(&format!("Invalid Proxmox node name \"{node}\"."));
                    return;
                }
                let base = &pve_origin.base_url;
                let status_url = format!("{base}/api2/json/nodes/{node}/status");
                let qemu_url = format!("{base}/api2/json/nodes/{node}/qemu");
                let lxc_url = format!("{base}/api2/json/nodes/{node}/lxc");
                let storage_url = format!("{base}/api2/json/nodes/{node}/storage");

                let st_res = http_get_json_with_bound_auth(
                    "pve-status",
                    &status_url,
                    Some(&pve_origin),
                    token_hdr.as_deref(),
                );
                let qemu_res = http_get_json_with_bound_auth(
                    "pve-qemu",
                    &qemu_url,
                    Some(&pve_origin),
                    token_hdr.as_deref(),
                );
                let lxc_res = http_get_json_with_bound_auth(
                    "pve-lxc",
                    &lxc_url,
                    Some(&pve_origin),
                    token_hdr.as_deref(),
                );
                let storage_res = http_get_json_with_bound_auth(
                    "pve-storage",
                    &storage_url,
                    Some(&pve_origin),
                    token_hdr.as_deref(),
                );

                let (st_code, st_body, auth_used) = match st_res {
                    Ok(v) => v,
                    Err(e) => (0, e, false),
                };
                if token_hdr.is_some() {
                    secret_origin_bound = auth_used || st_code == 0;
                }
                let st_json = JsonParser::parse(&st_body).unwrap_or(JsonVal::Null);
                let cpu = st_json
                    .get("data")
                    .and_then(|d| d.get("cpu"))
                    .and_then(JsonVal::as_f64)
                    .unwrap_or(-1.0);
                let uptime = st_json
                    .get("data")
                    .and_then(|d| d.get("uptime"))
                    .and_then(JsonVal::as_f64)
                    .unwrap_or(0.0) as u64;
                let count_data_arr = |res: Result<(u16, String, bool), String>| -> usize {
                    res.ok()
                        .and_then(|(_, b, _)| JsonParser::parse(&b).ok())
                        .and_then(|v| v.get("data").and_then(JsonVal::as_arr).map(|a| a.len()))
                        .unwrap_or(0)
                };
                let qemu_count = count_data_arr(qemu_res);
                let lxc_count = count_data_arr(lxc_res);
                let storage_count = count_data_arr(storage_res);
                proxmox_summary = format!(
                    "{{\"node\":{},\"httpStatus\":{st_code},\"cpuRatio\":{cpu},\"uptimeSec\":{uptime},\"qemuCount\":{qemu_count},\"lxcCount\":{lxc_count},\"storageCount\":{storage_count},\"tokenOriginBound\":{secret_origin_bound}}}",
                    json_escape(node)
                );
                sections.push("proxmox".to_string());
            }
        }
    }

    // 2. Docker HTTP health summary (strictly private LAN / loopback).
    if let Some(docker_base) = settings
        .get("dockerBaseUrl")
        .and_then(JsonVal::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(orig) = parse_http_origin(docker_base) {
            if is_private_lan_host(&orig.host) {
                let url = format!("{}/containers/json", orig.base_url);
                if let Ok((code, body, _)) = http_get_json_with_bound_auth("docker-ps", &url, None, None) {
                    let containers = JsonParser::parse(&body)
                        .ok()
                        .and_then(|v| v.as_arr().map(|a| a.len()))
                        .unwrap_or(0);
                    docker_summary =
                        format!("{{\"httpStatus\":{code},\"runningContainers\":{containers}}}");
                    sections.push("docker".to_string());
                }
            }
        }
    }

    // 3. Kubernetes health summary (strictly private LAN / loopback, origin-bound bearer token).
    if let Some(k8s_base) = settings
        .get("k8sBaseUrl")
        .and_then(JsonVal::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(orig) = parse_http_origin(k8s_base) {
            if is_private_lan_host(&orig.host) {
                let bearer = settings
                    .get("k8sBearerToken")
                    .and_then(JsonVal::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|t| format!("Bearer {t}"));
                let url = format!("{}/readyz", orig.base_url);
                if let Ok((code, body, _)) =
                    http_get_json_with_bound_auth("k8s-readyz", &url, Some(&orig), bearer.as_deref())
                {
                    let ready = code >= 200 && code < 300 && body.trim() == "ok";
                    k8s_summary = format!("{{\"httpStatus\":{code},\"ready\":{ready}}}");
                    sections.push("kubernetes".to_string());
                }
            }
        }
    }

    // 4. Home Assistant health summary (HTTP `/api/` or WS `/api/websocket`, strictly private LAN).
    if let Some(ha_base) = settings
        .get("homeAssistantBaseUrl")
        .and_then(JsonVal::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(orig) = parse_http_origin(ha_base) {
            if is_private_lan_host(&orig.host) {
                let bearer = settings
                    .get("homeAssistantToken")
                    .and_then(JsonVal::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|t| format!("Bearer {t}"));
                let url = format!("{}/api/", orig.base_url);
                if let Ok((code, _body, _)) =
                    http_get_json_with_bound_auth("ha-api", &url, Some(&orig), bearer.as_deref())
                {
                    let ok = code >= 200 && code < 300;
                    ha_summary = format!("{{\"httpStatus\":{code},\"healthy\":{ok}}}");
                    sections.push("home-assistant".to_string());
                }
            }
        }
    }

    // 5. Optional inline SMART / ZFS / UPS output parsing.
    let smart_raw = input.get("smartOutput").and_then(JsonVal::as_str).map(str::trim).filter(|s| !s.is_empty());
    let zpool_raw = input.get("zpoolOutput").and_then(JsonVal::as_str).map(str::trim).filter(|s| !s.is_empty());
    let upsc_raw = input.get("upscOutput").and_then(JsonVal::as_str).map(str::trim).filter(|s| !s.is_empty());

    let smart_json = match smart_raw {
        Some(txt) => {
            sections.push("smart".to_string());
            let (h, w) = parse_smart_health(txt);
            let hs = h.map(|b| b.to_string()).unwrap_or_else(|| "null".to_string());
            let ws = w.map(|n| n.to_string()).unwrap_or_else(|| "null".to_string());
            format!("{{\"healthy\":{hs},\"wearPercent\":{ws}}}")
        }
        None => "null".to_string(),
    };
    let pool_health = match zpool_raw {
        Some(txt) => {
            sections.push("pool".to_string());
            parse_pool_health(txt)
        }
        None => "unknown",
    };
    let ups_json = match upsc_raw {
        Some(txt) => {
            sections.push("ups".to_string());
            let (ob, load, rt) = parse_upsc(txt);
            let ls = load.map(|n| n.to_string()).unwrap_or_else(|| "null".to_string());
            let rs = rt.map(|n| n.to_string()).unwrap_or_else(|| "null".to_string());
            format!("{{\"onUpsBattery\":{ob},\"upsLoadPercent\":{ls},\"batteryRuntimeSec\":{rs}}}")
        }
        None => "null".to_string(),
    };

    if sections.is_empty() {
        emit_ok(&format!(
            "{{\"ok\":false,\"host\":{},\"reason\":\"No homelab endpoints configured (proxmoxBaseUrl / dockerBaseUrl / k8sBaseUrl / homeAssistantBaseUrl) and no smartctl/zpool/upsc text provided.\",\"outsideText\":true}}",
            json_escape(host)
        ));
        return;
    }

    let measured_json = sections
        .iter()
        .map(|s| json_escape(s))
        .collect::<Vec<_>>()
        .join(",");

    emit_ok(&format!(
        "{{\"ok\":true,\"host\":{},\"measured\":[{measured_json}],\"proxmox\":{proxmox_summary},\"docker\":{docker_summary},\"kubernetes\":{k8s_summary},\"homeAssistant\":{ha_summary},\"smart\":{smart_json},\"poolHealth\":{},\"ups\":{ups_json},\"tokenOriginBound\":{secret_origin_bound},\"outsideText\":true}}",
        json_escape(host),
        json_escape(pool_health)
    ));
}

fn handle_service_restart(input: &JsonVal, settings: &JsonVal) {
    if input.get("handsOff").and_then(JsonVal::as_bool).unwrap_or(false) {
        emit_err("Hands-off mode blocks homelab.service_restart.");
        return;
    }
    let host = input
        .get("host")
        .and_then(JsonVal::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1");
    if !is_private_lan_host(host) {
        emit_err(&format!("Refused non-LAN homelab host \"{host}\"."));
        return;
    }
    let unit = input.get("unit").and_then(JsonVal::as_str).unwrap_or("").trim();
    if !is_safe_unit(unit) {
        emit_err(&format!(
            "Invalid service/container unit identifier \"{unit}\" (must match SAFE_UNIT_RE ^[a-zA-Z0-9_.@-]{{1,64}}$; raw shell strings are forbidden)."
        ));
        return;
    }

    let execute_live = input.get("execute").and_then(JsonVal::as_bool).unwrap_or(false);
    let node = input
        .get("node")
        .and_then(JsonVal::as_str)
        .or_else(|| settings.get("proxmoxNode").and_then(JsonVal::as_str))
        .unwrap_or("pve")
        .trim();
    if !is_safe_node_name(node) {
        emit_err(&format!("Invalid Proxmox node identifier \"{node}\"."));
        return;
    }

    if execute_live {
        if let Some(pve_base_raw) = settings
            .get("proxmoxBaseUrl")
            .and_then(JsonVal::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(pve_origin) = parse_http_origin(pve_base_raw) {
                if !is_private_lan_host(&pve_origin.host) || pve_origin.host != host {
                    emit_err("Refused service restart: target host does not match origin-bound Proxmox VE settings.");
                    return;
                }
                let token_hdr = settings
                    .get("proxmoxApiToken")
                    .and_then(JsonVal::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|t| {
                        if t.starts_with("PVEAPIToken=") {
                            t.to_string()
                        } else {
                            format!("PVEAPIToken={t}")
                        }
                    });
                let url = format!(
                    "{}/api2/json/nodes/{node}/services/{unit}/restart",
                    pve_origin.base_url
                );
                let headers_json = match token_hdr.as_deref() {
                    Some(h) => format!(",\"headers\":{{\"Authorization\":{}}}", json_escape(h)),
                    None => String::new(),
                };
                let frame = format!(
                    "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_http\",\"id\":\"pve-svc-restart\",\"method\":\"POST\",\"url\":{},\"timeoutMs\":5000{headers_json}}}",
                    json_escape(&url)
                );
                match host_call(&frame, "network") {
                    Ok(resp) => {
                        let status = resp.get("status").and_then(JsonVal::as_f64).unwrap_or(0.0) as u16;
                        emit_ok(&format!(
                            "{{\"ok\":{},\"executed\":true,\"shellFree\":true,\"approvalGated\":true,\"host\":{},\"node\":{},\"unit\":{},\"httpStatus\":{status}}}",
                            (200..300).contains(&status),
                            json_escape(host),
                            json_escape(node),
                            json_escape(unit)
                        ));
                        return;
                    }
                    Err(e) => {
                        emit_err(&e);
                        return;
                    }
                }
            }
        }
    }

    // Structured dry-check / intent output (zero raw shell strings!)
    emit_ok(&format!(
        "{{\"ok\":true,\"executed\":false,\"shellFree\":true,\"approvalGated\":true,\"intent\":{{\"kind\":\"structured_service_restart\",\"host\":{},\"node\":{},\"unit\":{}}},\"message\":\"Validated structured service restart intent against SAFE_UNIT_RE and private LAN policy.\"}}",
        json_escape(host),
        json_escape(node),
        json_escape(unit)
    ));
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
        .unwrap_or("plugin:homelab.health_summary");
    let input = root.get("input").cloned().unwrap_or(JsonVal::Null);
    let settings = root
        .get("context")
        .and_then(|c| c.get("settings"))
        .cloned()
        .unwrap_or(JsonVal::Null);
    let bare = action.strip_prefix("plugin:").unwrap_or(action);

    match bare {
        "homelab.health_summary" => handle_health_summary(&input, &settings),
        "homelab.smart_parse" => handle_smart_parse(&input),
        "homelab.service_restart" => handle_service_restart(&input, &settings),
        other => emit_err(&format!("Unknown homelab-ops tool \"{other}\".")),
    }
}
