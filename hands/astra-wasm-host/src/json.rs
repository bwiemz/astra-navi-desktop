//! Minimal, zero-dependency, depth- and size-bounded JSON parser & serializer.

use std::collections::BTreeMap;

pub const MAX_HOST_JSON_DEPTH: usize = 32;
pub const MAX_GUEST_JSON_DEPTH: usize = 16;
pub const MAX_JSON_ITEMS: usize = 4096;
pub const MAX_JSON_STR_BYTES: usize = 512 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(BTreeMap<String, JsonVal>),
}

impl JsonVal {
    pub fn get(&self, key: &str) -> Option<&JsonVal> {
        match self {
            JsonVal::Obj(map) => map.get(key),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            JsonVal::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            JsonVal::Num(n) if n.is_finite() => Some(*n),
            _ => None,
        }
    }

    pub fn as_u64(&self) -> Option<u64> {
        self.as_f64().and_then(|n| {
            if n >= 0.0 && n <= (u64::MAX as f64) {
                Some(n.trunc() as u64)
            } else {
                None
            }
        })
    }

    pub fn as_arr(&self) -> Option<&[JsonVal]> {
        match self {
            JsonVal::Arr(items) => Some(items.as_slice()),
            _ => None,
        }
    }

    #[allow(dead_code)]
    pub fn as_obj(&self) -> Option<&BTreeMap<String, JsonVal>> {
        match self {
            JsonVal::Obj(map) => Some(map),
            _ => None,
        }
    }
}

/// Iterative O(n) nesting depth validator executed BEFORE recursive parsing so deeply nested
/// JSON bombs (e.g. 32+ or 100k brackets) are rejected without stack growth.
pub fn check_json_nesting_depth(input: &str, max_depth: usize) -> Result<usize, usize> {
    let mut in_string = false;
    let mut escaped = false;
    let mut depth: usize = 0;
    let mut peak: usize = 0;

    for b in input.bytes() {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth += 1;
                if depth > peak {
                    peak = depth;
                }
                if depth > max_depth {
                    return Err(depth);
                }
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
            }
            _ => {}
        }
    }
    Ok(peak)
}

pub struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
    max_depth: usize,
}

impl<'a> JsonParser<'a> {
    pub fn new(input: &'a str, max_depth: usize) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
            max_depth,
        }
    }

    pub fn parse_root(input: &'a str, max_depth: usize) -> Result<JsonVal, String> {
        check_json_nesting_depth(input, max_depth)
            .map_err(|d| format!("JSON nesting depth ({d}) exceeds max depth ({max_depth})"))?;
        let mut p = Self::new(input, max_depth);
        let val = p.parse_value(0)?;
        p.skip_ws();
        if p.pos != p.bytes.len() {
            return Err("trailing characters after JSON value".to_string());
        }
        Ok(val)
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

    fn starts_with(&self, pat: &[u8]) -> bool {
        self.bytes.get(self.pos..self.pos + pat.len()) == Some(pat)
    }

    fn parse_value(&mut self, depth: usize) -> Result<JsonVal, String> {
        if depth > self.max_depth {
            return Err(format!("JSON nesting exceeds max depth ({})", self.max_depth));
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
                        if (0xD800..=0xDBFF).contains(&code)
                            && self.bytes.get(self.pos..self.pos + 2) == Some(b"\\u")
                        {
                            let lo_hex = self
                                .bytes
                                .get(self.pos + 2..self.pos + 6)
                                .ok_or("short surrogate escape")?;
                            let lo_s = std::str::from_utf8(lo_hex).map_err(|_| "bad utf8")?;
                            let lo = u32::from_str_radix(lo_s, 16)
                                .map_err(|_| "bad surrogate hex")?;
                            if (0xDC00..=0xDFFF).contains(&lo) {
                                self.pos += 6;
                                let combined =
                                    0x10000 + (((code - 0xD800) << 10) | (lo - 0xDC00));
                                let ch =
                                    char::from_u32(combined).ok_or("invalid surrogate pair")?;
                                out.push(ch);
                            } else {
                                return Err("invalid low surrogate".to_string());
                            }
                        } else {
                            let ch = char::from_u32(code).ok_or("invalid unicode scalar")?;
                            out.push(ch);
                        }
                    }
                    other => out.push(other as char),
                }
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
            if out.len() > MAX_JSON_STR_BYTES {
                return Err(format!("string exceeds max length ({MAX_JSON_STR_BYTES})"));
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
        let mut map = BTreeMap::new();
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
                return Err("expected ':' in object".to_string());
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

pub fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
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

pub fn json_stringify(val: &JsonVal) -> String {
    match val {
        JsonVal::Null => "null".to_string(),
        JsonVal::Bool(b) => {
            if *b {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        JsonVal::Num(n) => {
            if n.is_finite() {
                if n.fract() == 0.0
                    && *n >= -9_007_199_254_740_991.0
                    && *n <= 9_007_199_254_740_991.0
                {
                    format!("{}", *n as i64)
                } else {
                    format!("{n}")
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
        JsonVal::Obj(map) => {
            let mut out = String::from("{");
            for (i, (k, v)) in map.iter().enumerate() {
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
