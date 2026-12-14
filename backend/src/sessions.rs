//! Which agents are at work and where their conversations are.
//!
//! - The state files ~/.local/bin/cua-mcp-tap keeps in ~/Library/Caches/deskmate/agents/ (a finished
//!   run's file stays ten minutes, then this service deletes it).
//! - Claude Code sessions whose cua-driver doesn't go through the tap, found from their transcripts
//!   (~/.claude/projects), live or finished.
//! - Any other session the cursor feed reports, listed by its session label.
//! - The conversation: Claude Code transcripts, Codex rollouts (~/.codex/sessions), agy's step
//!   transcripts, and for anything else the Raycast run's log plus the actions the tap or feed saw.

use crate::app::{lock, ActionLog, App, KEEP_ENDED, RECENT};
use crate::daemon::feed_cursors;
use crate::json::{parse_bytes, parse_str, py_str, Key, Map, Value, NULL};
use crate::labels::{cua_tool, describe, quiet, same_label, window_of};
use crate::obj;
use crate::py::{iso_time, mktime_lstart, now, py_int, strip};
use crate::readers::{Kind, Transcript};
use memchr::memmem;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// ───────────────────────── files ─────────────────────────

/// Entries of `dir` in the order the directory lists them, as glob's `*` sees them (names starting
/// with a dot left out), optionally only directories (following links).
pub fn list_dir(dir: &str, dirs_only: bool, matches: impl Fn(&str) -> bool) -> Vec<String> {
    let mut out = Vec::new();
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return out,
    };
    for entry in rd.flatten() {
        let name = match entry.file_name().to_str() {
            Some(n) => n.to_string(),
            None => continue,
        };
        if name.starts_with('.') || !matches(&name) {
            continue;
        }
        let path = format!("{}/{}", dir, name);
        if dirs_only {
            let is_dir = match entry.file_type() {
                Ok(t) if t.is_dir() => true,
                Ok(t) if t.is_symlink() => std::fs::metadata(&path).map_or(false, |m| m.is_dir()),
                _ => false,
            };
            if !is_dir {
                continue;
            }
        }
        out.push(path);
    }
    out
}

fn lexists(p: &str) -> bool {
    std::fs::symlink_metadata(p).is_ok()
}

/// `os.path.getmtime`.
pub fn mtime(p: &str) -> Option<f64> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::metadata(p).ok()?;
    Some(m.mtime() as f64 + m.mtime_nsec() as f64 * 1e-9)
}

/// `json.load(open(path))`.
pub fn read_json_file(p: &str) -> Option<Value> {
    let bytes = std::fs::read(p).ok()?;
    parse_str(std::str::from_utf8(&bytes).ok()?)
}

/// `json.loads(open(path).readline())`: the first line, as text mode reads it.
fn first_line_json(p: &str) -> Option<Value> {
    let mut f = File::open(p).ok()?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 65536];
    loop {
        let n = f.read(&mut chunk).ok()?;
        if n == 0 {
            break;
        }
        let at = buf.len();
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = memchr::memchr2(b'\n', b'\r', &buf[at..]) {
            buf.truncate(at + i);
            break;
        }
    }
    parse_str(std::str::from_utf8(&buf).ok()?)
}

/// Runs a short command and gives its output, or None if it fails or takes longer than `timeout`.
pub fn run(program: &str, args: &[&str], timeout: f64) -> Option<(bool, String)> {
    let mut child = Command::new(program).args(args).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    let deadline = Instant::now() + Duration::from_secs_f64(timeout);
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let mut out = Vec::new();
    child.stdout.take()?.read_to_end(&mut out).ok()?;
    Some((status.success(), String::from_utf8(out).ok()?))
}

/// When a process started, from `ps -o lstart=`.
fn ps_started(pid_arg: &str) -> Option<f64> {
    let (_, out) = run("ps", &["-o", "lstart=", "-p", pid_arg], 2.0)?;
    mktime_lstart(strip(&out))
}

/// `os.kill(int(pid), 0)` says the process is there (or isn't ours to signal).
pub fn alive(pid: &Value) -> bool {
    let p = match py_int(pid) {
        Some(p) if p >= i32::MIN as i64 && p <= i32::MAX as i64 => p,
        _ => return false,
    };
    if unsafe { libc::kill(p as libc::pid_t, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// `"%d" % v`: None when Python would raise.
fn pct_d(v: &Value) -> Option<i64> {
    match v {
        Value::Int(i) => Some(*i),
        Value::Bool(b) => Some(*b as i64),
        Value::Float(f) if f.is_finite() => Some(f.trunc() as i64),
        _ => None,
    }
}

/// `v or 0` as a number.
fn num_or_0(v: &Value) -> f64 {
    if v.truthy() {
        v.as_number().unwrap_or(0.0)
    } else {
        0.0
    }
}

// ───────────────────────── Claude Code ─────────────────────────

/// ~/.claude/sessions/<pid>.json of a running Claude Code.
pub fn claude_session(app: &App, pid: &Value) -> Option<Value> {
    let p = py_int(pid)?;
    read_json_file(&format!("{}/{}.json", app.paths.claude_sessions, p)).filter(|v| v.is_object())
}

pub fn claude_transcript(app: &App, session_id: &Value, cwd: &Value) -> Option<String> {
    if !session_id.truthy() {
        return None;
    }
    let sid = session_id.as_str()?;
    if cwd.truthy() {
        if let Some(c) = cwd.as_str() {
            let p = format!("{}/{}/{}.jsonl", app.paths.claude_projects, crate::py::dashed(c), sid);
            if Path::new(&p).exists() {
                return Some(p);
            }
        }
    }
    let file = format!("{}.jsonl", sid);
    list_dir(&app.paths.claude_projects, true, |_| true)
        .into_iter()
        .map(|d| format!("{}/{}", d, file))
        .find(|p| lexists(p))
}

/// Claude Code transcripts written within RECENT, looked up at most every 10 seconds.
fn recent_transcripts(app: &App, now: f64) -> Vec<String> {
    let mut c = lock(&app.caches.recent);
    if now - c.0 > 10.0 {
        let mut paths = Vec::new();
        for d in list_dir(&app.paths.claude_projects, true, |_| true) {
            for p in list_dir(&d, false, |n| n.ends_with(".jsonl")) {
                if let Some(m) = mtime(&p) {
                    if now - m <= RECENT {
                        paths.push(p);
                    }
                }
            }
        }
        *c = (now, paths);
    }
    c.1.clone()
}

/// A Claude Code session's name, read from its transcript: the one the person gave it (/rename: its
/// custom-title and agent-name entries) over the one Claude Code made up for it (its ai-title
/// entries). The latest of each wins.
pub fn transcript_title(app: &App, path: &str) -> Value {
    let size = match std::fs::metadata(path) {
        Ok(m) => m.len(),
        Err(_) => return Value::Null,
    };
    if let Some((s, t)) = lock(&app.caches.titles).get(path) {
        if *s == size {
            return t.clone();
        }
    }
    let (mut title, mut made_up) = (Value::Null, Value::Null);
    if let Ok(mut f) = File::open(path) {
        let markers = [b"\"custom-title\"".as_slice(), b"\"agent-name\"", b"\"ai-title\""];
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = vec![0u8; 8 << 20];
        let mut eof = false;
        while !eof {
            let n = f.read(&mut chunk).unwrap_or(0);
            if n == 0 {
                eof = true;
            } else {
                buf.extend_from_slice(&chunk[..n]);
            }
            // The complete lines so far (at the end, the last line too).
            let upto = if eof { buf.len() } else { memchr::memrchr(b'\n', &buf).map_or(0, |i| i + 1) };
            let region = &buf[..upto];
            let mut starts: Vec<usize> = Vec::new();
            for m in markers {
                for hit in memmem::find_iter(region, m) {
                    starts.push(memchr::memrchr(b'\n', &region[..hit]).map_or(0, |i| i + 1));
                }
            }
            starts.sort_unstable();
            starts.dedup();
            for s in starts {
                let e = memchr::memchr(b'\n', &region[s..]).map_or(region.len(), |i| s + i + 1);
                let e = match parse_bytes(&region[s..e]) {
                    Some(e) if e.is_object() => e,
                    _ => continue,
                };
                if e.get("type").as_str() == Some("ai-title") {
                    if e.get("aiTitle").truthy() {
                        made_up = e.get("aiTitle").clone();
                    }
                } else {
                    let t = e.get("customTitle").or(e.get("agentName"));
                    if t.truthy() {
                        title = t.clone();
                    }
                }
            }
            buf.drain(..upto);
        }
    }
    let title = if title.truthy() { title } else { made_up };
    lock(&app.caches.titles).insert(path.to_string(), (size, title.clone()));
    title
}

/// The latest cua-driver call in a Claude transcript that named a window, plus recent actions.
pub fn last_cua_call(app: &App, path: &str) -> Option<Map> {
    let size = std::fs::metadata(path).ok()?.len();
    if let Some((s, hit)) = lock(&app.caches.last_cua).get(path) {
        if *s == size {
            return hit.clone();
        }
    }
    let mut f = File::open(path).ok()?;
    f.seek(SeekFrom::Start(size.saturating_sub(2 << 20))).ok()?;
    let mut data = Vec::new();
    f.read_to_end(&mut data).ok()?;
    let (mut found, mut events): (Option<Map>, Vec<Value>) = (None, Vec::new());
    let empty = Value::Object(Map::new());
    for raw in data.split(|&c| c == b'\n').rev() {
        if memmem::find(raw, b"mcp__cua").is_none() {
            continue;
        }
        let e = match parse_bytes(raw) {
            Some(e) if e.is_object() => e,
            _ => continue,
        };
        if e.get("isSidechain").truthy() {
            continue;
        }
        let content = match e.get("message") {
            m @ Value::Object(_) => m.get("content"),
            _ => &NULL,
        };
        if let Value::Array(blocks) = content {
            for b in blocks.iter().rev() {
                if !b.is_object() || b.get("type").as_str() != Some("tool_use") {
                    continue;
                }
                let tool = match cua_tool(b.get("name").as_str().unwrap_or("")) {
                    Some(t) => t,
                    None => continue,
                };
                let args = if b.get("input").is_object() { b.get("input") } else { &empty };
                let t = match iso_time(e.get("timestamp")) {
                    Some(x) if x != 0.0 => Value::Float(x),
                    _ => Value::Int(0),
                };
                let (mut pid, mut wid) = window_of(args);
                if tool == "run_steps" {
                    if let Value::Array(steps) = args.get("steps") {
                        for step in steps {
                            if step.is_object() && step.get("args").is_object() {
                                let (sp, sw) = window_of(step.get("args"));
                                if sp.truthy() {
                                    pid = sp;
                                    wid = sw;
                                }
                            }
                        }
                    }
                }
                if events.len() < 12 && !quiet(tool) {
                    events.push(Value::Object(obj! {
                        "time" => t.clone(), "tool" => tool, "what" => describe(tool, args), "session" => args.get("session"),
                    }));
                }
                if found.is_none() && pid.truthy() {
                    found = Some(obj! { "time" => t, "tool" => tool, "session" => args.get("session"), "pid" => pid, "window_id" => wid });
                }
            }
        }
        if found.is_some() && events.len() >= 12 {
            break;
        }
    }
    let result = found.map(|mut f| {
        events.reverse();
        f.insert("events", events);
        f
    });
    lock(&app.caches.last_cua).insert(path.to_string(), (size, result.clone()));
    result
}

fn last_of(hit: &Map) -> Map {
    let mut m = Map::new();
    for k in ["time", "tool", "session", "pid", "window_id"] {
        m.insert(k, hit.at(k));
    }
    m
}

// ───────────────────────── Codex and agy ─────────────────────────

/// The rollout file of a running Codex process: same folder, started after the process.
fn codex_rollout(app: &App, pid: &Value, cwd: &Value) -> Option<String> {
    let key = (Key::of(pid), Key::of(cwd));
    if let Some((t, hit)) = lock(&app.caches.rollouts).get(&key) {
        if now() - t < 10.0 {
            return hit.clone();
        }
    }
    let started = ps_started(&py_str(pid)).unwrap_or(0.0);
    let mut best: Option<(String, f64)> = None;
    for day in 0..2 {
        let folder = match crate::py::day_folder(now() - day as f64 * 86400.0) {
            Some(f) => f,
            None => continue,
        };
        let dir = format!("{}/{}", app.paths.codex_sessions, folder);
        for f in list_dir(&dir, false, |n| n.starts_with("rollout-") && n.ends_with(".jsonl") && n.len() >= 14) {
            let m = match mtime(&f) {
                Some(m) => m,
                None => continue,
            };
            if m < started {
                continue;
            }
            let meta = match first_line_json(&f) {
                Some(v) if v.is_object() => v.get("payload").clone(),
                _ => continue,
            };
            if cwd.truthy() && !crate::json::py_eq(meta.get("cwd"), cwd) {
                continue;
            }
            let begun = iso_time(meta.get("timestamp")).unwrap_or(0.0);
            if begun < started - 10.0 {
                continue;
            }
            if best.as_ref().map_or(true, |(_, bm)| m > *bm) {
                best = Some((f, m));
            }
        }
    }
    let best = best.map(|(f, _)| f);
    lock(&app.caches.rollouts).insert(key, (now(), best.clone()));
    best
}

fn process_started(app: &App, pid: &Value) -> Option<f64> {
    let key = Key::of(pid);
    if let Some((s, t)) = lock(&app.caches.started).get(&key) {
        if now() - t < 60.0 {
            return *s;
        }
    }
    let start = py_int(pid).and_then(|p| ps_started(&p.to_string()));
    lock(&app.caches.started).insert(key, (start, now()));
    start
}

/// The step transcript of the agy conversation a process (or a finished Raycast run) worked in: the
/// first one begun after it started.
fn agy_transcript(app: &App, pid: &Value, started: &Value) -> Option<String> {
    let from_pid = if pid.truthy() { process_started(app, pid).filter(|s| *s != 0.0) } else { None };
    let start = match from_pid {
        Some(s) => s,
        None => match started.as_number() {
            Some(s) if started.truthy() => s,
            _ => return None,
        },
    };
    if let Some((t, hit)) = lock(&app.caches.agy_paths).get(&start.to_bits()) {
        if hit.is_some() || now() - t < 5.0 {
            return hit.clone();
        }
    }
    let mut best: Option<(f64, String)> = None;
    for d in list_dir(&app.paths.agy_brain, true, |_| true) {
        let logs = format!("{}/.system_generated/logs", d);
        if !lexists(&logs) {
            continue;
        }
        let mut f = format!("{}/transcript_full.jsonl", logs);
        if !Path::new(&f).exists() {
            f = format!("{}/transcript.jsonl", logs);
        }
        let m = match mtime(&f) {
            Some(m) => m,
            None => continue,
        };
        if m < start - 10.0 {
            continue;
        }
        let begun = match first_line_json(&f) {
            Some(v) if v.is_object() => iso_time(v.get("created_at")).unwrap_or(0.0),
            _ => continue,
        };
        if begun >= start - 10.0 && best.as_ref().map_or(true, |(b, _)| begun < *b) {
            best = Some((begun, f));
        }
    }
    let best = best.map(|(_, f)| f);
    lock(&app.caches.agy_paths).insert(start.to_bits(), (now(), best.clone()));
    best
}

// ───────────────────────── the agent list ─────────────────────────

const PALETTE: [&str; 9] = ["#a78bfa", "#f472b6", "#34d399", "#f59e0b", "#22d3ee", "#c026d3", "#ef4444", "#a3e635", "#3b82f6"];
const DEFAULT_COLOR: &str = "#34d399";

fn agent_name(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "claude" => "Claude",
        "codex" => "Codex",
        "agy" => "agy",
        "gemini" => "Gemini",
        "cua" => "Agent",
        _ => return None,
    })
}

/// The agent cursor's color is the cua-driver palette entry named by the session label's last digit.
fn color_of(session: &str) -> &'static str {
    let s = session.strip_suffix('\n').unwrap_or(session);
    let mut it = s.chars().rev();
    match (it.next(), it.next()) {
        (Some(d @ '1'..='9'), Some('-')) => PALETTE[(d as u8 - b'1') as usize],
        _ => DEFAULT_COLOR,
    }
}

fn chars_between(s: &str, from: usize, to: usize) -> String {
    s.chars().skip(from).take(to.saturating_sub(from)).collect()
}

fn label_of(app: &App, a: &Map) -> (String, &'static str) {
    let session_v = a.at("last").get("session");
    let session = if session_v.truthy() { py_str(session_v) } else { String::new() };
    let color = color_of(&session);
    let kind = if a.at("agent").truthy() { py_str(a.at("agent")) } else { "agent".to_string() };
    let name = agent_name(&kind).map(String::from).unwrap_or_else(|| kind.clone());
    if a.at("feed_only").truthy() {
        return (format!("cua-driver · {}", if session.is_empty() { "unnamed session" } else { &session }), color);
    }
    if a.at("run").truthy() {
        // started by the Raycast Agent command: …/20261208-142406-claude
        let run = py_str(a.at("run"));
        let base = run.rsplit('/').next().unwrap_or("");
        return (format!("{} · Raycast {}:{}", name, chars_between(base, 9, 11), chars_between(base, 11, 13)), color);
    }
    if kind == "claude" {
        if let Some(cs) = claude_session(app, a.at("agent_pid")) {
            if cs.get("name").truthy() {
                return (format!("{} · {}", name, py_str(cs.get("name"))), color);
            }
        }
        if a.at("title").truthy() {
            return (format!("{} · {}", name, py_str(a.at("title"))), color);
        }
    }
    (name, color)
}

/// The pid owning a window, from list_windows (looked up again after two seconds).
fn pid_of_window(app: &App, wid: &Value) -> Value {
    let key = Key::of(wid);
    let mut c = lock(&app.caches.window_pids);
    if now() - c.0 > 2.0 || !c.1.contains_key(&key) {
        let (sc, _) = app.driver.call("list_windows", Map::new(), 10.0);
        let mut map = std::collections::HashMap::new();
        if let Some(Value::Array(ws)) = sc.as_ref().map(|s| s.get("windows")) {
            for w in ws {
                map.insert(Key::of(w.get("window_id")), w.get("pid").clone());
            }
        }
        *c = (now(), map);
    }
    c.1.get(&key).cloned().unwrap_or(Value::Null)
}

struct Found(Vec<(Key, Map)>);

impl Found {
    fn get(&self, k: &Key) -> Option<&Map> {
        self.0.iter().find(|(x, _)| x == k).map(|(_, a)| a)
    }
    /// `found[k] = a`: an existing key keeps its place.
    fn put(&mut self, k: Key, a: Map) {
        match self.0.iter_mut().find(|(x, _)| *x == k) {
            Some(slot) => slot.1 = a,
            None => self.0.push((k, a)),
        }
    }
}

/// Agents that have worked a window recently, the most recently busy first (looked up again after 0.4 s).
pub fn agents(app: &App) -> Arc<Vec<Map>> {
    let mut c = lock(&app.caches.agents);
    if now() - c.0 < 0.4 {
        return c.1.clone();
    }
    let t = now();
    let list = Arc::new(find_agents(app, t));
    *c = (t, list.clone());
    list
}

fn find_agents(app: &App, now: f64) -> Vec<Map> {
    let mut found = Found(Vec::new());
    // The tap's state files.
    for f in list_dir(&app.paths.state_dir, false, |n| n.ends_with(".json")) {
        let s = match read_json_file(&f) {
            Some(Value::Object(s)) => s,
            _ => continue,
        };
        let mut ended = s.at("ended").clone();
        if !ended.truthy() && !alive(s.at("tap_pid")) {
            ended = mtime(&f).map_or(Value::Null, Value::Float); // the tap was killed before it could say so
        }
        if let Some(e) = ended.as_number().filter(|_| ended.truthy()) {
            if now - e > KEEP_ENDED {
                if !app.keep_ended {
                    let _ = std::fs::remove_file(&f);
                }
                continue;
            }
        }
        if !s.at("last").truthy() || now - num_or_0(s.at("busy")) > RECENT {
            continue;
        }
        let tap = match pct_d(s.at("tap_pid")) {
            Some(t) => t,
            None => continue,
        };
        let mut a = s.clone();
        a.insert("id", format!("tap-{}", tap));
        a.insert("tapped", true);
        a.insert("ended", ended);
        let key = Key::of(s.at("agent_pid"));
        let replace = match found.get(&key) {
            Some(old) => num_or_0(a.at("busy")) > num_or_0(old.at("busy")),
            None => true,
        };
        if replace {
            found.put(key, a);
        }
    }
    // Claude Code sessions whose cua-driver doesn't go through the tap: read the transcript instead.
    let mut seen: Vec<String> = Vec::new();
    for f in list_dir(&app.paths.claude_sessions, false, |n| n.ends_with(".json")) {
        let cs = match read_json_file(&f) {
            Some(v) if v.is_object() => v,
            _ => continue,
        };
        let pid = cs.get("pid");
        if !pid.truthy() || !alive(pid) {
            continue;
        }
        if let Some(sid) = cs.get("sessionId").as_str() {
            seen.push(sid.to_string());
        }
        // A task the app started itself shows under its tasks while it runs.
        if found.get(&Key::of(pid)).is_some() || cs.get("cwd").as_str() == Some(app.paths.app_agents_dir.as_str()) {
            continue;
        }
        let path = match claude_transcript(app, cs.get("sessionId"), cs.get("cwd")) {
            Some(p) => p,
            None => continue,
        };
        if mtime(&path).map_or(true, |m| now - m > RECENT) {
            continue;
        }
        let hit = match last_cua_call(app, &path) {
            Some(h) => h,
            None => continue,
        };
        if now - num_or_0(hit.at("time")) > RECENT {
            continue;
        }
        let n = match pct_d(pid) {
            Some(n) => n,
            None => continue,
        };
        found.put(Key::of(pid), obj! {
            "id" => format!("claude-{}", n), "agent" => "claude", "agent_pid" => pid, "busy" => hit.at("time"),
            "last" => last_of(&hit), "cursor" => Value::Null, "events" => hit.at("events"), "tapped" => false,
            "cwd" => cs.get("cwd"), "claude_session_id" => cs.get("sessionId"),
        });
    }
    // Claude Code sessions that have ended: their session file goes with the process, their transcript
    // stays. One that used cua-driver within RECENT is still listed, as finished, so it can be read back.
    for (_, a) in &found.0 {
        if let Some(sid) = a.at("claude_session_id").as_str() {
            seen.push(sid.to_string());
        }
    }
    for path in recent_transcripts(app, now) {
        let (dir, file) = path.rsplit_once('/').unwrap_or(("", &path));
        let sid = &file[..file.len() - ".jsonl".len()];
        // Tasks the app started are the app's to list, ended or not.
        if seen.iter().any(|s| s == sid) || dir == app.paths.app_transcripts {
            continue;
        }
        let hit = match last_cua_call(app, &path) {
            Some(h) => h,
            None => continue,
        };
        if now - num_or_0(hit.at("time")) > RECENT {
            continue;
        }
        let id = format!("claude-{}", sid);
        found.put(Key::Str(id.clone()), obj! {
            "id" => id, "agent" => "claude", "agent_pid" => Value::Null, "busy" => hit.at("time"),
            "last" => last_of(&hit), "cursor" => Value::Null, "events" => hit.at("events"), "tapped" => false,
            "claude_session_id" => sid, "transcript" => path.as_str(), "title" => transcript_title(app, &path),
            "ended" => mtime(&path),
        });
    }
    // Sessions only the cursor feed knows: no tap, no transcript this service can read.
    let known: Vec<Value> = found.0.iter().map(|(_, a)| a.at("last").get("session").clone()).collect();
    for c in feed_cursors(&app.feeds) {
        if !c.window_id.truthy() || c.active == 0.0 || now - c.active > RECENT {
            continue;
        }
        if known.iter().any(|k| same_label(&c.label, k)) {
            continue;
        }
        if let Some(e) = c.ended.filter(|e| *e != 0.0) {
            if now - e > KEEP_ENDED {
                continue;
            }
        }
        let pid = pid_of_window(app, &c.window_id);
        if !pid.truthy() {
            continue;
        }
        let key = format!("feed-{}-{}", c.feed, py_str(&c.n));
        found.put(Key::Str(key.clone()), obj! {
            "id" => key, "agent" => "cua", "agent_pid" => Value::Null, "busy" => c.active, "feed_only" => true,
            "last" => obj! { "time" => c.active, "tool" => c.action.clone(), "session" => c.label.clone(), "pid" => pid, "window_id" => c.window_id.clone() },
            "cursor" => Value::Null, "events" => c.events.clone(), "tapped" => false, "ended" => c.ended,
        });
    }
    // Agents still at work first, then finished runs; the most recently busy first within each.
    let mut out: Vec<Map> = found.0.into_iter().map(|(_, a)| a).collect();
    let key = |a: &Map| (!a.at("ended").truthy(), num_or_0(a.at("busy")));
    out.sort_by(|a, b| key(b).partial_cmp(&key(a)).unwrap_or(std::cmp::Ordering::Equal));
    for a in &mut out {
        let (label, color) = label_of(app, a);
        a.insert("label", label);
        a.insert("color", color);
    }
    out
}

/// The agent asked for, else the busiest.
pub fn pick(app: &App, want: Option<&str>) -> (Arc<Vec<Map>>, Option<Map>) {
    let list = agents(app);
    let sel = list.iter().find(|a| want.is_some() && a.at("id").as_str() == want).or(list.first()).cloned();
    (list, sel)
}

// ───────────────────────── conversations ─────────────────────────

fn run_log_text(a: &Map) -> Option<String> {
    if !a.at("run").truthy() {
        return None;
    }
    let log = format!("{}.log", py_str(a.at("run")));
    let bytes = std::fs::read(&log).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    Some(text.replace("\r\n", "\n").replace('\r', "\n"))
}

fn run_log_task(a: &Map) -> Option<String> {
    let text = run_log_text(a)?;
    text.split('\n').find_map(|line| line.strip_prefix("task: ").map(String::from))
}

fn run_log_result(a: &Map) -> Option<String> {
    let text = run_log_text(a)?;
    let marker = "----- 结果 -----";
    let after = &text[text.find(marker)? + marker.len()..];
    let body = match after.rfind("\n[") {
        Some(i) => &after[..i],
        None => after,
    };
    Some(strip(body).to_string())
}

fn run_log_head(a: &Map) -> Map {
    if let Some(task) = run_log_task(a).filter(|t| !t.is_empty()) {
        return obj! { "role" => "user", "text" => task, "time" => a.at("started") };
    }
    let text = if a.at("feed_only").truthy() {
        "This cursor doesn't belong to a Claude, Codex or agy session on this Mac, so its conversation and thinking \
         can't be shown. Below are the actions it took through cua-driver"
            .to_string()
    } else {
        let name = a.at("agent").as_str().and_then(agent_name).unwrap_or("this agent");
        format!("Can't see {}'s conversation. Below are the actions it took", name)
    };
    obj! { "role" => "note", "text" => text, "time" => a.at("started") }
}

/// An agent whose conversation the service can't read: the Raycast task, the actions, the result.
/// Kept per agent and only ever added to; the feed and the tap themselves keep only recent actions.
fn run_log_items<R>(app: &App, a: &Map, f: impl FnOnce(&[Map]) -> R) -> R {
    let mut logs = lock(&app.caches.action_logs);
    let kept: &mut ActionLog = logs.entry(Key::of(a.at("id"))).or_default();
    if kept.items.is_empty() {
        kept.items.push(run_log_head(a));
    }
    if let Value::Array(events) = a.at("events") {
        for ev in events.iter().filter(|e| e.is_object()) {
            let key = (Key::of(ev.get("time")), Key::of(ev.get("tool")), Key::of(ev.get("what")));
            if !kept.seen.contains(&key) {
                kept.seen.push(key);
                kept.items.push(obj! { "role" => "tool", "cua" => true, "name" => ev.get("tool"), "what" => ev.get("what"), "time" => ev.get("time") });
            }
        }
    }
    if !kept.done {
        if let Some(result) = run_log_result(a).filter(|r| !r.is_empty()) {
            kept.items.push(obj! { "role" => "assistant", "text" => result, "time" => Value::Null });
            kept.done = true;
        }
    }
    f(&kept.items)
}

fn not_recorded_note(kind: Option<&str>, n: usize) -> Option<String> {
    match kind {
        Some("claude") => Some(format!("Thinking recorded as time only: {}. Claude Code leaves thinking out of its log unless thinking summaries are on (CLAUDE_CODE_THINKING_DISPLAY=summarized, which the zenius sidebar sets for its own Claude).", n)),
        Some("codex") => Some(format!("Reasoning recorded as time only: {}. Codex stores its reasoning encrypted, so only the parts with a summary can be shown (set model_reasoning_summary to get one for every part).", n)),
        _ => None,
    }
}

/// One agent's conversation: `f` gets its items, a note about them, and what it does now (or None).
pub fn conversation<R>(app: &App, a: &Map, f: impl FnOnce(&[Map], Option<String>, Option<Map>) -> R) -> R {
    let kind = a.at("agent").as_str();
    let pid = a.at("agent_pid");
    let (path, reader) = match kind {
        Some("claude") => {
            let mut path = claude_session(app, pid).and_then(|cs| claude_transcript(app, cs.get("sessionId"), cs.get("cwd")));
            if path.is_none() {
                path = a.at("transcript").as_str().filter(|s| !s.is_empty()).map(String::from);
            }
            if path.is_none() {
                path = claude_transcript(app, a.at("claude_session_id"), a.at("claude_project_dir").or(a.at("cwd")));
            }
            (path, Kind::Claude)
        }
        Some("codex") => (codex_rollout(app, pid, a.at("cwd")), Kind::Codex),
        Some("agy") | Some("gemini") => (agy_transcript(app, pid, a.at("started")), Kind::Agy),
        _ => (None, Kind::Claude),
    };
    let path = match path {
        Some(p) => p,
        None => return run_log_items(app, a, |items| f(items, None, None)),
    };
    let tr = lock(&app.caches.transcripts)
        .entry(path.clone())
        .or_insert_with(|| Arc::new(Mutex::new(Transcript::new(&path, reader, &app.home))))
        .clone();
    let mut tr = lock(&tr);
    tr.update();
    let mut notes: Vec<String> = Vec::new();
    if tr.cut {
        notes.push("Showing only the most recent part".into());
    }
    if tr.not_recorded > 0 {
        notes.extend(not_recorded_note(kind, tr.not_recorded));
    }
    // Working: Claude Code says so in its session file; a Raycast run works while its process lives;
    // Codex's and agy's logs say when a turn begins and ends.
    let working = if kind == Some("claude") {
        match claude_session(app, pid) {
            Some(cs) if cs.get("status").truthy() => cs.get("status").as_str() == Some("busy"),
            _ => alive(pid) && !a.at("ended").truthy(),
        }
    } else {
        tr.reader.running && if pid.truthy() { alive(pid) } else { !a.at("ended").truthy() }
    };
    let live = tr.reader.live(&tr.items, working);
    let note = if notes.is_empty() { None } else { Some(notes.join("; ")) };
    f(&tr.items, note, live)
}
