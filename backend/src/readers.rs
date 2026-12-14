//! The agent's own log, read the way the zenius sidebar shows its agents.
//!
//! A reader goes through one log in order and keeps what spans its entries: when the entry before
//! was written (how long a stretch of thinking took), the calls still waiting for their results, the
//! element names of the window snapshots the agent read (so a click on "s000000eb:3" reads
//! Click button “Delete”), and whether a turn is going on. Its items are only ever added to: a result
//! comes as an "_update" item naming its step, and the step's own item changes too, for a page that
//! loads later.

use crate::json::{parse_bytes, parse_str, py_str, Map, Value, NULL};
use crate::labels::{
    after_task_marker, agy_verb, between, clean_user, cua_outcome, exec_label, short_path, step_item, stopped, texts_of,
    thought_title, unquote, Names,
};
use crate::obj;
use crate::py::{blank_bytes, first_line, iso_time, iso_time_str, is_space, one_line, strip};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

/// A long conversation is read from its last 48 MB.
pub const TRANSCRIPT_TAIL: u64 = 48 << 20;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Claude,
    Codex,
    Agy,
}

/// Python's `if t:` for a time.
fn set(t: Option<f64>) -> bool {
    matches!(t, Some(x) if x != 0.0)
}

/// `int((later - earlier) * 1000)`.
fn ms_between(earlier: f64, later: f64) -> i64 {
    ((later - earlier) * 1000.0) as i64
}

/// Where a reader's items go: the conversation's list, with the thoughts recorded as time only counted.
pub struct Sink<'a> {
    pub items: &'a mut Vec<Map>,
    pub not_recorded: &'a mut usize,
}

impl Sink<'_> {
    fn push(&mut self, item: Map) -> usize {
        if item.at("role").as_str() == Some("thinking") && !item.at("text").truthy() {
            *self.not_recorded += 1;
        }
        self.items.push(item);
        self.items.len() - 1
    }
}

fn note(text: &str, t: Option<f64>) -> Map {
    obj! { "role" => "note", "text" => text, "time" => t }
}

/// What spans one log's entries.
pub struct Reader {
    kind: Kind,
    home: String,
    /// When the entry before this one was written.
    pub last_t: Option<f64>,
    /// A call's id -> its step's place in the items, until its result comes (in the order they began).
    calls: Vec<(String, usize)>,
    names: Names,
    /// A turn is going on (Codex's and agy's logs say so).
    pub running: bool,
    n: u64,
    /// Codex: when the model was last asked.
    asked: Option<f64>,
    /// agy: a thought whose length is known once the next step begins.
    open_thought: Option<usize>,
}

impl Reader {
    pub fn new(kind: Kind, home: &str) -> Reader {
        Reader {
            kind,
            home: home.to_string(),
            last_t: None,
            calls: Vec::new(),
            names: Names::default(),
            running: false,
            n: 0,
            asked: None,
            open_thought: None,
        }
    }

    pub fn feed(&mut self, sink: &mut Sink, e: &Value) {
        match self.kind {
            Kind::Claude => self.claude(sink, e),
            Kind::Codex => self.codex(sink, e),
            Kind::Agy => self.agy(sink, e),
        }
    }

    fn call_index(&self, key: &str) -> Option<usize> {
        self.calls.iter().find(|(k, _)| k == key).map(|(_, i)| *i)
    }

    fn thought(&mut self, sink: &mut Sink, text: &str, t: Option<f64>, ms: Option<i64>) {
        let mut ms = ms;
        if ms.is_none() && set(t) && set(self.last_t) && t.unwrap() >= self.last_t.unwrap() {
            ms = Some(ms_between(self.last_t.unwrap(), t.unwrap()));
        }
        let text = strip(text);
        if text.is_empty() && ms.map_or(true, |m| m < 1000) {
            return;
        }
        self.n += 1;
        let title = if text.is_empty() { String::new() } else { thought_title(text) };
        sink.push(obj! { "role" => "thinking", "id" => format!("t{}", self.n), "text" => text, "title" => title, "ms" => ms, "time" => t });
    }

    fn begin(&mut self, sink: &mut Sink, key: String, mut item: Map) {
        item.insert("id", key.clone());
        item.insert("status", "running");
        item.insert("detail", "");
        item.insert("ms", Value::Null);
        let at = sink.push(item);
        match self.calls.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = at,
            None => self.calls.push((key, at)),
        }
    }

    fn end(&mut self, sink: &mut Sink, key: &str, status: &str, detail: &str, t: Option<f64>, ms: Option<i64>) {
        let pos = match self.calls.iter().position(|(k, _)| k == key) {
            Some(p) => p,
            None => return,
        };
        let (_, at) = self.calls.remove(pos);
        let item = &mut sink.items[at];
        let mut ms = ms;
        if ms.is_none() && set(t) {
            if let Some(began) = item.at("time").as_number().filter(|x| *x != 0.0) {
                if t.unwrap() >= began {
                    ms = Some(ms_between(began, t.unwrap()));
                }
            }
        }
        item.insert("status", status);
        item.insert("detail", detail);
        item.insert("ms", ms);
        let id = item.at("id").clone();
        sink.push(obj! { "role" => "_update", "id" => id, "status" => status, "detail" => detail, "ms" => ms });
    }

    fn stop_all(&mut self, sink: &mut Sink, t: Option<f64>) {
        let keys: Vec<String> = self.calls.iter().map(|(k, _)| k.clone()).collect();
        for k in keys {
            self.end(sink, &k, "stopped", "", t, None);
        }
    }

    /// What the agent is doing now: a step that runs, else thinking since its last entry.
    pub fn live(&self, items: &[Map], working: bool) -> Option<Map> {
        if !working {
            return None;
        }
        if let Some((_, at)) = self.calls.first() {
            let it = &items[*at];
            return Some(obj! { "phase" => "tool", "since" => it.at("time"), "label" => it.at("what") });
        }
        if set(self.last_t) {
            Some(obj! { "phase" => "think", "since" => self.last_t })
        } else {
            None
        }
    }

    // ── Claude Code: a message's thinking, words and calls are written when it ends, which is when
    // its first call starts; so a thought ends at its own entry's time and began at the entry before.

    fn claude(&mut self, sink: &mut Sink, e: &Value) {
        if !e.is_object() || e.get("isSidechain").truthy() {
            return;
        }
        let t = iso_time(e.get("timestamp"));
        self.claude_entry(sink, e, t);
        if set(t) {
            self.last_t = t;
        }
    }

    fn claude_entry(&mut self, sink: &mut Sink, e: &Value, t: Option<f64>) {
        let message = e.get("message");
        let content = match message {
            Value::Object(m) => m.at("content"),
            m if m.truthy() => return,
            _ => &NULL,
        };
        match e.get("type").as_str() {
            Some("user") => {
                if e.get("isMeta").truthy() {
                    return;
                }
                if e.get("isCompactSummary").truthy() {
                    sink.push(note("The earlier conversation was compacted into a summary here", t));
                    return;
                }
                let is_result = |b: &Value| b.is_object() && b.get("type").as_str() == Some("tool_result");
                if let Value::Array(blocks) = content {
                    if blocks.iter().any(is_result) {
                        for b in blocks.iter().filter(|b| is_result(b)) {
                            self.claude_result(sink, b, t);
                        }
                        return;
                    }
                }
                let text = match content {
                    Value::Str(s) => s.clone(),
                    Value::Array(blocks) => blocks
                        .iter()
                        .filter(|b| b.is_object() && b.get("type").as_str() == Some("text"))
                        .map(|b| b.get("text").as_str().unwrap_or(""))
                        .collect::<Vec<_>>()
                        .join("\n"),
                    _ => String::new(),
                };
                if let Some(text) = clean_user(&text) {
                    if text.starts_with("[Request interrupted by user") {
                        self.stop_all(sink, t);
                        sink.push(note("The user interrupted this turn", t));
                        return;
                    }
                    sink.push(obj! { "role" => "user", "text" => text, "time" => t });
                }
            }
            Some("assistant") => {
                if let Value::Array(blocks) = content {
                    for b in blocks {
                        if !b.is_object() {
                            continue;
                        }
                        let ty = b.get("type").as_str();
                        if ty == Some("text") && b.get("text").as_str().map_or(false, |s| !strip(s).is_empty()) {
                            sink.push(obj! { "role" => "assistant", "text" => b.get("text"), "time" => t });
                        } else if matches!(ty, Some("thinking") | Some("redacted_thinking")) {
                            let words = b.get("thinking").as_str().unwrap_or("");
                            self.thought(sink, words, t, None);
                        } else if ty == Some("tool_use") && b.get("name").as_str() != Some("ToolSearch") {
                            let item = step_item(b.get("name"), b.get("input"), t, &self.names, &self.home);
                            self.begin(sink, py_str(b.get("id")), item);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn claude_result(&mut self, sink: &mut Sink, b: &Value, t: Option<f64>) {
        let key = py_str(b.get("tool_use_id"));
        let at = match self.call_index(&key) {
            Some(i) => i,
            None => return,
        };
        let texts = texts_of(b.get("content"));
        let is_error = b.get("is_error").truthy();
        let (status, detail) = if sink.items[at].at("cua").truthy() {
            for text in &texts {
                self.names.learn(text);
            }
            cua_outcome(&texts, is_error)
        } else if is_error {
            let joined = texts.join("\n");
            (if stopped(&joined) { "stopped" } else { "failed" }, one_line(first_line(strip(&joined)), 160))
        } else {
            ("done", String::new())
        };
        let id = py_str(sink.items[at].at("id"));
        self.end(sink, &id, status, &detail, t, None);
    }

    // ── Codex: its turns begin and end in it, and its reasoning comes with a summary or none.

    fn codex(&mut self, sink: &mut Sink, e: &Value) {
        if !e.is_object() {
            return;
        }
        let t = iso_time(e.get("timestamp"));
        self.codex_entry(sink, e, t);
        if set(t) {
            self.last_t = t;
        }
    }

    fn codex_entry(&mut self, sink: &mut Sink, e: &Value, t: Option<f64>) {
        let p = match e.get("payload") {
            p @ Value::Object(_) => p,
            p if p.truthy() => return,
            _ => &NULL,
        };
        let kind = (e.get("type").as_str().unwrap_or("\0"), p.get("type").as_str().unwrap_or("\0"));
        match kind {
            ("event_msg", "task_started") => {
                self.running = true;
                self.asked = t;
            }
            ("event_msg", "task_complete") | ("event_msg", "turn_aborted") => {
                self.running = false;
                self.stop_all(sink, t);
            }
            ("response_item", "reasoning") => {
                let asked = self.asked.take();
                let ms = match (t, asked) {
                    (Some(now), Some(a)) if now != 0.0 && a != 0.0 && now >= a => ms_between(a, now),
                    _ => 0,
                };
                let mut parts: Vec<&str> = Vec::new();
                if let Value::Array(summary) = p.get("summary") {
                    for s in summary {
                        if s.is_object() {
                            let text = strip(s.get("text").as_str().unwrap_or(""));
                            if !text.is_empty() {
                                parts.push(text);
                            }
                        }
                    }
                }
                self.thought(sink, &parts.join("\n\n"), t, Some(ms));
            }
            ("event_msg", "item_completed") => {
                let it = match p.get("item") {
                    it @ Value::Object(_) => it,
                    it if it.truthy() => return,
                    _ => &NULL,
                };
                let text = match it.get("content") {
                    Value::Array(cs) => cs
                        .iter()
                        .filter(|c| c.is_object())
                        .map(|c| c.get("text").as_str().unwrap_or(""))
                        .collect::<Vec<_>>()
                        .join("\n"),
                    _ => String::new(),
                };
                if strip(&text).is_empty() {
                    return;
                }
                match it.get("type").as_str() {
                    // Raycast runs put the house rules before the task; show the task.
                    Some("UserMessage") => {
                        sink.push(obj! { "role" => "user", "text" => strip(after_task_marker(&text)), "time" => t });
                    }
                    Some("AgentMessage") => {
                        sink.push(obj! { "role" => "assistant", "text" => text, "time" => t });
                    }
                    _ => {}
                }
            }
            ("event_msg", ty @ ("user_message" | "agent_message")) if p.get("message").truthy() => {
                if ty == "user_message" {
                    self.asked = t;
                }
                let role = if ty == "user_message" { "user" } else { "assistant" };
                sink.push(obj! { "role" => role, "text" => p.get("message"), "time" => t });
            }
            ("response_item", "function_call") | ("response_item", "custom_tool_call") => {
                let empty = Value::Str(String::new());
                let body = p.get("input").or(p.get("arguments")).or(&empty);
                let item = if p.get("name").as_str() == Some("exec") {
                    // Codex's code mode: the calls are inside the script
                    let script = match body.as_str() {
                        Some(s) => s,
                        None => return,
                    };
                    let (what, cua) = exec_label(script);
                    obj! { "role" => "tool", "cua" => cua, "name" => "exec", "what" => what, "time" => t }
                } else {
                    let args = match body {
                        Value::Str(s) => parse_str(s).unwrap_or(Value::Object(Map::new())),
                        other => other.clone(),
                    };
                    let name = match p.get("name") {
                        Value::Str(s) => s.clone(),
                        n if n.truthy() => return,
                        _ => String::new(),
                    };
                    let name = match name.strip_prefix("mcp__cua_driver__") {
                        Some(rest) => format!("mcp__cua-driver__{}", rest),
                        None => name,
                    };
                    step_item(&Value::Str(name), &args, t, &self.names, &self.home)
                };
                let key = p.get("call_id").or(p.get("id"));
                self.begin(sink, py_str(key), item);
            }
            ("response_item", "function_call_output") | ("response_item", "custom_tool_call_output") => {
                let key = py_str(p.get("call_id"));
                let at = self.call_index(&key);
                self.asked = t; // the model is asked again with this result
                let at = match at {
                    Some(i) => i,
                    None => return,
                };
                let texts = texts_of(p.get("output"));
                let first = one_line(first_line(strip(&texts.join("\n"))), 160);
                if first.starts_with("Script running") {
                    return; // still going: its output comes later
                }
                let (status, detail) = if sink.items[at].at("name").as_str() == Some("exec") {
                    if first.starts_with("Script failed") {
                        ("failed", first)
                    } else {
                        ("done", String::new())
                    }
                } else if sink.items[at].at("cua").truthy() {
                    for text in &texts {
                        self.names.learn(text);
                    }
                    cua_outcome(&texts, false)
                } else {
                    ("done", String::new())
                };
                self.end(sink, &key, status, &detail, t, None);
            }
            _ => {}
        }
    }

    // ── agy: each step's time is when it began, so a thought's length is known once the step after
    // it begins (an "_update" then gives it). Each tool call's result is the next result step, in order.

    fn agy(&mut self, sink: &mut Sink, e: &Value) {
        if !e.is_object() {
            return;
        }
        let t = iso_time(e.get("created_at"));
        let mut update = None;
        if set(t) {
            if let Some(at) = self.open_thought.take() {
                let began = match sink.items[at].at("time").as_number() {
                    Some(b) => b,
                    None => return, // Python compares a time with None and gives up on the entry
                };
                if t.unwrap() >= began {
                    let ms = ms_between(began, t.unwrap());
                    sink.items[at].insert("ms", ms);
                    update = Some(obj! { "role" => "_update", "id" => sink.items[at].at("id"), "ms" => ms });
                }
            }
        }
        let content = match e.get("content") {
            Value::Str(s) => strip(s).to_string(),
            c if c.truthy() => return,
            _ => String::new(),
        };
        if let Some(u) = update {
            sink.push(u);
        }
        self.agy_entry(sink, e, t, &content);
    }

    fn agy_entry(&mut self, sink: &mut Sink, e: &Value, t: Option<f64>, content: &str) {
        match e.get("type").as_str() {
            Some("USER_INPUT") if !content.is_empty() => {
                self.running = true;
                // agy wraps what was typed in <USER_REQUEST> next to metadata and settings notes; Raycast
                // runs put the house rules before the task. Show the request, and of a Raycast run only the task.
                let request = between(content, "<USER_REQUEST>", "</USER_REQUEST>").unwrap_or(content);
                let text = strip(after_task_marker(request));
                if !text.is_empty() {
                    sink.push(obj! { "role" => "user", "text" => text, "time" => t });
                }
            }
            Some("PLANNER_RESPONSE") => {
                let calls = e.get("tool_calls");
                let words = strip(e.get("thinking").as_str().unwrap_or(""));
                if !words.is_empty() {
                    self.n += 1;
                    let th = obj! { "role" => "thinking", "id" => format!("t{}", self.n), "text" => words,
                        "title" => thought_title(words), "ms" => Value::Null, "time" => t };
                    let at = sink.push(th);
                    if calls.truthy() {
                        self.open_thought = Some(at); // its first call begins as it ends; an answer's end isn't written
                    }
                }
                if !content.is_empty() {
                    sink.push(obj! { "role" => "assistant", "text" => content, "time" => t });
                }
                if let Value::Array(list) = calls {
                    for call in list.iter().filter(|c| c.is_object()) {
                        self.n += 1;
                        let item = self.agy_step(call, t);
                        self.begin(sink, format!("a{}", self.n), item);
                    }
                }
                if !calls.truthy() {
                    self.running = false; // an answer with no calls ends the turn
                }
            }
            Some("GENERIC") if !self.calls.is_empty() => {
                let (key, at) = self.calls[0].clone();
                let mut content = content;
                let mut ms = None;
                if let Some((a, b, end)) = created_completed(content) {
                    ms = match (iso_time_str(a), iso_time_str(b)) {
                        (Some(a), Some(b)) if a != 0.0 && b != 0.0 && b >= a => Some(ms_between(a, b)),
                        _ => None,
                    };
                    content = &content[end..];
                }
                match e.get("status").as_str() {
                    Some("ERROR") => self.end(sink, &key, "failed", &one_line(first_line(content), 160), t, ms),
                    Some("CANCELED") => self.end(sink, &key, "stopped", "", t, ms),
                    _ if sink.items[at].at("cua").truthy() => {
                        self.names.learn(content);
                        let (status, detail) = cua_outcome(&[content.to_string()], false);
                        self.end(sink, &key, status, &detail, t, ms);
                    }
                    _ => self.end(sink, &key, "done", "", t, ms),
                }
            }
            Some("ERROR_MESSAGE") if !content.is_empty() => {
                sink.push(note(&format!("Error: {}", one_line(content, 200)), t));
            }
            _ => {}
        }
    }

    fn agy_step(&self, call: &Value, t: Option<f64>) -> Map {
        let name = call.get("name").or(&Value::Str(String::new())).clone();
        let args = match call.get("args") {
            a @ Value::Object(_) => a,
            _ => &NULL,
        };
        if name.as_str() == Some("call_mcp_tool") {
            // json.loads(Arguments or "{}"): anything but readable JSON text reads as no arguments
            let inner = match args.get("Arguments") {
                Value::Str(s) if !s.is_empty() => parse_str(s).unwrap_or(Value::Object(Map::new())),
                _ => Value::Object(Map::new()),
            };
            let tool = format!("mcp__{}__{}", py_str(&unquote(args.get("ServerName"))), py_str(&unquote(args.get("ToolName"))));
            return step_item(&Value::Str(tool), &inner, t, &self.names, &self.home);
        }
        let key = ["toolSummary", "Path", "query", "Prompt"].into_iter().find(|k| args.get(k).truthy());
        let what = key.map(|k| one_line(&py_str(&unquote(args.get(k))), 300)).unwrap_or_default();
        let tip = match what.strip_prefix(self.home.as_str()) {
            Some(rest) => format!("~{}", rest),
            None => what.clone(),
        };
        let what = if key == Some("Path") { short_path(&what, &self.home) } else { what };
        let verb = name.as_str().and_then(agy_verb).unwrap_or("");
        let words = format!("{} {}", verb, one_line(&what, 90));
        let words = strip(&words);
        obj! {
            "role" => "tool", "cua" => false, "name" => name.clone(), "tip" => tip,
            "what" => if words.is_empty() { name } else { Value::Str(words.to_string()) }, "time" => t,
        }
    }
}

/// `Created At: (\S+)\nCompleted At: (\S+)\n?` at the start: (created, completed, where the rest begins).
fn created_completed(content: &str) -> Option<(&str, &str, usize)> {
    let rest = content.strip_prefix("Created At: ")?;
    let n1 = rest.find(is_space).unwrap_or(rest.len());
    if n1 == 0 {
        return None;
    }
    let rest2 = rest[n1..].strip_prefix("\nCompleted At: ")?;
    let n2 = rest2.find(is_space).unwrap_or(rest2.len());
    if n2 == 0 {
        return None;
    }
    let mut end = content.len() - rest2.len() + n2;
    if content[end..].starts_with('\n') {
        end += 1;
    }
    Some((&rest[..n1], &rest2[..n2], end))
}

/// A conversation file read incrementally (a long one from its last TRANSCRIPT_TAIL bytes).
pub struct Transcript {
    path: String,
    kind: Kind,
    home: String,
    pub reader: Reader,
    offset: u64,
    pub items: Vec<Map>,
    pub cut: bool,
    pub not_recorded: usize,
}

impl Transcript {
    pub fn new(path: &str, kind: Kind, home: &str) -> Transcript {
        Transcript {
            path: path.to_string(),
            kind,
            home: home.to_string(),
            reader: Reader::new(kind, home),
            offset: 0,
            items: Vec::new(),
            cut: false,
            not_recorded: 0,
        }
    }

    pub fn update(&mut self) {
        let size = match std::fs::metadata(&self.path) {
            Ok(m) => m.len(),
            Err(_) => return,
        };
        if size < self.offset {
            self.offset = 0;
            self.items.clear();
            self.not_recorded = 0;
            self.reader = Reader::new(self.kind, &self.home);
        }
        let mut f = match File::open(&self.path) {
            Ok(f) => f,
            Err(_) => return,
        };
        let mut data = Vec::new();
        let mut from = 0usize;
        if self.offset == 0 && size > TRANSCRIPT_TAIL {
            let start = size - TRANSCRIPT_TAIL;
            if f.seek(SeekFrom::Start(start)).is_err() || f.read_to_end(&mut data).is_err() {
                return;
            }
            from = memchr::memchr(b'\n', &data).map_or(data.len(), |i| i + 1); // the line cut in two
            self.cut = true;
            self.offset = start + from as u64;
        } else if f.seek(SeekFrom::Start(self.offset)).is_err() || f.read_to_end(&mut data).is_err() {
            return;
        }
        let data = &data[from..];
        let end = match memchr::memrchr(b'\n', data) {
            Some(i) => i,
            None => return,
        };
        self.offset += end as u64 + 1;
        let mut sink = Sink { items: &mut self.items, not_recorded: &mut self.not_recorded };
        let mut start = 0;
        for nl in memchr::memchr_iter(b'\n', &data[..=end]) {
            let raw = &data[start..nl];
            start = nl + 1;
            if blank_bytes(raw) {
                continue;
            }
            if let Some(v) = parse_bytes(raw) {
                self.reader.feed(&mut sink, &v);
            }
        }
    }
}
