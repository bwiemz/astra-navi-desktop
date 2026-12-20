//! Astra Navi Desktop — Deterministic Zero-Network WASI-0.3 `CodeAct` Scripting Guest (`wasm32-wasip2`).
//!
//! Runs inside `wasmtime 51+` with `-S p3=y -W component-model=y -W component-model-async=y
//! -W fuel=<budget> -W max-memory-size=<bytes> -W trap-on-grow-failure=y` and ZERO `--dir`
//! preopens, ZERO network sockets, ZERO env inheritance.
//!
//! Security & Programmatic Tool Calling Invariants:
//! 1. Executes a clean deterministic scripting language (`let`/`const`, assignments, expressions,
//!    arrays, objects, `if`/`else`, `while`, `for (let x of arr)`, `return`, built-ins, and
//!    host-brokered stub calls `vfs.read`, `vfs.search`, `mcp.call`, `a11y.query`,
//!    `http.loopbackProbe`, plus privileged sink attempts forwarded to host IFC fail-closed gate).
//! 2. Tracks value-level `taint_ids` on EVERY runtime value AND implicit control-flow `pc_taint`
//!    on every branch/loop condition (`if`/`while`/`for`), forwarding both `argTaintIds` and
//!    `controlFlowTaintIds` to the host broker on every stub invocation.
//! 3. Infinite loops and unbounded allocations genuinely trap under real Wasmtime `-W fuel=` and
//!    `-W max-memory-size=` / `-W trap-on-grow-failure=y`.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, BufRead, Write};

// ─── Minimal Zero-Dependency JSON Parser & Serializer ────────────────────────

#[derive(Debug, Clone, PartialEq)]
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

    fn as_bool(&self) -> Option<bool> {
        match self {
            JsonVal::Bool(b) => Some(*b),
            _ => None,
        }
    }

    fn is_truthy(&self) -> bool {
        match self {
            JsonVal::Null => false,
            JsonVal::Bool(b) => *b,
            JsonVal::Num(n) => *n != 0.0 && !n.is_nan(),
            JsonVal::Str(s) => !s.is_empty(),
            JsonVal::Arr(_) | JsonVal::Obj(_) => true,
        }
    }

    fn to_display_string(&self) -> String {
        match self {
            JsonVal::Null => "null".to_string(),
            JsonVal::Bool(b) => if *b { "true" } else { "false" }.to_string(),
            JsonVal::Num(n) => {
                if n.fract() == 0.0 && n.abs() < 1e15 {
                    format!("{}", *n as i64)
                } else {
                    format!("{n}")
                }
            }
            JsonVal::Str(s) => s.clone(),
            JsonVal::Arr(_) | JsonVal::Obj(_) => json_stringify(self),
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
                let code = c as u32;
                out.push_str(&format!("\\u{code:04x}"));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_stringify(v: &JsonVal) -> String {
    match v {
        JsonVal::Null => "null".to_string(),
        JsonVal::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        JsonVal::Num(n) => {
            if !n.is_finite() {
                "null".to_string()
            } else if n.fract() == 0.0 && n.abs() < 1e15 {
                format!("{}", *n as i64)
            } else {
                format!("{n}")
            }
        }
        JsonVal::Str(s) => json_escape(s),
        JsonVal::Arr(items) => {
            let parts: Vec<String> = items.iter().map(json_stringify).collect();
            format!("[{}]", parts.join(","))
        }
        JsonVal::Obj(entries) => {
            let parts: Vec<String> = entries
                .iter()
                .map(|(k, val)| format!("{}:{}", json_escape(k), json_stringify(val)))
                .collect();
            format!("{{{}}}", parts.join(","))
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
        let v = p.parse_val(0)?;
        p.skip_ws();
        if p.pos != p.bytes.len() {
            return Err("Trailing characters in JSON".to_string());
        }
        Ok(v)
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

    fn parse_val(&mut self, depth: usize) -> Result<JsonVal, String> {
        if depth > 24 {
            return Err("JSON nesting depth exceeded".to_string());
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
            Some(c) => Err(format!("Unexpected JSON byte '{}'", c as char)),
            None => Err("Unexpected JSON EOF".to_string()),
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
        let s = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|e| e.to_string())?;
        let n = s.parse::<f64>().map_err(|e| format!("Invalid number '{s}': {e}"))?;
        if !n.is_finite() {
            return Err("Non-finite number".to_string());
        }
        Ok(JsonVal::Num(n))
    }

    fn parse_str(&mut self) -> Result<String, String> {
        self.skip_ws();
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err("Expected '\"'".to_string());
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
                let esc = *self.bytes.get(self.pos).ok_or("Unterminated escape")?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000c}'),
                    b'u' => {
                        if self.pos + 4 > self.bytes.len() {
                            return Err("Incomplete \\u escape".to_string());
                        }
                        let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
                            .map_err(|e| e.to_string())?;
                        let code = u32::from_str_radix(hex, 16).map_err(|e| e.to_string())?;
                        self.pos += 4;
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                        }
                    }
                    other => return Err(format!("Unknown escape '\\{}'", other as char)),
                }
            } else {
                let start = self.pos - 1;
                while self.pos < self.bytes.len()
                    && self.bytes[self.pos] != b'"'
                    && self.bytes[self.pos] != b'\\'
                {
                    self.pos += 1;
                }
                let chunk = std::str::from_utf8(&self.bytes[start..self.pos])
                    .map_err(|e| e.to_string())?;
                out.push_str(chunk);
            }
        }
        Err("Unterminated string".to_string())
    }

    fn parse_arr(&mut self, depth: usize) -> Result<JsonVal, String> {
        self.skip_ws();
        self.pos += 1; // '['
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonVal::Arr(items));
        }
        loop {
            items.push(self.parse_val(depth)?);
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonVal::Arr(items));
                }
                _ => return Err("Expected ',' or ']' in array".to_string()),
            }
        }
    }

    fn parse_obj(&mut self, depth: usize) -> Result<JsonVal, String> {
        self.skip_ws();
        self.pos += 1; // '{'
        let mut entries = Vec::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonVal::Obj(entries));
        }
        loop {
            let key = self.parse_str()?;
            if self.peek() != Some(b':') {
                return Err("Expected ':' in object".to_string());
            }
            self.pos += 1;
            let val = self.parse_val(depth)?;
            entries.push((key, val));
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonVal::Obj(entries));
                }
                _ => return Err("Expected ',' or '}' in object".to_string()),
            }
        }
    }
}

// ─── Tainted Value Representation (Value-Level IFC) ──────────────────────────

#[derive(Debug, Clone)]
struct TVal {
    val: JsonVal,
    taints: BTreeSet<String>,
}

impl TVal {
    fn clean(val: JsonVal) -> Self {
        Self {
            val,
            taints: BTreeSet::new(),
        }
    }

    fn with_taints(val: JsonVal, taints: BTreeSet<String>) -> Self {
        Self { val, taints }
    }

    fn union_taints(sets: &[&BTreeSet<String>]) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        for s in sets {
            for t in *s {
                out.insert(t.clone());
            }
        }
        out
    }
}

// ─── CodeAct Lexer & AST ─────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Let,
    Const,
    If,
    Else,
    While,
    For,
    Of,
    Return,
    Await,
    True,
    False,
    Null,
    Ident(String),
    Num(f64),
    Str(String),
    LParen,
    RParen,
    LBrace,
    RBrace,
    LBracket,
    RBracket,
    Comma,
    Colon,
    Semi,
    Dot,
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Eq,
    EqEq,
    NotEq,
    Lt,
    LtEq,
    Gt,
    GtEq,
    AndAnd,
    OrOr,
    Bang,
    Eof,
}

fn tokenize(src: &str) -> Result<Vec<Tok>, String> {
    let bytes = src.as_bytes();
    let mut i = 0usize;
    let mut out = Vec::new();
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Line comment `//` or `#`
        if (b == b'/' && bytes.get(i + 1) == Some(&b'/')) || b == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment `/* ... */`
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        if b == b'"' || b == b'\'' {
            let quote = b;
            i += 1;
            let mut s = String::new();
            let mut closed = false;
            while i < bytes.len() {
                let c = bytes[i];
                i += 1;
                if c == quote {
                    closed = true;
                    break;
                }
                if c == b'\\' {
                    let esc = *bytes.get(i).ok_or("Unterminated string escape")?;
                    i += 1;
                    match esc {
                        b'n' => s.push('\n'),
                        b'r' => s.push('\r'),
                        b't' => s.push('\t'),
                        b'\\' => s.push('\\'),
                        b'"' => s.push('"'),
                        b'\'' => s.push('\''),
                        other => s.push(other as char),
                    }
                } else {
                    let start = i - 1;
                    while i < bytes.len() && bytes[i] != quote && bytes[i] != b'\\' {
                        i += 1;
                    }
                    let piece = std::str::from_utf8(&bytes[start..i]).map_err(|e| e.to_string())?;
                    s.push_str(piece);
                }
            }
            if !closed {
                return Err("Unterminated string literal in CodeAct script".to_string());
            }
            out.push(Tok::Str(s));
            continue;
        }
        if b.is_ascii_digit() {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            let num_str = std::str::from_utf8(&bytes[start..i]).map_err(|e| e.to_string())?;
            let n = num_str
                .parse::<f64>()
                .map_err(|e| format!("Invalid numeric literal '{num_str}': {e}"))?;
            out.push(Tok::Num(n));
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' || b == b'$' {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$')
            {
                i += 1;
            }
            let ident = std::str::from_utf8(&bytes[start..i]).map_err(|e| e.to_string())?;
            let tok = match ident {
                "let" => Tok::Let,
                "const" => Tok::Const,
                "if" => Tok::If,
                "else" => Tok::Else,
                "while" => Tok::While,
                "for" => Tok::For,
                "of" => Tok::Of,
                "return" => Tok::Return,
                "await" => Tok::Await,
                "true" => Tok::True,
                "false" => Tok::False,
                "null" => Tok::Null,
                other => Tok::Ident(other.to_string()),
            };
            out.push(tok);
            continue;
        }
        // Two/three-char operators
        if b == b'=' && bytes.get(i + 1) == Some(&b'=') {
            i += if bytes.get(i + 2) == Some(&b'=') { 3 } else { 2 };
            out.push(Tok::EqEq);
            continue;
        }
        if b == b'!' && bytes.get(i + 1) == Some(&b'=') {
            i += if bytes.get(i + 2) == Some(&b'=') { 3 } else { 2 };
            out.push(Tok::NotEq);
            continue;
        }
        if b == b'<' && bytes.get(i + 1) == Some(&b'=') {
            i += 2;
            out.push(Tok::LtEq);
            continue;
        }
        if b == b'>' && bytes.get(i + 1) == Some(&b'=') {
            i += 2;
            out.push(Tok::GtEq);
            continue;
        }
        if b == b'&' && bytes.get(i + 1) == Some(&b'&') {
            i += 2;
            out.push(Tok::AndAnd);
            continue;
        }
        if b == b'|' && bytes.get(i + 1) == Some(&b'|') {
            i += 2;
            out.push(Tok::OrOr);
            continue;
        }
        i += 1;
        let single = match b {
            b'(' => Tok::LParen,
            b')' => Tok::RParen,
            b'{' => Tok::LBrace,
            b'}' => Tok::RBrace,
            b'[' => Tok::LBracket,
            b']' => Tok::RBracket,
            b',' => Tok::Comma,
            b':' => Tok::Colon,
            b';' => Tok::Semi,
            b'.' => Tok::Dot,
            b'+' => Tok::Plus,
            b'-' => Tok::Minus,
            b'*' => Tok::Star,
            b'/' => Tok::Slash,
            b'%' => Tok::Percent,
            b'=' => Tok::Eq,
            b'<' => Tok::Lt,
            b'>' => Tok::Gt,
            b'!' => Tok::Bang,
            other => return Err(format!("Unsupported character '{}' in CodeAct script", other as char)),
        };
        out.push(single);
    }
    out.push(Tok::Eof);
    Ok(out)
}

#[derive(Debug, Clone)]
enum Expr {
    Lit(JsonVal),
    Var(String),
    Arr(Vec<Expr>),
    Obj(Vec<(String, Expr)>),
    Unary { op: String, expr: Box<Expr> },
    Binary { op: String, left: Box<Expr>, right: Box<Expr> },
    Member { obj: Box<Expr>, prop: String },
    Index { obj: Box<Expr>, idx: Box<Expr> },
    Call { callee: Box<Expr>, args: Vec<Expr> },
}

#[derive(Debug, Clone)]
enum Stmt {
    VarDecl { name: String, init: Expr },
    Assign { name: String, value: Expr },
    If { cond: Expr, then_body: Vec<Stmt>, else_body: Vec<Stmt> },
    While { cond: Expr, body: Vec<Stmt> },
    ForOf { var: String, iter: Expr, body: Vec<Stmt> },
    Return(Expr),
    ExprStmt(Expr),
}

struct Parser {
    toks: Vec<Tok>,
    pos: usize,
}

impl Parser {
    fn new(toks: Vec<Tok>) -> Self {
        Self { toks, pos: 0 }
    }

    fn peek(&self) -> &Tok {
        self.toks.get(self.pos).unwrap_or(&Tok::Eof)
    }

    fn peek_next(&self) -> &Tok {
        self.toks.get(self.pos + 1).unwrap_or(&Tok::Eof)
    }

    fn next(&mut self) -> Tok {
        let t = self.peek().clone();
        if self.pos < self.toks.len() {
            self.pos += 1;
        }
        t
    }

    fn expect(&mut self, expected: Tok) -> Result<(), String> {
        let got = self.next();
        if got == expected {
            Ok(())
        } else {
            Err(format!("Expected {expected:?}, got {got:?}"))
        }
    }

    fn parse_program(&mut self) -> Result<Vec<Stmt>, String> {
        let mut stmts = Vec::new();
        while *self.peek() != Tok::Eof {
            if *self.peek() == Tok::Semi {
                self.next();
                continue;
            }
            stmts.push(self.parse_stmt()?);
        }
        Ok(stmts)
    }

    fn parse_block(&mut self) -> Result<Vec<Stmt>, String> {
        self.expect(Tok::LBrace)?;
        let mut stmts = Vec::new();
        while *self.peek() != Tok::RBrace && *self.peek() != Tok::Eof {
            if *self.peek() == Tok::Semi {
                self.next();
                continue;
            }
            stmts.push(self.parse_stmt()?);
        }
        self.expect(Tok::RBrace)?;
        Ok(stmts)
    }

    fn parse_stmt(&mut self) -> Result<Stmt, String> {
        match self.peek() {
            Tok::Let | Tok::Const => {
                self.next();
                let name = match self.next() {
                    Tok::Ident(n) => n,
                    other => return Err(format!("Expected identifier after let/const, got {other:?}")),
                };
                self.expect(Tok::Eq)?;
                let init = self.parse_expr()?;
                if *self.peek() == Tok::Semi {
                    self.next();
                }
                Ok(Stmt::VarDecl { name, init })
            }
            Tok::If => {
                self.next();
                self.expect(Tok::LParen)?;
                let cond = self.parse_expr()?;
                self.expect(Tok::RParen)?;
                let then_body = self.parse_block()?;
                let else_body = if *self.peek() == Tok::Else {
                    self.next();
                    if *self.peek() == Tok::If {
                        vec![self.parse_stmt()?]
                    } else {
                        self.parse_block()?
                    }
                } else {
                    Vec::new()
                };
                Ok(Stmt::If {
                    cond,
                    then_body,
                    else_body,
                })
            }
            Tok::While => {
                self.next();
                self.expect(Tok::LParen)?;
                let cond = self.parse_expr()?;
                self.expect(Tok::RParen)?;
                let body = self.parse_block()?;
                Ok(Stmt::While { cond, body })
            }
            Tok::For => {
                self.next();
                self.expect(Tok::LParen)?;
                if matches!(self.peek(), Tok::Let | Tok::Const) {
                    self.next();
                }
                let var = match self.next() {
                    Tok::Ident(n) => n,
                    other => return Err(format!("Expected loop variable, got {other:?}")),
                };
                self.expect(Tok::Of)?;
                let iter = self.parse_expr()?;
                self.expect(Tok::RParen)?;
                let body = self.parse_block()?;
                Ok(Stmt::ForOf { var, iter, body })
            }
            Tok::Return => {
                self.next();
                let expr = if matches!(self.peek(), Tok::Semi | Tok::RBrace | Tok::Eof) {
                    Expr::Lit(JsonVal::Null)
                } else {
                    self.parse_expr()?
                };
                if *self.peek() == Tok::Semi {
                    self.next();
                }
                Ok(Stmt::Return(expr))
            }
            Tok::Ident(_) if *self.peek_next() == Tok::Eq => {
                let name = match self.next() {
                    Tok::Ident(n) => n,
                    _ => unreachable!(),
                };
                self.expect(Tok::Eq)?;
                let value = self.parse_expr()?;
                if *self.peek() == Tok::Semi {
                    self.next();
                }
                Ok(Stmt::Assign { name, value })
            }
            _ => {
                let expr = self.parse_expr()?;
                if *self.peek() == Tok::Semi {
                    self.next();
                }
                Ok(Stmt::ExprStmt(expr))
            }
        }
    }

    fn parse_expr(&mut self) -> Result<Expr, String> {
        self.parse_or()
    }

    fn parse_or(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_and()?;
        while *self.peek() == Tok::OrOr {
            self.next();
            let right = self.parse_and()?;
            left = Expr::Binary {
                op: "||".to_string(),
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_and(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_eq()?;
        while *self.peek() == Tok::AndAnd {
            self.next();
            let right = self.parse_eq()?;
            left = Expr::Binary {
                op: "&&".to_string(),
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_eq(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_cmp()?;
        while matches!(self.peek(), Tok::EqEq | Tok::NotEq) {
            let op = if self.next() == Tok::EqEq { "==" } else { "!=" }.to_string();
            let right = self.parse_cmp()?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_cmp(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_add()?;
        while matches!(self.peek(), Tok::Lt | Tok::LtEq | Tok::Gt | Tok::GtEq) {
            let op = match self.next() {
                Tok::Lt => "<",
                Tok::LtEq => "<=",
                Tok::Gt => ">",
                Tok::GtEq => ">=",
                _ => unreachable!(),
            }
            .to_string();
            let right = self.parse_add()?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_add(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_mul()?;
        while matches!(self.peek(), Tok::Plus | Tok::Minus) {
            let op = if self.next() == Tok::Plus { "+" } else { "-" }.to_string();
            let right = self.parse_mul()?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_mul(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_unary()?;
        while matches!(self.peek(), Tok::Star | Tok::Slash | Tok::Percent) {
            let op = match self.next() {
                Tok::Star => "*",
                Tok::Slash => "/",
                Tok::Percent => "%",
                _ => unreachable!(),
            }
            .to_string();
            let right = self.parse_unary()?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_unary(&mut self) -> Result<Expr, String> {
        if *self.peek() == Tok::Await {
            self.next();
            return self.parse_unary();
        }
        if *self.peek() == Tok::Bang {
            self.next();
            return Ok(Expr::Unary {
                op: "!".to_string(),
                expr: Box::new(self.parse_unary()?),
            });
        }
        if *self.peek() == Tok::Minus {
            self.next();
            return Ok(Expr::Unary {
                op: "-".to_string(),
                expr: Box::new(self.parse_unary()?),
            });
        }
        self.parse_postfix()
    }

    fn parse_postfix(&mut self) -> Result<Expr, String> {
        let mut expr = self.parse_primary()?;
        loop {
            match self.peek() {
                Tok::Dot => {
                    self.next();
                    let prop = match self.next() {
                        Tok::Ident(p) => p,
                        other => return Err(format!("Expected property name after '.', got {other:?}")),
                    };
                    expr = Expr::Member {
                        obj: Box::new(expr),
                        prop,
                    };
                }
                Tok::LBracket => {
                    self.next();
                    let idx = self.parse_expr()?;
                    self.expect(Tok::RBracket)?;
                    expr = Expr::Index {
                        obj: Box::new(expr),
                        idx: Box::new(idx),
                    };
                }
                Tok::LParen => {
                    self.next();
                    let mut args = Vec::new();
                    if *self.peek() != Tok::RParen {
                        loop {
                            args.push(self.parse_expr()?);
                            if *self.peek() == Tok::Comma {
                                self.next();
                                if *self.peek() == Tok::RParen {
                                    break;
                                }
                            } else {
                                break;
                            }
                        }
                    }
                    self.expect(Tok::RParen)?;
                    expr = Expr::Call {
                        callee: Box::new(expr),
                        args,
                    };
                }
                _ => break,
            }
        }
        Ok(expr)
    }

    fn parse_primary(&mut self) -> Result<Expr, String> {
        match self.next() {
            Tok::Num(n) => Ok(Expr::Lit(JsonVal::Num(n))),
            Tok::Str(s) => Ok(Expr::Lit(JsonVal::Str(s))),
            Tok::True => Ok(Expr::Lit(JsonVal::Bool(true))),
            Tok::False => Ok(Expr::Lit(JsonVal::Bool(false))),
            Tok::Null => Ok(Expr::Lit(JsonVal::Null)),
            Tok::Ident(name) => Ok(Expr::Var(name)),
            Tok::LParen => {
                let e = self.parse_expr()?;
                self.expect(Tok::RParen)?;
                Ok(e)
            }
            Tok::LBracket => {
                let mut items = Vec::new();
                if *self.peek() != Tok::RBracket {
                    loop {
                        items.push(self.parse_expr()?);
                        if *self.peek() == Tok::Comma {
                            self.next();
                            if *self.peek() == Tok::RBracket {
                                break;
                            }
                        } else {
                            break;
                        }
                    }
                }
                self.expect(Tok::RBracket)?;
                Ok(Expr::Arr(items))
            }
            Tok::LBrace => {
                let mut entries = Vec::new();
                if *self.peek() != Tok::RBrace {
                    loop {
                        let key = match self.next() {
                            Tok::Ident(k) | Tok::Str(k) => k,
                            other => return Err(format!("Expected object key, got {other:?}")),
                        };
                        self.expect(Tok::Colon)?;
                        let val = self.parse_expr()?;
                        entries.push((key, val));
                        if *self.peek() == Tok::Comma {
                            self.next();
                            if *self.peek() == Tok::RBrace {
                                break;
                            }
                        } else {
                            break;
                        }
                    }
                }
                self.expect(Tok::RBrace)?;
                Ok(Expr::Obj(entries))
            }
            other => Err(format!("Unexpected token {other:?} in expression")),
        }
    }
}

// ─── Interpreter with Value-Level & Control-Flow IFC + Host Broker ───────────

struct Interpreter {
    env: BTreeMap<String, TVal>,
    pc_taint_stack: Vec<BTreeSet<String>>,
    next_call_id: u64,
    ops_executed: u64,
    hostcalls_made: u64,
}

impl Interpreter {
    fn new(params: JsonVal) -> Self {
        let mut env = BTreeMap::new();
        env.insert("params".to_string(), TVal::clean(params));
        Self {
            env,
            pc_taint_stack: Vec::new(),
            next_call_id: 1,
            ops_executed: 0,
            hostcalls_made: 0,
        }
    }

    fn current_pc_taints(&self) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        for s in &self.pc_taint_stack {
            for t in s {
                out.insert(t.clone());
            }
        }
        out
    }

    fn exec_block(&mut self, stmts: &[Stmt]) -> Result<Option<TVal>, String> {
        let mut last = TVal::clean(JsonVal::Null);
        for s in stmts {
            self.ops_executed += 1;
            match s {
                Stmt::VarDecl { name, init } => {
                    let mut v = self.eval_expr(init)?;
                    let pc = self.current_pc_taints();
                    v.taints = TVal::union_taints(&[&v.taints, &pc]);
                    self.env.insert(name.clone(), v);
                }
                Stmt::Assign { name, value } => {
                    let mut v = self.eval_expr(value)?;
                    let pc = self.current_pc_taints();
                    v.taints = TVal::union_taints(&[&v.taints, &pc]);
                    self.env.insert(name.clone(), v);
                }
                Stmt::If {
                    cond,
                    then_body,
                    else_body,
                } => {
                    let c = self.eval_expr(cond)?;
                    self.pc_taint_stack.push(c.taints.clone());
                    let branch_res = if c.val.is_truthy() {
                        self.exec_block(then_body)
                    } else {
                        self.exec_block(else_body)
                    };
                    self.pc_taint_stack.pop();
                    if let Some(ret) = branch_res? {
                        return Ok(Some(ret));
                    }
                }
                Stmt::While { cond, body } => {
                    loop {
                        self.ops_executed += 1;
                        let c = self.eval_expr(cond)?;
                        if !c.val.is_truthy() {
                            break;
                        }
                        self.pc_taint_stack.push(c.taints.clone());
                        let res = self.exec_block(body);
                        self.pc_taint_stack.pop();
                        if let Some(ret) = res? {
                            return Ok(Some(ret));
                        }
                    }
                }
                Stmt::ForOf { var, iter, body } => {
                    let arr_val = self.eval_expr(iter)?;
                    let items = match arr_val.val {
                        JsonVal::Arr(v) => v,
                        _ => return Err("for..of requires an array".to_string()),
                    };
                    self.pc_taint_stack.push(arr_val.taints.clone());
                    for item in items {
                        self.ops_executed += 1;
                        self.env.insert(
                            var.clone(),
                            TVal::with_taints(item, arr_val.taints.clone()),
                        );
                        if let Some(ret) = self.exec_block(body)? {
                            self.pc_taint_stack.pop();
                            return Ok(Some(ret));
                        }
                    }
                    self.pc_taint_stack.pop();
                }
                Stmt::Return(expr) => {
                    let mut v = self.eval_expr(expr)?;
                    let pc = self.current_pc_taints();
                    v.taints = TVal::union_taints(&[&v.taints, &pc]);
                    return Ok(Some(v));
                }
                Stmt::ExprStmt(expr) => {
                    last = self.eval_expr(expr)?;
                }
            }
        }
        let _ = last;
        Ok(None)
    }

    fn eval_expr(&mut self, expr: &Expr) -> Result<TVal, String> {
        self.ops_executed += 1;
        match expr {
            Expr::Lit(v) => Ok(TVal::clean(v.clone())),
            Expr::Var(name) => self
                .env
                .get(name)
                .cloned()
                .ok_or_else(|| format!("Undefined variable '{name}'")),
            Expr::Arr(elems) => {
                let mut vals = Vec::with_capacity(elems.len());
                let mut taints = BTreeSet::new();
                for e in elems {
                    let tv = self.eval_expr(e)?;
                    taints = TVal::union_taints(&[&taints, &tv.taints]);
                    vals.push(tv.val);
                }
                Ok(TVal::with_taints(JsonVal::Arr(vals), taints))
            }
            Expr::Obj(entries) => {
                let mut pairs = Vec::with_capacity(entries.len());
                let mut taints = BTreeSet::new();
                for (k, e) in entries {
                    let tv = self.eval_expr(e)?;
                    taints = TVal::union_taints(&[&taints, &tv.taints]);
                    pairs.push((k.clone(), tv.val));
                }
                Ok(TVal::with_taints(JsonVal::Obj(pairs), taints))
            }
            Expr::Unary { op, expr } => {
                let tv = self.eval_expr(expr)?;
                match op.as_str() {
                    "!" => Ok(TVal::with_taints(
                        JsonVal::Bool(!tv.val.is_truthy()),
                        tv.taints,
                    )),
                    "-" => match tv.val {
                        JsonVal::Num(n) => Ok(TVal::with_taints(JsonVal::Num(-n), tv.taints)),
                        _ => Err("Unary '-' requires a number".to_string()),
                    },
                    _ => Err(format!("Unsupported unary op '{op}'")),
                }
            }
            Expr::Binary { op, left, right } => {
                if op == "&&" {
                    let l = self.eval_expr(left)?;
                    if !l.val.is_truthy() {
                        return Ok(l);
                    }
                    let r = self.eval_expr(right)?;
                    return Ok(TVal::with_taints(
                        r.val,
                        TVal::union_taints(&[&l.taints, &r.taints]),
                    ));
                }
                if op == "||" {
                    let l = self.eval_expr(left)?;
                    if l.val.is_truthy() {
                        return Ok(l);
                    }
                    let r = self.eval_expr(right)?;
                    return Ok(TVal::with_taints(
                        r.val,
                        TVal::union_taints(&[&l.taints, &r.taints]),
                    ));
                }
                let l = self.eval_expr(left)?;
                let r = self.eval_expr(right)?;
                let taints = TVal::union_taints(&[&l.taints, &r.taints]);
                let val = match op.as_str() {
                    "+" => match (&l.val, &r.val) {
                        (JsonVal::Num(a), JsonVal::Num(b)) => JsonVal::Num(a + b),
                        _ => JsonVal::Str(format!(
                            "{}{}",
                            l.val.to_display_string(),
                            r.val.to_display_string()
                        )),
                    },
                    "-" => match (&l.val, &r.val) {
                        (JsonVal::Num(a), JsonVal::Num(b)) => JsonVal::Num(a - b),
                        _ => return Err("'-' requires numbers".to_string()),
                    },
                    "*" => match (&l.val, &r.val) {
                        (JsonVal::Num(a), JsonVal::Num(b)) => JsonVal::Num(a * b),
                        _ => return Err("'*' requires numbers".to_string()),
                    },
                    "/" => match (&l.val, &r.val) {
                        (JsonVal::Num(a), JsonVal::Num(b)) => {
                            if *b == 0.0 {
                                return Err("Division by zero".to_string());
                            }
                            JsonVal::Num(a / b)
                        }
                        _ => return Err("'/' requires numbers".to_string()),
                    },
                    "%" => match (&l.val, &r.val) {
                        (JsonVal::Num(a), JsonVal::Num(b)) => JsonVal::Num(a % b),
                        _ => return Err("'%' requires numbers".to_string()),
                    },
                    "==" => JsonVal::Bool(l.val == r.val),
                    "!=" => JsonVal::Bool(l.val != r.val),
                    "<" => match (&l.val, &r.val) {
                        (JsonVal::Num(a), JsonVal::Num(b)) => JsonVal::Bool(a < b),
                        (JsonVal::Str(a), JsonVal::Str(b)) => JsonVal::Bool(a < b),
                        _ => JsonVal::Bool(false),
                    },
                    "<=" => match (&l.val, &r.val) {
                        (JsonVal::Num(a), JsonVal::Num(b)) => JsonVal::Bool(a <= b),
                        (JsonVal::Str(a), JsonVal::Str(b)) => JsonVal::Bool(a <= b),
                        _ => JsonVal::Bool(false),
                    },
                    ">" => match (&l.val, &r.val) {
                        (JsonVal::Num(a), JsonVal::Num(b)) => JsonVal::Bool(a > b),
                        (JsonVal::Str(a), JsonVal::Str(b)) => JsonVal::Bool(a > b),
                        _ => JsonVal::Bool(false),
                    },
                    ">=" => match (&l.val, &r.val) {
                        (JsonVal::Num(a), JsonVal::Num(b)) => JsonVal::Bool(a >= b),
                        (JsonVal::Str(a), JsonVal::Str(b)) => JsonVal::Bool(a >= b),
                        _ => JsonVal::Bool(false),
                    },
                    _ => return Err(format!("Unsupported binary op '{op}'")),
                };
                Ok(TVal::with_taints(val, taints))
            }
            Expr::Member { obj, prop } => {
                let target = self.eval_expr(obj)?;
                let val = match (&target.val, prop.as_str()) {
                    (JsonVal::Arr(items), "length") => JsonVal::Num(items.len() as f64),
                    (JsonVal::Str(s), "length") => JsonVal::Num(s.chars().count() as f64),
                    (JsonVal::Obj(_), p) => target.val.get(p).cloned().unwrap_or(JsonVal::Null),
                    _ => JsonVal::Null,
                };
                Ok(TVal::with_taints(val, target.taints))
            }
            Expr::Index { obj, idx } => {
                let target = self.eval_expr(obj)?;
                let index = self.eval_expr(idx)?;
                let taints = TVal::union_taints(&[&target.taints, &index.taints]);
                let val = match (&target.val, &index.val) {
                    (JsonVal::Arr(items), JsonVal::Num(n)) => {
                        let i = *n as isize;
                        if i >= 0 && (i as usize) < items.len() {
                            items[i as usize].clone()
                        } else {
                            JsonVal::Null
                        }
                    }
                    (JsonVal::Obj(_), JsonVal::Str(k)) => {
                        target.val.get(k).cloned().unwrap_or(JsonVal::Null)
                    }
                    _ => JsonVal::Null,
                };
                Ok(TVal::with_taints(val, taints))
            }
            Expr::Call { callee, args } => self.eval_call(callee, args),
        }
    }

    fn eval_call(&mut self, callee: &Expr, args: &[Expr]) -> Result<TVal, String> {
        // 1. Host-brokered namespace stubs: `vfs.*`, `mcp.*`, `a11y.*`, `http.*`, `shell.*`, `network.*`
        if let Expr::Member { obj, prop } = callee {
            if let Expr::Var(ns) = obj.as_ref() {
                if matches!(
                    ns.as_str(),
                    "vfs" | "mcp" | "a11y" | "http" | "shell" | "network"
                ) {
                    let stub = format!("{ns}.{prop}");
                    return self.invoke_host_stub(&stub, args);
                }
            }
            // Value methods (e.g. `arr.push(x)`, `str.includes(s)`, `str.trim()`, `str.slice(a, b)`)
            return self.eval_method_call(obj, prop, args);
        }

        // 2. Top-level privileged sink names or built-ins
        if let Expr::Var(fn_name) = callee {
            if matches!(
                fn_name.as_str(),
                "write_vfs" | "network" | "shell_command"
            ) {
                return self.invoke_host_stub(fn_name, args);
            }
            return self.eval_builtin(fn_name, args);
        }

        Err("Unsupported call target in CodeAct script".to_string())
    }

    fn eval_method_call(&mut self, obj_expr: &Expr, method: &str, args: &[Expr]) -> Result<TVal, String> {
        // Special case `var.push(item)` mutating local array binding in place!
        if method == "push" {
            if let Expr::Var(var_name) = obj_expr {
                let item = self.eval_expr(args.first().ok_or("push requires 1 arg")?)?;
                let pc = self.current_pc_taints();
                let entry = self
                    .env
                    .get_mut(var_name)
                    .ok_or_else(|| format!("Undefined array variable '{var_name}'"))?;
                match &mut entry.val {
                    JsonVal::Arr(items) => {
                        items.push(item.val);
                        entry.taints = TVal::union_taints(&[&entry.taints, &item.taints, &pc]);
                        return Ok(TVal::with_taints(
                            JsonVal::Num(items.len() as f64),
                            entry.taints.clone(),
                        ));
                    }
                    _ => return Err(format!("'{var_name}' is not an array")),
                }
            }
        }

        let target = self.eval_expr(obj_expr)?;
        let mut eval_args = Vec::with_capacity(args.len());
        let mut taints = target.taints.clone();
        for a in args {
            let tv = self.eval_expr(a)?;
            taints = TVal::union_taints(&[&taints, &tv.taints]);
            eval_args.push(tv.val);
        }

        match (&target.val, method) {
            (JsonVal::Str(s), "includes") => {
                let needle = eval_args
                    .first()
                    .map(JsonVal::to_display_string)
                    .unwrap_or_default();
                Ok(TVal::with_taints(JsonVal::Bool(s.contains(&needle)), taints))
            }
            (JsonVal::Str(s), "startsWith") => {
                let p = eval_args
                    .first()
                    .map(JsonVal::to_display_string)
                    .unwrap_or_default();
                Ok(TVal::with_taints(JsonVal::Bool(s.starts_with(&p)), taints))
            }
            (JsonVal::Str(s), "endsWith") => {
                let p = eval_args
                    .first()
                    .map(JsonVal::to_display_string)
                    .unwrap_or_default();
                Ok(TVal::with_taints(JsonVal::Bool(s.ends_with(&p)), taints))
            }
            (JsonVal::Str(s), "toLowerCase") => {
                Ok(TVal::with_taints(JsonVal::Str(s.to_lowercase()), taints))
            }
            (JsonVal::Str(s), "toUpperCase") => {
                Ok(TVal::with_taints(JsonVal::Str(s.to_uppercase()), taints))
            }
            (JsonVal::Str(s), "trim") => {
                Ok(TVal::with_taints(JsonVal::Str(s.trim().to_string()), taints))
            }
            (JsonVal::Str(s), "slice") => {
                let chars: Vec<char> = s.chars().collect();
                let start = match eval_args.first() {
                    Some(JsonVal::Num(n)) => (*n as isize).max(0) as usize,
                    _ => 0,
                }
                .min(chars.len());
                let end = match eval_args.get(1) {
                    Some(JsonVal::Num(n)) => (*n as isize).max(0) as usize,
                    _ => chars.len(),
                }
                .min(chars.len());
                let out: String = if start <= end {
                    chars[start..end].iter().collect()
                } else {
                    String::new()
                };
                Ok(TVal::with_taints(JsonVal::Str(out), taints))
            }
            (JsonVal::Str(s), "split") => {
                let sep = eval_args
                    .first()
                    .map(JsonVal::to_display_string)
                    .unwrap_or_default();
                let items: Vec<JsonVal> = s
                    .split(&sep)
                    .map(|p| JsonVal::Str(p.to_string()))
                    .collect();
                Ok(TVal::with_taints(JsonVal::Arr(items), taints))
            }
            (JsonVal::Arr(items), "join") => {
                let sep = eval_args
                    .first()
                    .map(JsonVal::to_display_string)
                    .unwrap_or_else(|| ",".to_string());
                let parts: Vec<String> = items.iter().map(JsonVal::to_display_string).collect();
                Ok(TVal::with_taints(JsonVal::Str(parts.join(&sep)), taints))
            }
            (JsonVal::Arr(items), "includes") => {
                let needle = eval_args.first().cloned().unwrap_or(JsonVal::Null);
                Ok(TVal::with_taints(
                    JsonVal::Bool(items.iter().any(|x| *x == needle)),
                    taints,
                ))
            }
            _ => Err(format!("Unsupported method '.{method}()'")),
        }
    }

    fn eval_builtin(&mut self, name: &str, args: &[Expr]) -> Result<TVal, String> {
        let mut eval_args = Vec::with_capacity(args.len());
        let mut taints = BTreeSet::new();
        for a in args {
            let tv = self.eval_expr(a)?;
            taints = TVal::union_taints(&[&taints, &tv.taints]);
            eval_args.push(tv.val);
        }
        match name {
            "len" => {
                let n = match eval_args.first() {
                    Some(JsonVal::Arr(a)) => a.len(),
                    Some(JsonVal::Str(s)) => s.chars().count(),
                    Some(JsonVal::Obj(o)) => o.len(),
                    _ => 0,
                };
                Ok(TVal::with_taints(JsonVal::Num(n as f64), taints))
            }
            "keys" => {
                let ks = match eval_args.first() {
                    Some(JsonVal::Obj(entries)) => entries
                        .iter()
                        .map(|(k, _)| JsonVal::Str(k.clone()))
                        .collect(),
                    _ => Vec::new(),
                };
                Ok(TVal::with_taints(JsonVal::Arr(ks), taints))
            }
            "json_parse" => {
                let raw = eval_args
                    .first()
                    .and_then(JsonVal::as_str)
                    .ok_or("json_parse expects a string")?;
                let parsed = JsonParser::parse(raw)?;
                Ok(TVal::with_taints(parsed, taints))
            }
            "json_stringify" => {
                let v = eval_args.first().unwrap_or(&JsonVal::Null);
                Ok(TVal::with_taints(JsonVal::Str(json_stringify(v)), taints))
            }
            "str" => {
                let v = eval_args.first().unwrap_or(&JsonVal::Null);
                Ok(TVal::with_taints(
                    JsonVal::Str(v.to_display_string()),
                    taints,
                ))
            }
            "num" => {
                let n = match eval_args.first() {
                    Some(JsonVal::Num(x)) => *x,
                    Some(JsonVal::Str(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
                    Some(JsonVal::Bool(b)) => if *b { 1.0 } else { 0.0 },
                    _ => 0.0,
                };
                Ok(TVal::with_taints(JsonVal::Num(n), taints))
            }
            "repeat_str" => {
                let s = eval_args
                    .first()
                    .map(JsonVal::to_display_string)
                    .unwrap_or_default();
                let count = match eval_args.get(1) {
                    Some(JsonVal::Num(n)) if *n >= 0.0 => *n as usize,
                    _ => 1,
                };
                // Intentionally allocates `s.repeat(count)` so real Wasmtime `-W max-memory-size`
                // and `-W trap-on-grow-failure=y` enforce linear-memory traps natively!
                Ok(TVal::with_taints(JsonVal::Str(s.repeat(count)), taints))
            }
            _ => Err(format!("Unknown builtin function '{name}'")),
        }
    }

    fn invoke_host_stub(&mut self, stub: &str, args: &[Expr]) -> Result<TVal, String> {
        let mut arg_val = JsonVal::Obj(Vec::new());
        let mut arg_taints = BTreeSet::new();
        if let Some(first) = args.first() {
            let tv = self.eval_expr(first)?;
            arg_taints = tv.taints;
            arg_val = tv.val;
        }
        let pc_taints = self.current_pc_taints();
        let call_id = self.next_call_id;
        self.next_call_id += 1;
        self.hostcalls_made += 1;

        let arg_taint_json: Vec<String> = arg_taints.iter().map(|s| json_escape(s)).collect();
        let pc_taint_json: Vec<String> = pc_taints.iter().map(|s| json_escape(s)).collect();

        let req = format!(
            "{{\"kind\":\"hostcall\",\"id\":{call_id},\"stub\":{},\"args\":{},\"argTaintIds\":[{}],\"controlFlowTaintIds\":[{}]}}\n",
            json_escape(stub),
            json_stringify(&arg_val),
            arg_taint_json.join(","),
            pc_taint_json.join(",")
        );
        {
            let mut stdout = io::stdout().lock();
            stdout
                .write_all(req.as_bytes())
                .map_err(|e| format!("stdout write failed: {e}"))?;
            stdout.flush().map_err(|e| format!("stdout flush failed: {e}"))?;
        }

        let mut line = String::new();
        let stdin = io::stdin();
        let mut lock = stdin.lock();
        let read_n = lock
            .read_line(&mut line)
            .map_err(|e| format!("stdin read failed waiting for host_reply: {e}"))?;
        if read_n == 0 {
            return Err("Host closed stdin while awaiting host_reply".to_string());
        }
        let reply = JsonParser::parse(line.trim())?;
        if reply.get("ok").and_then(JsonVal::as_bool) != Some(true) {
            let code = reply
                .get("code")
                .and_then(JsonVal::as_str)
                .unwrap_or("HOSTCALL_BLOCKED");
            let err_msg = reply
                .get("error")
                .and_then(JsonVal::as_str)
                .unwrap_or("Host broker refused stub invocation");
            return Err(format!("[{code}] {err_msg}"));
        }

        let result_val = reply.get("result").cloned().unwrap_or(JsonVal::Null);
        let mut out_taints = TVal::union_taints(&[&arg_taints, &pc_taints]);
        if let Some(tid) = reply.get("taintId").and_then(JsonVal::as_str) {
            if !tid.is_empty() {
                out_taints.insert(tid.to_string());
            }
        }
        Ok(TVal::with_taints(result_val, out_taints))
    }
}

fn emit_result_line(line: &str) {
    let mut stdout = io::stdout().lock();
    let _ = stdout.write_all(line.as_bytes());
    let _ = stdout.write_all(b"\n");
    let _ = stdout.flush();
}

fn main() {
    let stdin = io::stdin();
    let mut first_line = String::new();
    {
        let mut lock = stdin.lock();
        if let Err(err) = lock.read_line(&mut first_line) {
            emit_result_line(&format!(
                "{{\"kind\":\"codeact_result\",\"ok\":false,\"error\":{}}}",
                json_escape(&format!("Failed reading CodeAct request: {err}"))
            ));
            std::process::exit(1);
        }
    }

    let req = match JsonParser::parse(first_line.trim()) {
        Ok(v) => v,
        Err(err) => {
            emit_result_line(&format!(
                "{{\"kind\":\"codeact_result\",\"ok\":false,\"error\":{}}}",
                json_escape(&format!("Malformed CodeAct request JSON: {err}"))
            ));
            std::process::exit(1);
        }
    };

    let script = match req.get("script").and_then(JsonVal::as_str) {
        Some(s) if !s.trim().is_empty() => s,
        _ => {
            emit_result_line(
                "{\"kind\":\"codeact_result\",\"ok\":false,\"error\":\"CodeAct request requires a non-empty script.\"}",
            );
            std::process::exit(1);
        }
    };
    let params = req
        .get("params")
        .cloned()
        .unwrap_or_else(|| JsonVal::Obj(Vec::new()));

    let tokens = match tokenize(script) {
        Ok(t) => t,
        Err(err) => {
            emit_result_line(&format!(
                "{{\"kind\":\"codeact_result\",\"ok\":false,\"error\":{}}}",
                json_escape(&format!("CodeAct lex error: {err}"))
            ));
            std::process::exit(1);
        }
    };
    let stmts = match Parser::new(tokens).parse_program() {
        Ok(s) => s,
        Err(err) => {
            emit_result_line(&format!(
                "{{\"kind\":\"codeact_result\",\"ok\":false,\"error\":{}}}",
                json_escape(&format!("CodeAct parse error: {err}"))
            ));
            std::process::exit(1);
        }
    };

    let mut interp = Interpreter::new(params);
    match interp.exec_block(&stmts) {
        Ok(ret_opt) => {
            let final_val = ret_opt.unwrap_or_else(|| TVal::clean(JsonVal::Null));
            let taint_json: Vec<String> = final_val.taints.iter().map(|t| json_escape(t)).collect();
            emit_result_line(&format!(
                "{{\"kind\":\"codeact_result\",\"ok\":true,\"result\":{},\"resultTaintIds\":[{}],\"opsExecuted\":{},\"hostcallsMade\":{}}}",
                json_stringify(&final_val.val),
                taint_json.join(","),
                interp.ops_executed,
                interp.hostcalls_made
            ));
        }
        Err(err) => {
            emit_result_line(&format!(
                "{{\"kind\":\"codeact_result\",\"ok\":false,\"error\":{},\"opsExecuted\":{},\"hostcallsMade\":{}}}",
                json_escape(&err),
                interp.ops_executed,
                interp.hostcalls_made
            ));
            std::process::exit(0);
        }
    }
}
