use std::env;
use std::io::{self, BufRead, Read, Write};
use std::process::ExitCode;

use astra_probe_engine::json::{JsonValue, obj, parse_json};
use astra_probe_engine::{dispatch_op, health_json, run_benchmark_json};

fn read_all_stdin() -> Result<String, String> {
    let mut buf = String::new();
    io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| format!("Failed to read stdin: {e}"))?;
    Ok(buf)
}

fn write_error(msg: &str, id: Option<&JsonValue>) {
    let mut entries = vec![
        ("ok", JsonValue::Bool(false)),
        ("error", JsonValue::String(msg.to_string())),
    ];
    if let Some(req_id) = id {
        entries.push(("id", req_id.clone()));
    }
    let line = obj(entries).to_json_string();
    let _ = writeln!(io::stdout(), "{line}");
    let _ = io::stdout().flush();
}

fn run_serve_loop() -> ExitCode {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed = match parse_json(trimmed) {
            Ok(v) => v,
            Err(e) => {
                write_error(&format!("Invalid JSON frame: {e}"), None);
                continue;
            }
        };
        let req_id = parsed.get("id").cloned();
        let op = match parsed.get_str("op") {
            Some(o) => o,
            None => {
                write_error("Missing 'op' field", req_id.as_ref());
                continue;
            }
        };
        if op == "shutdown" {
            let mut entries = vec![("ok", JsonValue::Bool(true)), ("shutdown", JsonValue::Bool(true))];
            if let Some(id) = req_id {
                entries.push(("id", id));
            }
            let _ = writeln!(stdout, "{}", obj(entries).to_json_string());
            let _ = stdout.flush();
            return ExitCode::SUCCESS;
        }
        let payload = parsed.get("payload").cloned().unwrap_or(JsonValue::Null);
        match dispatch_op(op, &payload) {
            Ok(result) => {
                let mut entries = vec![("ok", JsonValue::Bool(true)), ("result", result)];
                if let Some(id) = req_id {
                    entries.push(("id", id));
                }
                let _ = writeln!(stdout, "{}", obj(entries).to_json_string());
                let _ = stdout.flush();
            }
            Err(e) => {
                write_error(&e, req_id.as_ref());
            }
        }
    }
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("health");

    match cmd {
        "health" => {
            println!("{}", health_json().to_json_string());
            ExitCode::SUCCESS
        }
        "bench" => {
            let dim = args
                .get(2)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(2048);
            let iters = args
                .get(3)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(100);
            println!("{}", run_benchmark_json(dim, iters, 100.0).to_json_string());
            ExitCode::SUCCESS
        }
        "eval" | "calibrate" => {
            let raw = match read_all_stdin() {
                Ok(s) => s,
                Err(e) => {
                    write_error(&e, None);
                    return ExitCode::FAILURE;
                }
            };
            let payload = match parse_json(raw.trim()) {
                Ok(v) => v,
                Err(e) => {
                    write_error(&e, None);
                    return ExitCode::FAILURE;
                }
            };
            match dispatch_op(cmd, &payload) {
                Ok(res) => {
                    println!("{}", res.to_json_string());
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    write_error(&e, None);
                    ExitCode::FAILURE
                }
            }
        }
        "serve" => run_serve_loop(),
        other => {
            write_error(
                &format!("Unknown subcommand '{other}'. Use health | eval | calibrate | bench | serve."),
                None,
            );
            ExitCode::FAILURE
        }
    }
}
