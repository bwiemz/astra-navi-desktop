//! Astra Navi Desktop — Cross-OS WebAssembly v2 `lan-game-copilot` Plugin (`wasm32-wasip2`).
//!
//! Anti-Cheat Safe invariants (hard-enforced in BOTH guest and host):
//! - ZERO process memory reads (`zeroMemoryReads: true`)
//! - ZERO DLL injection or code hooks (`zeroDllInjection: true`)
//! - ZERO HID/keyboard/mouse synthesis (`zeroHidSynthesis: true`)
//! - Cross-OS read-only VFS (`host_vfs_read`, zero `--dir` preopens) for Elite Dangerous
//!   (`Status.json` & `Journal.*.log`), RimWorld, Factorio, Minecraft, CS2/Dota 2 GSI, Sim-racing.
//! - Host-mediated loopback-only HTTP (`host_http`) for War Thunder (`127.0.0.1:8111`) and
//!   official local GSI endpoints (`127.0.0.1` / `localhost` / `::1` only).
//! - Sealed per-plugin `kv` (`host_kv_get|set|delete|list`, AES-256-GCM at rest) for persistent
//!   co-op match timers (`game.match_timer`) and bounded HUD overlay notes (`game.overlay_note`).

mod policy_core;

use std::io::{self, BufRead, Write};
use std::time::{SystemTime, UNIX_EPOCH};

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
        let n = s.parse::<f64>().map_err(|_| format!("bad number {s}"))?;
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
                        let hex = self
                            .bytes
                            .get(self.pos..self.pos + 4)
                            .ok_or("short \\u")?;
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

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_loopback_host(host: &str) -> bool {
    let clean = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if clean == "localhost" || clean == "::1" {
        return true;
    }
    let mut parts = clean.split('.');
    if let (Some(a), Some(b), Some(c), Some(d), None) = (
        parts.next().and_then(|s| s.parse::<u8>().ok()),
        parts.next().and_then(|s| s.parse::<u8>().ok()),
        parts.next().and_then(|s| s.parse::<u8>().ok()),
        parts.next().and_then(|s| s.parse::<u8>().ok()),
        parts.next(),
    ) {
        return policy_core::is_loopback_ipv4_octets(a, b, c, d);
    }
    false
}

fn is_safe_vfs_path(path: &str) -> bool {
    if !policy_core::is_safe_vfs_path_bytes(path.as_bytes()) {
        return false;
    }
    if !policy_core::anti_cheat_capabilities_allowed(false, false, false) {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    for forbidden in [".ssh", ".gnupg", ".aws", ".git", ".env", "id_rsa", "id_ed25519", ".pem", ".key"]
    {
        if lower.contains(forbidden) {
            return false;
        }
    }
    true
}

fn normalize_game(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "war-thunder" | "warthunder" | "wt" => Some("war-thunder"),
        "rimworld" => Some("rimworld"),
        "minecraft" => Some("minecraft"),
        "factorio" => Some("factorio"),
        "elite-dangerous" | "elite" | "ed" => Some("elite-dangerous"),
        "cs2" | "counter-strike-2" | "csgo" => Some("cs2"),
        "dota2" | "dota" | "dota-2" => Some("dota2"),
        "sim-racing" | "simracing" | "racing" => Some("sim-racing"),
        _ => None,
    }
}

fn safety_boundary_json(read_only: bool, transport: &str) -> String {
    format!(
        "{{\"antiCheatSafe\":true,\"readOnly\":{read_only},\"zeroMemoryReads\":true,\"zeroDllInjection\":true,\"zeroHidSynthesis\":true,\"transport\":{}}}",
        json_escape(transport)
    )
}

fn parse_war_thunder(state_body: &str, ind_body: Option<&str>) -> (String, String, bool, &'static str) {
    let st = JsonParser::parse(state_body).unwrap_or(JsonVal::Null);
    let ind = ind_body.and_then(|b| JsonParser::parse(b).ok());
    let valid = st.get("valid").and_then(JsonVal::as_bool).unwrap_or(false);
    let ias = st.get("IAS, km/h").and_then(JsonVal::as_f64).unwrap_or(0.0);
    let tas = st.get("TAS, km/h").and_then(JsonVal::as_f64).unwrap_or(0.0);
    let alt = st.get("H, m").and_then(JsonVal::as_f64).unwrap_or(0.0);
    let throttle = st.get("throttle 1, %").and_then(JsonVal::as_f64).unwrap_or(0.0);
    let vehicle = ind
        .as_ref()
        .and_then(|v| v.get("type"))
        .and_then(JsonVal::as_str)
        .unwrap_or("unknown");
    let in_combat = valid && throttle >= 95.0;
    let reason = if in_combat {
        "war-thunder-high-energy"
    } else if valid {
        "war-thunder-cruise"
    } else {
        "war-thunder-hangar"
    };
    let summary = format!(
        "War Thunder ({vehicle}): valid={valid}, IAS={ias:.0} km/h, alt={alt:.0}m, throttle={throttle:.0}%"
    );
    let metrics = format!(
        "{{\"valid\":{valid},\"vehicle\":{},\"iasKmh\":{ias},\"tasKmh\":{tas},\"altitudeM\":{alt},\"throttlePct\":{throttle}}}",
        json_escape(vehicle)
    );
    (summary, metrics, in_combat, reason)
}

fn parse_elite_dangerous_status(raw: &str) -> (String, String, bool, &'static str) {
    let val = JsonParser::parse(raw).unwrap_or(JsonVal::Null);
    let flags = val.get("Flags").and_then(JsonVal::as_f64).unwrap_or(0.0) as u64;
    let docked = (flags & 0x01) != 0;
    let landed = (flags & 0x02) != 0;
    let hardpoints = (flags & 0x40) != 0;
    let supercruise = (flags & 0x10) != 0;
    let in_danger = (flags & 0x0040_0000) != 0;
    let low_fuel = (flags & 0x0008_0000) != 0;
    let fuel_main = val
        .get("Fuel")
        .and_then(|f| f.get("FuelMain"))
        .and_then(JsonVal::as_f64)
        .unwrap_or(0.0);
    let in_combat = in_danger || (hardpoints && !docked && !landed);
    let reason = if in_danger {
        "elite-in-danger"
    } else if in_combat {
        "elite-hardpoints-deployed"
    } else if docked {
        "elite-docked"
    } else {
        "elite-cruise"
    };
    let summary = format!(
        "Elite Dangerous Status: docked={docked}, supercruise={supercruise}, inDanger={in_danger}, fuelMain={fuel_main:.1}t"
    );
    let metrics = format!(
        "{{\"flags\":{flags},\"docked\":{docked},\"landed\":{landed},\"supercruise\":{supercruise},\"hardpoints\":{hardpoints},\"inDanger\":{in_danger},\"lowFuel\":{low_fuel},\"fuelMain\":{fuel_main}}}"
    );
    (summary, metrics, in_combat, reason)
}

fn parse_elite_dangerous_journal(raw: &str) -> (String, String, bool, &'static str) {
    let mut system = String::from("unknown");
    let mut last_event = String::from("none");
    let mut under_attack = false;
    let mut event_count: u64 = 0;

    for line in raw.lines().rev().take(64) {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(obj) = JsonParser::parse(trimmed) {
            event_count += 1;
            if let Some(ev) = obj.get("event").and_then(JsonVal::as_str) {
                if last_event == "none" {
                    last_event = ev.to_string();
                }
                if matches!(ev, "UnderAttack" | "HullDamage" | "Interdicted") {
                    under_attack = true;
                }
            }
            if system == "unknown" {
                if let Some(sys) = obj.get("StarSystem").and_then(JsonVal::as_str) {
                    system = sys.to_string();
                }
            }
        }
    }
    let reason = if under_attack {
        "elite-journal-under-attack"
    } else {
        "elite-journal-calm"
    };
    let summary = format!(
        "Elite Dangerous Journal: system={system}, lastEvent={last_event}, eventsParsed={event_count}, underAttack={under_attack}"
    );
    let metrics = format!(
        "{{\"starSystem\":{},\"lastEvent\":{},\"eventsParsed\":{event_count},\"underAttack\":{under_attack}}}",
        json_escape(&system),
        json_escape(&last_event)
    );
    (summary, metrics, under_attack, reason)
}

fn parse_generic_game_json(game: &str, raw: &str) -> (String, String, bool, &'static str) {
    if game == "minecraft" && !raw.trim_start().starts_with('{') {
        let lines: Vec<&str> = raw.lines().rev().take(30).collect();
        let low_hp = lines.iter().any(|l| {
            let lo = l.to_ascii_lowercase();
            lo.contains("was slain") || lo.contains("fell from") || lo.contains("health: low")
        });
        let summary = format!("Minecraft log tail: {} recent lines inspected", lines.len());
        let metrics = format!("{{\"recentLines\":{},\"combatSignal\":{low_hp}}}", lines.len());
        return (
            summary,
            metrics,
            low_hp,
            if low_hp { "minecraft-combat-log" } else { "minecraft-calm" },
        );
    }

    let val = JsonParser::parse(raw).unwrap_or(JsonVal::Null);
    match game {
        "rimworld" => {
            let colonists = val.get("colonists").and_then(JsonVal::as_f64).unwrap_or(0.0);
            let raid = val
                .get("raidActive")
                .or_else(|| val.get("raid"))
                .and_then(JsonVal::as_bool)
                .unwrap_or(false);
            let wealth = val.get("wealth").and_then(JsonVal::as_f64).unwrap_or(0.0);
            (
                format!("RimWorld: colonists={colonists:.0}, raidActive={raid}, wealth={wealth:.0}"),
                format!("{{\"colonists\":{colonists},\"raidActive\":{raid},\"wealth\":{wealth}}}"),
                raid,
                if raid { "rimworld-raid" } else { "rimworld-calm" },
            )
        }
        "factorio" => {
            let alerts = val.get("alerts").and_then(JsonVal::as_f64).unwrap_or(0.0);
            let ups = val.get("ups").and_then(JsonVal::as_f64).unwrap_or(60.0);
            let rocket = val.get("rocketProgress").and_then(JsonVal::as_f64).unwrap_or(0.0);
            let in_combat = alerts > 0.0;
            (
                format!("Factorio: alerts={alerts:.0}, UPS={ups:.1}, rocket={rocket:.0}%"),
                format!("{{\"alerts\":{alerts},\"ups\":{ups},\"rocketProgress\":{rocket}}}"),
                in_combat,
                if in_combat { "factorio-alerts" } else { "factorio-calm" },
            )
        }
        "minecraft" => {
            let health = val.get("health").and_then(JsonVal::as_f64).unwrap_or(20.0);
            let food = val.get("food").and_then(JsonVal::as_f64).unwrap_or(20.0);
            let dim = val
                .get("dimension")
                .and_then(JsonVal::as_str)
                .unwrap_or("overworld");
            let in_combat = health > 0.0 && health <= 10.0;
            (
                format!("Minecraft ({dim}): health={health:.1}/20, food={food:.1}/20"),
                format!(
                    "{{\"health\":{health},\"food\":{food},\"dimension\":{}}}",
                    json_escape(dim)
                ),
                in_combat,
                if in_combat { "minecraft-low-health" } else { "minecraft-calm" },
            )
        }
        "cs2" => {
            let phase = val
                .get("round")
                .and_then(|r| r.get("phase"))
                .and_then(JsonVal::as_str)
                .unwrap_or("unknown");
            let hp = val
                .get("player")
                .and_then(|p| p.get("state"))
                .and_then(|s| s.get("health"))
                .and_then(JsonVal::as_f64)
                .unwrap_or(100.0);
            let in_combat = phase == "live" && hp > 0.0;
            (
                format!("CS2 GSI: roundPhase={phase}, health={hp:.0}"),
                format!("{{\"roundPhase\":{},\"health\":{hp}}}", json_escape(phase)),
                in_combat,
                if in_combat { "cs2-live-round" } else { "cs2-freeze-or-menu" },
            )
        }
        "dota2" => {
            let alive = val
                .get("hero")
                .and_then(|h| h.get("alive"))
                .and_then(JsonVal::as_bool)
                .unwrap_or(true);
            let hp_pct = val
                .get("hero")
                .and_then(|h| h.get("health_percent"))
                .and_then(JsonVal::as_f64)
                .unwrap_or(100.0);
            let in_combat = alive && hp_pct < 65.0;
            (
                format!("Dota 2 GSI: alive={alive}, healthPct={hp_pct:.0}%"),
                format!("{{\"alive\":{alive},\"healthPercent\":{hp_pct}}}"),
                in_combat,
                if in_combat { "dota2-skirmish" } else { "dota2-calm" },
            )
        }
        _ => {
            let speed = val.get("speedKmh").and_then(JsonVal::as_f64).unwrap_or(0.0);
            let lap = val.get("lap").and_then(JsonVal::as_f64).unwrap_or(0.0);
            let in_combat = speed >= 80.0;
            (
                format!("Sim-racing: speed={speed:.0} km/h, lap={lap:.0}"),
                format!("{{\"speedKmh\":{speed},\"lap\":{lap}}}"),
                in_combat,
                if in_combat { "sim-racing-on-track" } else { "sim-racing-pits" },
            )
        }
    }
}

fn handle_official_telemetry(input: &JsonVal) {
    let raw_game = input.get("game").and_then(JsonVal::as_str).unwrap_or("");
    let Some(game) = normalize_game(raw_game) else {
        emit_err(&format!(
            "Unsupported official telemetry game \"{raw_game}\". Supported anti-cheat-safe bridges: war-thunder, rimworld, minecraft, factorio, elite-dangerous, cs2, dota2, sim-racing."
        ));
        return;
    };

    let file_path = input.get("filePath").and_then(JsonVal::as_str).unwrap_or("").trim();
    if !file_path.is_empty() {
        if game == "war-thunder" {
            emit_err("War Thunder uses its official read-only localhost HTTP API (http://127.0.0.1:8111), not file reads.");
            return;
        }
        if !is_safe_vfs_path(file_path) {
            emit_err(&format!("Refused unsafe or sensitive telemetry VFS path \"{file_path}\"."));
            return;
        }
        let vfs_frame = format!(
            "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_vfs_read\",\"id\":\"game-vfs-1\",\"path\":{},\"maxBytes\":131072}}",
            json_escape(file_path)
        );
        let resp = match host_call(&vfs_frame, "VFS") {
            Ok(v) => v,
            Err(e) => {
                emit_err(&e);
                return;
            }
        };
        let content = resp.get("content").and_then(JsonVal::as_str).unwrap_or("");
        let (summary, metrics, in_combat, combat_reason) = if game == "elite-dangerous" {
            if file_path.to_ascii_lowercase().ends_with(".log") {
                parse_elite_dangerous_journal(content)
            } else {
                parse_elite_dangerous_status(content)
            }
        } else {
            parse_generic_game_json(game, content)
        };
        emit_ok(&format!(
            "{{\"game\":{},\"source\":{},\"summary\":{},\"metrics\":{metrics},\"combatState\":{{\"inCombat\":{in_combat},\"reason\":{}}},\"readOnly\":true,\"outsideText\":true,\"safetyBoundary\":{}}}",
            json_escape(game),
            json_escape(&format!("vfs:{file_path}")),
            json_escape(&summary),
            json_escape(combat_reason),
            safety_boundary_json(true, "host-vfs-readonly")
        ));
        return;
    }

    if game == "elite-dangerous" {
        emit_err("Elite Dangerous uses cross-OS read-only VFS Status.json or Journal.*.log files (pass filePath inside an approved folder).");
        return;
    }

    let host = input
        .get("host")
        .and_then(JsonVal::as_str)
        .unwrap_or("127.0.0.1")
        .trim();
    if !is_loopback_host(host) {
        emit_err(&format!(
            "Refused non-loopback official game telemetry host \"{host}\". Only 127.0.0.1 / localhost / ::1 are permitted."
        ));
        return;
    }
    let url_host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };

    if game == "war-thunder" {
        let port = input
            .get("port")
            .and_then(JsonVal::as_f64)
            .map(|p| p as u16)
            .filter(|&p| p > 0)
            .unwrap_or(8111);
        let state_url = format!("http://{url_host}:{port}/state");
        let state_frame = format!(
            "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_http\",\"id\":\"wt-state\",\"method\":\"GET\",\"url\":{},\"timeoutMs\":2500}}",
            json_escape(&state_url)
        );
        let state_res = match host_call(&state_frame, "network") {
            Ok(v) => v,
            Err(e) => {
                emit_err(&e);
                return;
            }
        };
        let state_body = state_res.get("body").and_then(JsonVal::as_str).unwrap_or("{}");

        let ind_url = format!("http://{url_host}:{port}/indicators");
        let ind_frame = format!(
            "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_http\",\"id\":\"wt-ind\",\"method\":\"GET\",\"url\":{},\"timeoutMs\":2000}}",
            json_escape(&ind_url)
        );
        let ind_body = host_call(&ind_frame, "network")
            .ok()
            .and_then(|v| v.get("body").and_then(JsonVal::as_str).map(str::to_string));

        let (summary, metrics, in_combat, combat_reason) =
            parse_war_thunder(state_body, ind_body.as_deref());
        emit_ok(&format!(
            "{{\"game\":\"war-thunder\",\"source\":{},\"summary\":{},\"metrics\":{metrics},\"combatState\":{{\"inCombat\":{in_combat},\"reason\":{}}},\"readOnly\":true,\"outsideText\":true,\"safetyBoundary\":{}}}",
            json_escape(&state_url),
            json_escape(&summary),
            json_escape(combat_reason),
            safety_boundary_json(true, "host-http-loopback")
        ));
        return;
    }

    let default_port: u16 = match game {
        "rimworld" => 8112,
        "minecraft" => 8113,
        "factorio" => 8114,
        "cs2" | "dota2" => 47826,
        _ => 47827,
    };
    let port = input
        .get("port")
        .and_then(JsonVal::as_f64)
        .map(|p| p as u16)
        .filter(|&p| p > 0)
        .unwrap_or(default_port);
    let ep = input
        .get("endpointPath")
        .and_then(JsonVal::as_str)
        .unwrap_or("/status.json")
        .trim();
    if !ep.starts_with('/') || ep.contains("..") || ep.contains("://") {
        emit_err(&format!("Invalid telemetry endpointPath \"{ep}\"."));
        return;
    }
    let url = format!("http://{url_host}:{port}{ep}");
    let frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_http\",\"id\":\"game-http-1\",\"method\":\"GET\",\"url\":{},\"timeoutMs\":2500}}",
        json_escape(&url)
    );
    let res = match host_call(&frame, "network") {
        Ok(v) => v,
        Err(e) => {
            emit_err(&e);
            return;
        }
    };
    let body = res.get("body").and_then(JsonVal::as_str).unwrap_or("{}");
    let (summary, metrics, in_combat, combat_reason) = parse_generic_game_json(game, body);
    emit_ok(&format!(
        "{{\"game\":{},\"source\":{},\"summary\":{},\"metrics\":{metrics},\"combatState\":{{\"inCombat\":{in_combat},\"reason\":{}}},\"readOnly\":true,\"outsideText\":true,\"safetyBoundary\":{}}}",
        json_escape(game),
        json_escape(&url),
        json_escape(&summary),
        json_escape(combat_reason),
        safety_boundary_json(true, "host-http-loopback")
    ));
}

fn sanitize_timer_label(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(40)
        .collect();
    if clean.is_empty() {
        "objective".to_string()
    } else {
        clean
    }
}

fn handle_match_timer(input: &JsonVal) {
    let label = sanitize_timer_label(
        input
            .get("label")
            .and_then(JsonVal::as_str)
            .unwrap_or("objective"),
    );
    let action = input
        .get("action")
        .and_then(JsonVal::as_str)
        .unwrap_or("read")
        .trim();
    let kv_key = format!("timer:{label}");
    let current_ms = input
        .get("nowMs")
        .and_then(JsonVal::as_f64)
        .map(|v| v as u64)
        .unwrap_or_else(now_ms);

    match action {
        "start" => {
            let duration_sec = input
                .get("durationSec")
                .and_then(JsonVal::as_f64)
                .map(|n| (n.round() as i64).clamp(5, 86_400) as u64)
                .unwrap_or(180);
            let value_json = format!(
                "{{\"label\":{},\"startedAtMs\":{current_ms},\"durationSec\":{duration_sec}}}",
                json_escape(&label)
            );
            let set_frame = format!(
                "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_kv_set\",\"id\":\"kv-timer-set\",\"key\":{},\"value\":{}}}",
                json_escape(&kv_key),
                json_escape(&value_json)
            );
            match host_call(&set_frame, "KV") {
                Ok(_) => emit_ok(&format!(
                    "{{\"label\":{},\"durationSec\":{duration_sec},\"remainingSec\":{duration_sec},\"status\":\"running\",\"persisted\":true,\"sealed\":true,\"safetyBoundary\":{}}}",
                    json_escape(&label),
                    safety_boundary_json(false, "host-kv-sealed")
                )),
                Err(e) => emit_err(&e),
            }
        }
        "clear" | "delete" => {
            let del_frame = format!(
                "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_kv_delete\",\"id\":\"kv-timer-del\",\"key\":{}}}",
                json_escape(&kv_key)
            );
            match host_call(&del_frame, "KV") {
                Ok(resp) => {
                    let deleted = resp.get("deleted").and_then(JsonVal::as_bool).unwrap_or(false);
                    emit_ok(&format!(
                        "{{\"label\":{},\"deleted\":{deleted},\"status\":\"cleared\",\"safetyBoundary\":{}}}",
                        json_escape(&label),
                        safety_boundary_json(false, "host-kv-sealed")
                    ));
                }
                Err(e) => emit_err(&e),
            }
        }
        "list" => {
            let list_frame = "{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_kv_list\",\"id\":\"kv-timer-list\",\"prefix\":\"timer:\"}";
            match host_call(list_frame, "KV") {
                Ok(resp) => {
                    let keys: Vec<String> = resp
                        .get("keys")
                        .and_then(JsonVal::as_arr)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(JsonVal::as_str)
                                .map(|k| json_escape(k.trim_start_matches("timer:")))
                                .collect()
                        })
                        .unwrap_or_default();
                    emit_ok(&format!(
                        "{{\"timers\":[{}],\"count\":{},\"sealed\":true,\"safetyBoundary\":{}}}",
                        keys.join(","),
                        keys.len(),
                        safety_boundary_json(true, "host-kv-sealed")
                    ));
                }
                Err(e) => emit_err(&e),
            }
        }
        _ => {
            let get_frame = format!(
                "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_kv_get\",\"id\":\"kv-timer-get\",\"key\":{}}}",
                json_escape(&kv_key)
            );
            match host_call(&get_frame, "KV") {
                Ok(resp) => {
                    let found = resp.get("found").and_then(JsonVal::as_bool).unwrap_or(false);
                    if !found {
                        emit_ok(&format!(
                            "{{\"label\":{},\"status\":\"idle\",\"remainingSec\":0,\"persisted\":true,\"safetyBoundary\":{}}}",
                            json_escape(&label),
                            safety_boundary_json(true, "host-kv-sealed")
                        ));
                        return;
                    }
                    let raw_val = resp.get("value").and_then(JsonVal::as_str).unwrap_or("{}");
                    let parsed = JsonParser::parse(raw_val).unwrap_or(JsonVal::Null);
                    let started_ms = parsed
                        .get("startedAtMs")
                        .and_then(JsonVal::as_f64)
                        .unwrap_or(0.0) as u64;
                    let duration_sec = parsed
                        .get("durationSec")
                        .and_then(JsonVal::as_f64)
                        .unwrap_or(0.0) as u64;
                    let elapsed_sec = current_ms.saturating_sub(started_ms) / 1000;
                    let remaining_sec = duration_sec.saturating_sub(elapsed_sec);
                    let status = if remaining_sec > 0 {
                        "running"
                    } else {
                        "expired"
                    };
                    emit_ok(&format!(
                        "{{\"label\":{},\"durationSec\":{duration_sec},\"remainingSec\":{remaining_sec},\"status\":{},\"persisted\":true,\"sealed\":true,\"safetyBoundary\":{}}}",
                        json_escape(&label),
                        json_escape(status),
                        safety_boundary_json(true, "host-kv-sealed")
                    ));
                }
                Err(e) => emit_err(&e),
            }
        }
    }
}

fn handle_overlay_note(input: &JsonVal) {
    let raw_text = input.get("text").and_then(JsonVal::as_str).unwrap_or("");
    let clean: String = raw_text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(160)
        .collect();
    if clean.is_empty() {
        emit_err("game.overlay_note requires non-empty `text`.");
        return;
    }

    let get_frame = "{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_kv_get\",\"id\":\"kv-notes-get\",\"key\":\"overlay:notes\"}";
    let mut notes: Vec<String> = match host_call(get_frame, "KV") {
        Ok(resp) => resp
            .get("value")
            .and_then(JsonVal::as_str)
            .and_then(|s| JsonParser::parse(s).ok())
            .and_then(|v| {
                v.as_arr().map(|arr| {
                    arr.iter()
                        .filter_map(JsonVal::as_str)
                        .map(str::to_string)
                        .collect()
                })
            })
            .unwrap_or_default(),
        Err(e) => {
            emit_err(&e);
            return;
        }
    };
    notes.push(clean.clone());
    if notes.len() > 10 {
        let excess = notes.len() - 10;
        notes.drain(0..excess);
    }
    let notes_json = format!(
        "[{}]",
        notes.iter().map(|s| json_escape(s)).collect::<Vec<_>>().join(",")
    );
    let set_frame = format!(
        "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"host_kv_set\",\"id\":\"kv-notes-set\",\"key\":\"overlay:notes\",\"value\":{}}}",
        json_escape(&notes_json)
    );
    match host_call(&set_frame, "KV") {
        Ok(_) => emit_ok(&format!(
            "{{\"ok\":true,\"count\":{},\"latest\":{},\"sealed\":true,\"safetyBoundary\":{}}}",
            notes.len(),
            json_escape(&clean),
            safety_boundary_json(false, "host-kv-sealed")
        )),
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
        .unwrap_or("plugin:game.official_telemetry");
    let input = root.get("input").cloned().unwrap_or(JsonVal::Null);
    let bare = action.strip_prefix("plugin:").unwrap_or(action);

    match bare {
        "game.official_telemetry" | "game.telemetry_snapshot" => handle_official_telemetry(&input),
        "game.match_timer" => handle_match_timer(&input),
        "game.overlay_note" => handle_overlay_note(&input),
        other => emit_err(&format!("Unknown lan-game-copilot tool \"{other}\".")),
    }
}
