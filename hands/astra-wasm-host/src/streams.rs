//! Bounded async event stream manager for WASI 0.3 (`wasi-p3`) `subscribe-events` / `stream<T>`.
//!
//! Enforces Roadmap v2 `P5-5` + `RT-6` invariants:
//! - Feature-gated behind Cargo feature `wasi-p3` (WASI 0.2 baseline stays lean & deterministic).
//! - Hard concurrent stream cap: `MAX_CONCURRENT_STREAMS = 4`.
//! - Hard per-stream bounded backpressure FIFO queue: `MAX_STREAM_QUEUE_ITEMS = 64`.
//! - High/low watermarks (`48` / `16`) so producers apply backpressure cleanly instead of OOMing.

use std::collections::{BTreeMap, VecDeque};

pub const MAX_STREAM_QUEUE_ITEMS: usize = 64;
pub const MAX_CONCURRENT_STREAMS: usize = 4;
pub const STREAM_HIGH_WATER: usize = 48;
pub const STREAM_LOW_WATER: usize = 16;

pub const fn wasi_p3_compiled() -> bool {
    cfg!(feature = "wasi-p3")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelemetryEvent {
    pub seq: u64,
    pub topic: String,
    pub source: String,
    pub timestamp_ms: u64,
    pub payload_json: String,
    pub outside_text: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamError {
    FeatureDisabled(String),
    ConcurrencyLimit(String),
    BackpressureFull(String),
    NotFound(String),
    Closed(String),
    InvalidTopic(String),
}

impl StreamError {
    pub fn code(&self) -> &'static str {
        match self {
            StreamError::FeatureDisabled(_) => "WASI_P3_FEATURE_DISABLED",
            StreamError::ConcurrencyLimit(_) => "CONCURRENCY_LIMIT",
            StreamError::BackpressureFull(_) => "BACKPRESSURE_FULL",
            StreamError::NotFound(_) => "STREAM_NOT_FOUND",
            StreamError::Closed(_) => "STREAM_CLOSED",
            StreamError::InvalidTopic(_) => "INVALID_TOPIC",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            StreamError::FeatureDisabled(m)
            | StreamError::ConcurrencyLimit(m)
            | StreamError::BackpressureFull(m)
            | StreamError::NotFound(m)
            | StreamError::Closed(m)
            | StreamError::InvalidTopic(m) => m,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushOutcome {
    pub queued: usize,
    pub capacity: usize,
    pub high_water_active: bool,
}

#[derive(Debug)]
struct StreamChannel {
    run_id: String,
    topics: Vec<String>,
    queue: VecDeque<TelemetryEvent>,
    max_queue: usize,
    next_seq: u64,
    high_water_active: bool,
    closed: bool,
}

pub struct StreamBroker {
    wasi_p3_enabled: bool,
    max_concurrent: usize,
    max_queue_items: usize,
    next_id: u64,
    streams: BTreeMap<String, StreamChannel>,
}

impl StreamBroker {
    pub fn new_default() -> Self {
        Self::new(wasi_p3_compiled(), MAX_CONCURRENT_STREAMS, MAX_STREAM_QUEUE_ITEMS)
    }

    pub fn new(wasi_p3_enabled: bool, max_concurrent: usize, max_queue_items: usize) -> Self {
        Self {
            wasi_p3_enabled,
            max_concurrent: max_concurrent.clamp(1, MAX_CONCURRENT_STREAMS),
            max_queue_items: max_queue_items.clamp(1, MAX_STREAM_QUEUE_ITEMS),
            next_id: 1,
            streams: BTreeMap::new(),
        }
    }

    #[allow(dead_code)]
    pub fn is_wasi_p3_enabled(&self) -> bool {
        self.wasi_p3_enabled
    }

    pub fn active_count(&self) -> usize {
        self.streams.values().filter(|s| !s.closed).count()
    }

    pub fn open_stream(
        &mut self,
        run_id: &str,
        topics: Vec<String>,
        requested_depth: Option<usize>,
    ) -> Result<String, StreamError> {
        if !self.wasi_p3_enabled {
            return Err(StreamError::FeatureDisabled(
                "WASI 0.3 async streams require astra-wasm-host built with --features wasi-p3."
                    .to_string(),
            ));
        }
        if topics.is_empty() || topics.len() > 16 {
            return Err(StreamError::InvalidTopic(
                "subscribe-events requires 1..=16 topic filters.".to_string(),
            ));
        }
        for t in &topics {
            if t.trim().is_empty() || t.len() > 64 {
                return Err(StreamError::InvalidTopic(format!(
                    "Invalid stream topic filter \"{t}\"."
                )));
            }
        }
        if self.active_count() >= self.max_concurrent {
            return Err(StreamError::ConcurrencyLimit(format!(
                "Maximum concurrent async streams reached ({}).",
                self.max_concurrent
            )));
        }

        let max_queue = requested_depth
            .unwrap_or(self.max_queue_items)
            .clamp(1, self.max_queue_items);
        let id = format!("stream-{}", self.next_id);
        self.next_id += 1;

        self.streams.insert(
            id.clone(),
            StreamChannel {
                run_id: run_id.to_string(),
                topics,
                queue: VecDeque::with_capacity(max_queue.min(64)),
                max_queue,
                next_seq: 1,
                high_water_active: false,
                closed: false,
            },
        );
        Ok(id)
    }

    pub fn push_event(
        &mut self,
        stream_id: &str,
        topic: String,
        source: String,
        timestamp_ms: u64,
        payload_json: String,
        outside_text: bool,
    ) -> Result<PushOutcome, StreamError> {
        let ch = self.streams.get_mut(stream_id).ok_or_else(|| {
            StreamError::NotFound(format!("Unknown stream \"{stream_id}\"."))
        })?;
        if ch.closed {
            return Err(StreamError::Closed(format!(
                "Stream \"{stream_id}\" is closed."
            )));
        }
        if !ch.topics.iter().any(|t| t == "*" || t == &topic) {
            return Err(StreamError::InvalidTopic(format!(
                "Topic \"{topic}\" does not match stream \"{stream_id}\" subscription filter."
            )));
        }
        if ch.queue.len() >= ch.max_queue {
            ch.high_water_active = true;
            return Err(StreamError::BackpressureFull(format!(
                "Stream \"{stream_id}\" backpressure queue full ({}/{} items).",
                ch.queue.len(),
                ch.max_queue
            )));
        }
        let seq = ch.next_seq;
        ch.next_seq += 1;
        ch.queue.push_back(TelemetryEvent {
            seq,
            topic,
            source,
            timestamp_ms,
            payload_json,
            outside_text,
        });
        if ch.queue.len() >= STREAM_HIGH_WATER.min(ch.max_queue) {
            ch.high_water_active = true;
        }
        Ok(PushOutcome {
            queued: ch.queue.len(),
            capacity: ch.max_queue,
            high_water_active: ch.high_water_active,
        })
    }

    pub fn pull_events(
        &mut self,
        stream_id: &str,
        max_items: usize,
    ) -> Result<(Vec<TelemetryEvent>, bool), StreamError> {
        let ch = self.streams.get_mut(stream_id).ok_or_else(|| {
            StreamError::NotFound(format!("Unknown stream \"{stream_id}\"."))
        })?;
        let take = max_items.clamp(1, self.max_queue_items);
        let mut out = Vec::with_capacity(take.min(ch.queue.len()));
        for _ in 0..take {
            if let Some(ev) = ch.queue.pop_front() {
                out.push(ev);
            } else {
                break;
            }
        }
        if ch.queue.len() <= STREAM_LOW_WATER {
            ch.high_water_active = false;
        }
        let eof = ch.closed && ch.queue.is_empty();
        Ok((out, eof))
    }

    pub fn close_stream(&mut self, stream_id: &str) -> bool {
        if let Some(mut ch) = self.streams.remove(stream_id) {
            ch.closed = true;
            ch.queue.clear();
            true
        } else {
            false
        }
    }

    pub fn close_for_run(&mut self, run_id: &str) -> usize {
        let ids: Vec<String> = self
            .streams
            .iter()
            .filter(|(_, ch)| ch.run_id == run_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &ids {
            self.close_stream(id);
        }
        ids.len()
    }

    pub fn close_all(&mut self) -> usize {
        let count = self.streams.len();
        self.streams.clear();
        count
    }
}
