//! What each endpoint answers, and the person's own actions on an agent's window.

use crate::app::{lock, App, APP_QUIET, CHAT_WAIT, FIRST_ITEMS, IDLE_EXIT};
use crate::daemon::feed_cursor_for;
use crate::json::{quoted, same_value, text_of, Key, Map, Value};
use crate::obj;
use crate::sessions::{conversation, pick, run};
use crate::util::{char_len, clock, first_line, fmt_1f, now, strip, take_chars};
use std::time::Duration;

fn bad_request() -> Map {
    obj! { "ok" => false, "error" => "bad request" }
}

/// An integer, not a bool.
fn strict_int(v: &Value) -> Option<i64> {
    match v {
        Value::Int(i) => Some(*i),
        _ => None,
    }
}

// ───────────────────────── api/state ─────────────────────────

/// The window an agent's latest driver call acted on, for Watch.
fn last_window(a: &Map) -> Value {
    let last = a.at("last");
    let (pid, wid) = (last.get("pid"), last.get("window_id"));
    if pid.as_int().is_some() && wid.as_int().is_some() {
        Value::Object(obj! { "pid" => pid, "window_id" => wid })
    } else {
        Value::Null
    }
}

/// The app's main window: its largest ordinary window on screen (looked up again after 3 s).
fn main_window(app: &App, pid: &Value) -> Value {
    let key = Key::of(pid);
    if let Some((t, wid)) = lock(&app.caches.main_windows).get(&key) {
        if now() - t < 3.0 {
            return wid.clone();
        }
    }
    let (sc, _) = app.driver.call("list_windows", obj! { "pid" => pid }, 10.0);
    let area = |w: &Value| {
        let b = w.get("bounds");
        let get = |k: &str| b.get_opt(k).and_then(|v| v.as_number()).unwrap_or(0.0);
        get("width") * get("height")
    };
    let mut best: Option<(&Value, f64)> = None;
    let windows = sc.as_ref().map(|s| s.get("windows").clone()).unwrap_or(Value::Null);
    if let Value::Array(ws) = &windows {
        for w in ws {
            let layer0 = w.get_opt("layer").map_or(true, |l| same_value(l, &Value::Int(0)));
            let shown = w.get_opt("is_on_screen").map_or(true, |s| s.truthy());
            let a = area(w);
            if layer0 && shown && a > 2500.0 && best.map_or(true, |(_, b)| a > b) {
                best = Some((w, a));
            }
        }
    }
    let wid = best.map_or(Value::Null, |(w, _)| w.get("window_id").clone());
    lock(&app.caches.main_windows).insert(key, (now(), wid.clone()));
    wid
}

/// Every window a person holds, or is being asked about after using it, on each driver daemon.
pub fn all_held(app: &App) -> Vec<Value> {
    let mut out = Vec::new();
    for look in &app.looks {
        if !look.supported() {
            continue;
        }
        for mut h in look.held() {
            h.insert("ns", look.ns.as_str());
            out.push(Value::Object(h));
        }
    }
    out
}

/// Where each tagged agent works now, on each driver daemon.
pub fn all_agent_windows(app: &App) -> Vec<Value> {
    let mut out = Vec::new();
    for look in &app.looks {
        if !look.supported() {
            continue;
        }
        for mut w in look.agent_windows() {
            if w.at("tag").truthy() {
                w.insert("ns", look.ns.as_str());
                out.push(Value::Object(w));
            }
        }
    }
    out
}

/// The agent list, the one on show, and what the person can do with its window.
pub fn state_payload(app: &App, want: Option<&str>) -> Map {
    let t = now();
    let (list, sel) = pick(app, want);
    let mut control = Value::Null;
    if let Some(sel) = &sel {
        let last = sel.at("last");
        // The daemon the agent's cursor came from, when the person can take its window over there.
        let near = feed_cursor_for(&app.feeds, sel, last.get("window_id"));
        let ns = near.map(|c| c.feed).filter(|ns| app.link(ns).map_or(false, |l| l.supported()));
        if let Some(ns) = ns {
            let pid = last.get("pid").clone();
            let wid = if last.get("window_id").truthy() { last.get("window_id").clone() } else { main_window(app, &pid) };
            if wid.truthy() {
                let held = app
                    .look(&ns)
                    .map(|l| l.held())
                    .unwrap_or_default()
                    .into_iter()
                    .find(|h| same_value(h.at("pid"), &pid) && same_value(h.at("window_id"), &wid))
                    .map_or(Value::Null, Value::Object);
                control = Value::Object(obj! { "ns" => ns, "pid" => pid, "window_id" => wid, "held" => held, "error" => Value::Null });
            }
        }
    }
    let public: Vec<Value> = list
        .iter()
        .map(|a| {
            Value::Object(obj! {
                "id" => a.at("id"), "label" => a.at("label"), "color" => a.at("color"), "agent" => a.at("agent"),
                "busy" => a.at("busy"), "tapped" => a.at("tapped"), "ended" => a.at("ended"), "window" => last_window(a),
            })
        })
        .collect();
    let events = match sel.as_ref().map(|s| s.at("events")) {
        Some(Value::Array(e)) => e[e.len().saturating_sub(8)..].to_vec(),
        _ => Vec::new(),
    };
    obj! {
        "now" => t,
        "agents" => public,
        "selected" => sel.as_ref().map(|s| s.at("id").clone()),
        "control" => control,
        "held" => all_held(app),
        "error" => Value::Null,
        "events" => events,
        "session" => sel.as_ref().map(|s| s.at("last").get("session").clone()),
    }
}

// ───────────────────────── api/chat ─────────────────────────

pub struct Chat {
    pub agent: Option<String>,
    pub body: Map,
    pub has_items: bool,
    pub next: i64,
    pub live_sig: String,
}

fn live_sig(live: &Option<Map>) -> String {
    match live {
        None => String::new(),
        Some(l) => {
            let since = l.at("since");
            let since = if since.truthy() { since.as_number().unwrap_or(0.0) } else { 0.0 };
            let label = l.at("label");
            format!("{}|{}|{}", text_of(l.at("phase")), fmt_1f(since), if label.truthy() { text_of(label) } else { String::new() })
        }
    }
}

pub fn chat_payload(app: &App, want: Option<&str>, since: i64) -> Chat {
    let (_, sel) = pick(app, want);
    let sel = match sel {
        Some(s) => s,
        None => {
            return Chat {
                agent: None,
                body: obj! { "agent" => Value::Null, "items" => Vec::<Value>::new(), "next" => 0i64, "live" => Value::Null, "live_sig" => "", "now" => now() },
                has_items: false,
                next: 0,
                live_sig: String::new(),
            }
        }
    };
    let id = sel.at("id").clone();
    conversation(app, &sel, |items, note, live| {
        let total = items.len() as i64;
        let start = if since == 0 { since.max(total - FIRST_ITEMS as i64) } else { since.min(total) };
        // the items from `start` on, a negative start counting back from the end
        let from = if start < 0 { (total + start).max(0) } else { start } as usize;
        let shown: Vec<Value> = items[from.min(items.len())..].iter().cloned().map(Value::Object).collect();
        let sig = live_sig(&live);
        Chat {
            agent: id.as_str().map(String::from),
            has_items: !shown.is_empty(),
            next: total,
            body: obj! {
                "agent" => id.clone(), "items" => shown, "next" => total, "skipped" => if since == 0 { start } else { 0 },
                "note" => note, "live" => live, "live_sig" => sig.as_str(), "now" => now(),
            },
            live_sig: sig,
        }
    })
}

/// chat_payload; with `wait`, held until there is something new (or CHAT_WAIT), so a reply, a
/// thought, a step or a change in what the agent does reaches the app as soon as its log has it.
/// `shown` is the session the app shows ("" for none), which it sends on all but its first ask: then
/// the ask is held even with nothing past the start and ends when the session it would show changes.
/// Without it, an ask at the start is answered at once, and so is one whose pick isn't `want`.
pub fn chat_wait(app: &App, want: Option<&str>, since: i64, wait: bool, seen: &str, shown: Option<&str>) -> Map {
    let end = now() + if wait && (since != 0 || shown.is_some()) { CHAT_WAIT } else { 0.0 };
    let showing: Option<&str> = match shown {
        None => want,
        Some("") => None,
        Some(s) => Some(s),
    };
    loop {
        let c = chat_payload(app, want, since);
        if c.has_items || c.next != since || c.agent.as_deref() != showing || c.live_sig != seen || now() >= end {
            return c.body;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

// ───────────────────────── windows ─────────────────────────

/// (the window's app, title and frame, None) or (None, why not), from the driver's list.
pub fn window_info(app: &App, pid: &Value, wid: &Value) -> (Option<Map>, Option<String>) {
    let (res, err) = app.driver.call("list_windows", obj! { "pid" => pid }, 10.0);
    if let Some(err) = err {
        return (None, Some(take_chars(first_line(strip(&err)), 200).to_string()));
    }
    if let Some(Value::Array(ws)) = res.as_ref().map(|r| r.get("windows")) {
        for w in ws {
            if same_value(w.get("window_id"), wid) {
                return (
                    Some(obj! {
                        "pid" => pid, "window_id" => wid, "app" => w.get("app_name").or(&Value::Str(String::new())),
                        "title" => w.get("title").or(&Value::Str(String::new())), "bounds" => w.get("bounds"),
                        "on_screen" => w.get("is_on_screen").truthy(),
                    }),
                    None,
                );
            }
        }
    }
    (None, Some("That window is closed".into()))
}

/// Asks a running app to show its windows, as a click on its Dock icon does: `open` sends it the reopen event.
fn reopen_app(pid: i64) -> bool {
    let exe = match run("ps", &["-o", "comm=", "-p", &pid.to_string()], 5.0) {
        Some((_, out)) => strip(&out).to_string(),
        None => return false,
    };
    match exe.find(".app/Contents/") {
        Some(i) => run("/usr/bin/open", &["-a", &exe[..i + 4]], 10.0).map_or(false, |(ok, _)| ok),
        None => false,
    }
}

/// Watch: the agent's window comes to the front of the person's screen, as if they had clicked it.
/// Never with the agent's session: its snapshots and element tokens stay as they are.
pub fn bring_forward(app: &App, body: &Value) -> Map {
    let (pid, wid) = (body.get("pid"), body.get("window_id"));
    let (p, w) = match (pid.as_int(), wid.as_int()) {
        (Some(p), Some(w)) => (p, w),
        _ => return bad_request(),
    };
    let mut info = match window_info(app, pid, wid) {
        (Some(info), _) => info,
        (None, err) => return obj! { "ok" => false, "error" => err, "window" => Value::Null },
    };
    let mut reopened = false;
    if !info.at("on_screen").truthy() && reopen_app(p) {
        // Hidden (an app that keeps a closed window), minimized or on another Space: the app shows it
        // again as a click on its Dock icon makes it, in a moment.
        reopened = true;
        for _ in 0..10 {
            std::thread::sleep(Duration::from_millis(200));
            if let (Some(again), _) = window_info(app, pid, wid) {
                if again.at("on_screen").truthy() {
                    info = again;
                    break;
                }
            }
        }
    }
    // The person pressed Watch: that is their yes to the window coming forward, which the driver
    // otherwise refuses to anyone Deskmate didn't start.
    let (_, err) = app.driver.call(
        "bring_to_front",
        obj! { "pid" => pid, "window_id" => wid, "user_allowed_foreground" => true },
        15.0,
    );
    if let Some(err) = err {
        // The driver's reason is for its own callers; the person gets what they can do.
        println!("deskmate: {} bring-forward {}/{}: {}", clock(), p, w, take_chars(first_line(strip(&err)), 300));
        let name = match info.at("app") {
            a if a.truthy() => text_of(a),
            _ => "The app".to_string(),
        };
        let why = if info.at("on_screen").truthy() {
            format!("Couldn't bring {}'s window to the front.", name)
        } else if reopened {
            format!("{} keeps that window hidden. Show it from {} itself (its Dock icon or its menu), then try again.", name, name)
        } else {
            format!("{}'s window is hidden. Click {} in the Dock to show it, then try again.", name, name)
        };
        return obj! { "ok" => false, "error" => why, "window" => info };
    }
    let after = window_info(app, pid, wid).0;
    obj! { "ok" => true, "error" => Value::Null, "window" => after.unwrap_or(info) }
}

// ───────────────────────── the person's hold on a window ─────────────────────────

/// Why a request on the daemon's socket failed, in words.
pub struct Failed(pub String);

/// The person took over, let the agent go on, or handed back a window. Without `ns`, on every
/// driver daemon (an app task's window: the app doesn't know which daemon its agent's calls reach).
pub fn control_action(app: &App, body: &Value) -> Result<Map, Failed> {
    let (ns, pid, wid, action) = (body.get("ns"), body.get("pid"), body.get("window_id"), body.get("action"));
    let action = match action.as_str() {
        Some(a @ ("touch" | "take" | "continue" | "release" | "allow_foreground" | "deny_foreground")) => a,
        _ => return Ok(bad_request()),
    };
    let (p, w) = match (strict_int(pid), strict_int(wid)) {
        (Some(p), Some(w)) => (p, w),
        _ => return Ok(bad_request()),
    };
    let names: Vec<String> = match ns {
        Value::Null => {
            let names: Vec<String> = app.links.iter().filter(|l| l.supported()).map(|l| l.ns.clone()).collect();
            if names.is_empty() {
                return Ok(obj! { "ok" => false, "error" => "No agent is working in your apps now" });
            }
            names
        }
        Value::Str(s) if app.link(s).is_some() => vec![s.clone()],
        _ => return Ok(bad_request()),
    };
    let mut results = Vec::new();
    for name in &names {
        let r = app.link(name).unwrap().control(action, pid, wid).map_err(|e| Failed(e.0))?;
        if let Some(look) = app.look(name) {
            look.forget_held();
        }
        results.push(r);
    }
    let good = results.iter().find(|r| r.get("ok").truthy());
    if ns.is_null() && good.is_some() && (action == "take" || action == "release") {
        let mut holds = lock(&app.app_holds);
        if action == "take" {
            if !holds.contains(&(p, w)) {
                holds.push((p, w));
            }
        } else {
            holds.retain(|h| *h != (p, w));
        }
    }
    let r = good.unwrap_or(&results[0]);
    Ok(obj! {
        "ok" => good.is_some(),
        "error" => if good.is_some() { Value::Null } else { r.get("error").clone() },
        "held" => r.get("result").get("window"),
    })
}

/// The app went quiet holding app tasks' windows (a quit or a crash): let go of them, so later
/// agents aren't refused there.
pub fn release_app_holds_when_quiet(app: &App) {
    loop {
        std::thread::sleep(Duration::from_secs(5));
        let windows: Vec<(i64, i64)> = {
            let mut holds = lock(&app.app_holds);
            if holds.is_empty() || app.idle_for() < APP_QUIET {
                continue;
            }
            std::mem::take(&mut *holds)
        };
        for (p, w) in windows {
            for link in &app.links {
                if link.supported() {
                    let _ = link.control("release", &Value::Int(p), &Value::Int(w));
                }
            }
            println!("deskmate: {} app went quiet: let go of window {}/{}", clock(), p, w);
        }
    }
}

/// `seconds` kept between 0 and 30: a number in between stays as it came (an integer or a float),
/// 30 or more becomes 30, and 0, less or no number becomes 0.
fn clamp_seconds(s: &Value) -> Value {
    let x = s.as_number().unwrap_or(0.0);
    let m = if x < 30.0 { s.clone() } else { Value::Int(30) };
    if m.as_number().map_or(false, |v| v > 0.0) {
        m
    } else {
        Value::Int(0)
    }
}

/// Watch: each driver daemon that has human_watch keeps the agent cursors above the window in
/// sight for `seconds` instead of letting them fade between actions. The app renews it while the
/// watch lasts; 0 ends it. It takes nothing over and names no session.
pub fn watch_window(app: &App, body: &Value) -> Map {
    let (pid, wid) = (body.get("pid"), body.get("window_id"));
    let seconds = body.get_opt("seconds").cloned().unwrap_or(Value::Int(5));
    if pid.as_int().is_none() || wid.as_int().is_none() || !matches!(seconds, Value::Int(_) | Value::Float(_)) {
        return bad_request();
    }
    let mut kept: Vec<Value> = Vec::new();
    for link in &app.links {
        if !link.supported() {
            continue;
        }
        let args = obj! { "pid" => pid, "window_id" => wid, "seconds" => clamp_seconds(&seconds) };
        if let Ok(r) = link.ask("human_watch", Some(args)) {
            if r.get("ok").truthy() {
                kept.push(link.ns.as_str().into());
            }
        }
    }
    obj! { "ok" => true, "daemons" => kept }
}

/// The agent's turn is over: a driver daemon that enlarged this window for the agent's reads puts
/// it back where it was, unless the person moved or resized it since. With only_if_moved (the person
/// hands the window back after Take over), it stays enlarged unless they moved or resized it.
pub fn return_window(app: &App, body: &Value) -> Map {
    let (pid, wid) = (body.get("pid"), body.get("window_id"));
    let (p, w) = match (strict_int(pid), strict_int(wid)) {
        (Some(p), Some(w)) => (p, w),
        _ => return bad_request(),
    };
    let mut args = obj! { "pid" => p, "window_id" => w };
    let only_if_moved = body.get("only_if_moved") == &Value::Bool(true);
    if only_if_moved {
        args.insert("only_if_moved", true);
    }
    let mut returned: Vec<Value> = Vec::new();
    for link in &app.links {
        if !link.supported() {
            continue;
        }
        if let Ok(r) = link.ask("return_window", Some(args.clone())) {
            if r.get("ok").truthy() {
                returned.push(r.get("result").get("returned").clone());
            }
        }
    }
    let list = Value::Array(returned.clone());
    println!("deskmate: {} return-window {}/{}{} -> {}", clock(), p, w, if only_if_moved { " only_if_moved" } else { "" }, quoted(&list));
    obj! { "ok" => true, "returned" => returned }
}

/// An app task's agent is done for now (the app calls this with the task's tag): each driver daemon
/// stops counting its windows as an agent's, so the person's input there pauses nothing, and puts
/// back every window it enlarged for that agent's reads.
pub fn agent_done(app: &App, body: &Value) -> Map {
    let tag = match body.get("tag") {
        Value::Str(t) if !strip(t).is_empty() && char_len(t) <= 128 => t.clone(),
        _ => return bad_request(),
    };
    let mut returned: Vec<Map> = Vec::new();
    for link in &app.links {
        if !link.supported() {
            continue;
        }
        if let Ok(r) = link.ask("agent_done", Some(obj! { "tag" => tag.as_str() })) {
            if r.get("ok").truthy() {
                if let Value::Array(xs) = r.get("result").get("returned") {
                    for x in xs {
                        if let Value::Object(m) = x {
                            let mut m = m.clone();
                            m.insert("ns", link.ns.as_str());
                            returned.push(m);
                        }
                    }
                }
            }
        }
    }
    for look in &app.looks {
        look.forget_held();
        look.forget_agents();
    }
    let said: Vec<String> = returned
        .iter()
        .map(|x| format!("({}, {}, {})", quoted(x.at("pid")), quoted(x.at("window_id")), quoted(x.at("returned"))))
        .collect();
    println!("deskmate: {} agent-done {} -> [{}]", clock(), tag, said.join(", "));
    obj! { "ok" => true, "returned" => returned.into_iter().map(Value::Object).collect::<Vec<_>>() }
}

/// Quits after IDLE_EXIT without a request (the app starts it again when it finds it gone).
pub fn quit_when_unused(app: &App) {
    loop {
        std::thread::sleep(Duration::from_secs(30));
        if app.idle_for() > IDLE_EXIT {
            std::process::exit(0);
        }
    }
}
