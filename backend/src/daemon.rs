//! The patched cua-driver daemons' Unix sockets (line-delimited JSON): the person's own connection
//! (control_state, agent_windows and the human_* methods) and the read-only cursor feed. Neither
//! names a session: the daemon gives the person's connection a session of its own and marks every
//! call human-origin, so no agent cursor is drawn for it and the feed never shows it.

use crate::app::lock;
use crate::json::{dumps, parse_bytes, py_eq, Key, Map, Value};
use crate::obj;
use crate::py::{now, os_error, parse_int};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

pub const FEED_RETRY: f64 = 10.0; // look again this often for a daemon that has started or been replaced

pub fn socket_path(home: &str, ns: &str) -> PathBuf {
    PathBuf::from(format!("{}/Library/Caches/{}/{}.sock", home, ns, ns))
}

/// The daemon's pid from its pid file; None when there is none (or it reads as 0).
pub fn daemon_pid(home: &str, ns: &str) -> Option<i64> {
    let text = std::fs::read(format!("{}/Library/Caches/{}/{}.pid", home, ns, ns)).ok()?;
    parse_int(std::str::from_utf8(&text).ok()?)
}

/// One request's failure, as Python's exception would read.
#[derive(Debug)]
pub struct AskError(pub String);

/// The person's own connection to one patched daemon.
pub struct PersonLink {
    home: String,
    pub ns: String,
    conn: Mutex<Option<(UnixStream, BufReader<UnixStream>)>>,
    checked: Mutex<(Option<i64>, bool)>, // (daemon pid, has the methods)
    cache: Mutex<(f64, Vec<Map>)>,        // control_state's held list
    agents_cache: Mutex<(f64, Vec<Map>)>, // agent_windows' list
}

fn objects(v: &Value) -> Vec<Map> {
    match v {
        Value::Array(items) => items.iter().filter_map(|x| x.as_object().cloned()).collect(),
        _ => Vec::new(),
    }
}

impl PersonLink {
    pub fn new(home: &str, ns: &str) -> PersonLink {
        PersonLink {
            home: home.to_string(),
            ns: ns.to_string(),
            conn: Mutex::new(None),
            checked: Mutex::new((None, false)),
            cache: Mutex::new((0.0, Vec::new())),
            agents_cache: Mutex::new((0.0, Vec::new())),
        }
    }

    fn connect(&self) -> std::io::Result<(UnixStream, BufReader<UnixStream>)> {
        let s = UnixStream::connect(socket_path(&self.home, &self.ns))?;
        // (macOS refuses socket options once the other end has gone; the next read or write says so)
        let _ = s.set_read_timeout(Some(Duration::from_secs(30)));
        let _ = s.set_write_timeout(Some(Duration::from_secs(30)));
        let r = BufReader::new(s.try_clone()?);
        Ok((s, r))
    }

    /// One request on the person's connection; reconnects once if the daemon restarted.
    pub fn ask(&self, method: &str, args: Option<Map>) -> Result<Value, AskError> {
        let mut msg = obj! { "method" => method };
        if let Some(a) = args {
            msg.insert("args", a);
        }
        let mut line = dumps(&Value::Object(msg));
        line.push('\n');
        let mut conn = lock(&self.conn);
        let mut last = String::new();
        for _ in 0..2 {
            let attempt = (|| -> Result<Value, String> {
                if conn.is_none() {
                    *conn = Some(self.connect().map_err(|e| os_error(&e))?);
                }
                let (w, r) = conn.as_mut().unwrap();
                w.write_all(line.as_bytes()).map_err(|e| os_error(&e))?;
                let mut reply = Vec::new();
                r.read_until(b'\n', &mut reply).map_err(|e| os_error(&e))?;
                if reply.is_empty() {
                    return Err("daemon closed the connection".into());
                }
                parse_bytes(&reply).ok_or_else(|| "Expecting value: line 1 column 1 (char 0)".into())
            })();
            match attempt {
                Ok(v) => return Ok(v),
                Err(e) => {
                    *conn = None;
                    last = e;
                }
            }
        }
        Err(AskError(last))
    }

    /// Whether this namespace's daemon has the takeover methods (asked once per daemon).
    pub fn supported(&self) -> bool {
        let pid = match daemon_pid(&self.home, &self.ns) {
            Some(p) if p != 0 => p,
            _ => return false,
        };
        let mut checked = lock(&self.checked);
        if checked.0 != Some(pid) {
            let ok = self.ask("control_state", None).map_or(false, |r| r.get("ok").truthy());
            *checked = (Some(pid), ok);
        }
        checked.1
    }

    /// The windows held or asked about now (read again after 0.2 s).
    pub fn held(&self) -> Vec<Map> {
        let mut c = lock(&self.cache);
        if now() - c.0 > 0.2 {
            let held = match self.ask("control_state", None) {
                Ok(r) => objects(r.get("result").get("held")),
                Err(_) => Vec::new(),
            };
            *c = (now(), held);
        }
        c.1.clone()
    }

    /// Where each agent works now, with the tag its proxy's starter gave it.
    pub fn agent_windows(&self) -> Vec<Map> {
        let mut c = lock(&self.agents_cache);
        if now() - c.0 > 0.2 {
            let windows = match self.ask("agent_windows", None) {
                Ok(r) if r.get("ok").truthy() => objects(r.get("result").get("windows")),
                _ => Vec::new(),
            };
            *c = (now(), windows);
        }
        c.1.clone()
    }

    /// human_take / human_continue / human_release / human_touch on one window.
    pub fn control(&self, action: &str, pid: &Value, wid: &Value) -> Result<Value, AskError> {
        let r = self.ask(&format!("human_{}", action), Some(obj! { "pid" => pid, "window_id" => wid }))?;
        self.forget_held();
        Ok(r)
    }

    pub fn forget_held(&self) {
        *lock(&self.cache) = (0.0, Vec::new());
    }

    pub fn forget_agents(&self) {
        *lock(&self.agents_cache) = (0.0, Vec::new());
    }
}

// ───────────────────────── the cursor feed ─────────────────────────

/// One agent cursor as the feed last described it: what the agent list and Take over use (the look of
/// the cursor, its clicks and presses were for the web viewer's drawing of it, which is gone).
#[derive(Clone, Debug)]
pub struct Cursor {
    pub n: Value,
    pub label: Value,
    pub window_id: Value,
    /// Its latest move (only whether there is one matters now).
    pub track: Value,
    pub active: f64,
    pub ended: Option<f64>,
    pub action: Value,
    pub events: Vec<Value>,
    /// The namespace of the daemon whose feed it came from.
    pub feed: String,
}

impl Cursor {
    fn new(n: Value, feed: &str) -> Cursor {
        Cursor {
            n,
            label: Value::Null,
            window_id: Value::Null,
            track: Value::Null,
            active: 0.0,
            ended: None,
            action: Value::Null,
            events: Vec::new(),
            feed: feed.to_string(),
        }
    }

    pub fn ended_truthy(&self) -> bool {
        matches!(self.ended, Some(e) if e != 0.0)
    }
}

/// Reads (the feed's quiet actions) are left out of the action list.
const FEED_QUIET: [&str; 2] = ["idle", "observe"];

/// A few words about an action the feed reported: how it was delivered and what it aimed at.
/// None when Python would fail to look the values up (a list or an object).
fn feed_what(ev: &Value) -> Option<String> {
    let delivery = ev.get("delivery");
    let target = ev.get("target");
    if matches!(delivery, Value::Array(_) | Value::Object(_)) || matches!(target, Value::Array(_) | Value::Object(_)) {
        return None;
    }
    let d = match delivery.as_str() {
        Some("background") => Some("background"),
        Some("foreground") => Some("foreground"),
        _ => None,
    };
    let t = match target.as_str() {
        Some("ax") => Some("by UI element"),
        Some("pixel") => Some("by position"),
        Some("browser") => Some("in a web page"),
        Some("desktop") => Some("on the desktop"),
        _ => None,
    };
    Some([d, t].into_iter().flatten().collect::<Vec<_>>().join(" · "))
}

/// One daemon's read-only cursor feed, read straight from its socket (method `cursor_feed`, a patched
/// driver). The connection names no session and can't act, and nothing is started: with no daemon
/// running, nothing is read. Cursors are numbered by the feed and carry the public session label, the
/// window they are pinned above and their latest 60 Hz move.
pub struct CursorFeed {
    home: String,
    pub ns: String,
    cursors: Mutex<Vec<(Key, Cursor)>>,
    refused_by: Mutex<Option<i64>>, // the pid of a daemon that has no feed: not asked again
}

impl CursorFeed {
    pub fn new(home: &str, ns: &str) -> CursorFeed {
        CursorFeed { home: home.to_string(), ns: ns.to_string(), cursors: Mutex::new(Vec::new()), refused_by: Mutex::new(None) }
    }

    pub fn run(&self) {
        loop {
            let mut wait = FEED_RETRY;
            if let Some(pid) = daemon_pid(&self.home, &self.ns).filter(|p| *p != 0) {
                let refused = *lock(&self.refused_by) == Some(pid);
                if !refused && socket_path(&self.home, &self.ns).exists() {
                    if let Ok(w) = self.follow(pid) {
                        wait = w;
                    }
                }
            }
            let t = now();
            for (_, c) in lock(&self.cursors).iter_mut() {
                if !c.ended_truthy() {
                    c.ended = Some(t);
                }
            }
            std::thread::sleep(Duration::from_secs_f64(wait));
        }
    }

    /// Reads the feed until the daemon closes it. Returns how long to wait before trying again.
    pub(crate) fn follow(&self, pid: i64) -> Result<f64, String> {
        let s = UnixStream::connect(socket_path(&self.home, &self.ns)).map_err(|e| os_error(&e))?;
        let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
        let _ = s.set_write_timeout(Some(Duration::from_secs(5)));
        (&s).write_all(b"{\"method\":\"cursor_feed\"}\n").map_err(|e| os_error(&e))?;
        let mut r = BufReader::new(&s);
        let mut line = Vec::new();
        r.read_until(b'\n', &mut line).map_err(|e| os_error(&e))?;
        let ack = parse_bytes(if line.is_empty() { b"{}" } else { &line }).ok_or("bad ack")?;
        if !ack.is_object() {
            return Err("bad ack".into());
        }
        if !ack.get("ok").truthy() {
            *lock(&self.refused_by) = Some(pid);
            return Ok(FEED_RETRY);
        }
        let _ = s.set_read_timeout(None); // fails once the daemon has gone; the read below then ends
        lock(&self.cursors).clear();
        loop {
            line.clear();
            match r.read_until(b'\n', &mut line) {
                Ok(0) => break,
                Ok(_) => {}
                Err(e) => return Err(os_error(&e)),
            }
            if let Some(ev) = parse_bytes(&line) {
                if !ev.is_object() {
                    return Err("an event that isn't an object".into());
                }
                self.event(&ev);
            }
        }
        Ok(3.0)
    }

    /// One feed event. Events Python would fail on (a missing field, a wrong type) change nothing
    /// past the point where Python would have stopped.
    pub fn event(&self, ev: &Value) {
        let at = match ev.get("at_ms") {
            a if a.truthy() => match a.as_number() {
                Some(ms) => ms / 1000.0,
                None => return,
            },
            _ => now(),
        };
        let n = ev.get("cursor").clone();
        let key = Key::of(&n);
        let mut cursors = lock(&self.cursors);
        let i = match cursors.iter().position(|(k, _)| *k == key) {
            Some(i) => i,
            None => {
                cursors.push((key, Cursor::new(n, &self.ns)));
                cursors.len() - 1
            }
        };
        let c = &mut cursors[i].1;
        let with_at = |track: &Value| -> Option<Value> {
            let mut m = track.as_object()?.clone();
            m.insert("at", at);
            Some(Value::Object(m))
        };
        match ev.get("type").as_str() {
            Some("state") => {
                for (k, slot) in [("label", &mut c.label), ("window_id", &mut c.window_id)] {
                    if let Some(v) = ev.get_opt(k) {
                        *slot = v.clone();
                    }
                }
                if ev.get("track").truthy() {
                    if let Some(t) = with_at(ev.get("track")) {
                        c.track = t;
                    }
                }
            }
            Some("move") => {
                if let Some(t) = ev.get_opt("track").and_then(with_at) {
                    c.track = t;
                    c.active = at;
                }
            }
            Some("click") => {
                // (server.py drops a click without both coordinates before marking the cursor active)
                if ev.get_opt("x").is_some() && ev.get_opt("y").is_some() {
                    c.active = at;
                }
            }
            Some("window") => c.window_id = ev.get("window_id").clone(),
            Some("action") => {
                c.active = at;
                if ev.get("phase").as_str() == Some("begin") {
                    c.action = ev.get("action").clone();
                    let quiet = ev.get("action").as_str().map_or(false, |a| FEED_QUIET.contains(&a));
                    if !quiet {
                        if let Some(what) = feed_what(ev) {
                            c.events.push(Value::Object(obj! { "time" => at, "tool" => ev.get("action"), "what" => what }));
                            if c.events.len() > 12 {
                                let extra = c.events.len() - 12;
                                c.events.drain(..extra);
                            }
                        }
                    }
                }
            }
            Some("label") => c.label = ev.get("label").clone(),
            Some("ended") => c.ended = Some(at),
            _ => {}
        }
    }

    pub fn snapshot(&self) -> Vec<Cursor> {
        lock(&self.cursors).iter().map(|(_, c)| c.clone()).collect()
    }
}

/// Every cursor the feeds know, the most recently active first.
pub fn feed_cursors(feeds: &[std::sync::Arc<CursorFeed>]) -> Vec<Cursor> {
    let mut out: Vec<Cursor> = feeds.iter().flat_map(|f| f.snapshot()).collect();
    out.sort_by(|a, b| b.active.partial_cmp(&a.active).unwrap_or(std::cmp::Ordering::Equal));
    out
}

/// The cursor drawn for an agent: the one with its session label, else the latest one pinned above
/// its window and still going.
pub fn feed_cursor_for(feeds: &[std::sync::Arc<CursorFeed>], sel: &Map, window_id: &Value) -> Option<Cursor> {
    let label = sel.at("last").get("session");
    let tracked: Vec<Cursor> = feed_cursors(feeds).into_iter().filter(|c| c.track.truthy()).collect();
    if label.truthy() {
        if let Some(c) = tracked.iter().find(|c| crate::labels::same_label(&c.label, label)) {
            return Some(c.clone());
        }
    }
    tracked.into_iter().find(|c| py_eq(&c.window_id, window_id) && !c.ended_truthy())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::parse_str;

    #[test]
    fn feed_events_build_cursors() {
        let f = CursorFeed::new("/nonexistent", "x");
        for ev in [
            r##"{"type": "state", "cursor": 1, "at_ms": 1000, "label": "claude-a-3", "window_id": 42, "look": {"halo": {"rgb": "#fff"}}, "track": {"samples": []}}"##,
            r#"{"type": "action", "cursor": 1, "at_ms": 2000, "phase": "begin", "action": "click", "delivery": "background", "target": "ax"}"#,
            r#"{"type": "action", "cursor": 1, "at_ms": 3000, "phase": "begin", "action": "observe"}"#,
            r#"{"type": "click", "cursor": 1, "at_ms": 4000, "x": 5}"#,
            r#"{"type": "move", "cursor": 2.0, "at_ms": 5000, "track": {"samples": [[0, 1, 2, 3, 4, 5]]}}"#,
            r#"{"type": "ended", "cursor": 2, "at_ms": 6000}"#,
        ] {
            f.event(&parse_str(ev).unwrap());
        }
        let cs = f.snapshot();
        assert_eq!(cs.len(), 2, "2.0 and 2 are the same cursor");
        let a = &cs[0];
        assert_eq!(a.label.as_str(), Some("claude-a-3"));
        assert_eq!(a.window_id, Value::Int(42));
        assert_eq!(a.active, 3.0, "a click without y is dropped");
        assert_eq!(a.action.as_str(), Some("observe"));
        assert_eq!(a.events.len(), 1);
        assert_eq!(a.events[0].get("what").as_str(), Some("background · by UI element"));
        assert_eq!(a.track.get("at"), &Value::Float(1.0));
        assert_eq!((cs[1].active, cs[1].ended), (5.0, Some(6.0)));
        let sel = obj! { "last" => obj! { "session" => "Claude-A-3" } };
        let feeds = vec![std::sync::Arc::new(f)];
        assert_eq!(feed_cursor_for(&feeds, &sel, &Value::Null).unwrap().n, Value::Int(1));
        let sel = obj! { "last" => obj! { "session" => "other" } };
        assert!(feed_cursor_for(&feeds, &sel, &Value::Int(9)).is_none());
    }
}
