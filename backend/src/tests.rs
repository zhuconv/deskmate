//! Whole-service tests: a home folder of their own (logs of each kind, tap files, session files), a
//! fake driver daemon on a Unix socket, a fake driver on pipes, and requests through the real
//! HTTP loop. Nothing here reaches the real daemon, the real driver or this Mac's windows.

use crate::app::{lock, App, Config};
use crate::daemon::{CursorFeed, PersonLink};
use crate::driver::fake;
use crate::json::{dumps, parse_bytes, parse_str, Map, Value};
use crate::obj;
use crate::readers::{Kind, Transcript};
use crate::util::now;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::net::UnixListener;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A fresh, empty folder for one test (short: daemon socket paths must fit in 104 bytes).
pub fn scratch(name: &str) -> String {
    let dir = format!("{}/dm{}-{}", std::env::temp_dir().display().to_string().trim_end_matches('/'), std::process::id() % 100000, name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn write(path: &str, text: &str) {
    std::fs::create_dir_all(std::path::Path::new(path).parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn append(path: &str, text: &str) {
    let mut f = std::fs::OpenOptions::new().append(true).open(path).unwrap();
    f.write_all(text.as_bytes()).unwrap();
}

/// An ISO time `ago` seconds before now, as Claude Code writes it.
fn iso(ago: f64) -> String {
    let t = now() - ago;
    let secs = t.floor() as libc::time_t;
    let ms = ((t - t.floor()) * 1000.0) as i64;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::gmtime_r(&secs, &mut tm) };
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec, ms)
}

fn line(v: Map) -> String {
    let mut s = dumps(&Value::Object(v));
    s.push('\n');
    s
}

fn windows_answer() -> fake::Answer {
    Arc::new(|name, args| match name {
        "list_windows" => {
            let all = vec![
                Value::Object(obj! { "window_id" => 77i64, "pid" => 501i64, "app_name" => "Notes", "title" => "Groceries",
                    "bounds" => obj! { "x" => 10.0, "y" => 20.0, "width" => 800.0, "height" => 600.0 }, "is_on_screen" => true, "layer" => 0i64 }),
                Value::Object(obj! { "window_id" => 78i64, "pid" => 999999i64, "app_name" => "Hidden", "title" => "",
                    "bounds" => obj! { "x" => 0.0, "y" => 0.0, "width" => 300.0, "height" => 300.0 }, "is_on_screen" => false }),
            ];
            let want = args.get("pid");
            let ws: Vec<Value> = all.into_iter().filter(|w| want.is_null() || crate::json::same_value(w.get("pid"), want)).collect();
            Value::Object(obj! { "structuredContent" => obj! { "windows" => ws } })
        }
        "bring_to_front" if args.get("window_id") == &Value::Int(78) => {
            Value::Object(obj! { "isError" => true, "content" => vec![Value::Object(obj! { "type" => "text", "text" => "window is not on screen\nmore" })] })
        }
        _ => Value::Object(obj! { "structuredContent" => obj! { "ok" => true } }),
    })
}

fn app_in(home: &str, port: u16, keep_ended: bool) -> (Arc<App>, Arc<Mutex<Vec<(String, Value)>>>) {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let app = App::new(Config {
        home: home.to_string(),
        port,
        token: "testtoken-0123456789".into(),
        namespaces: vec!["a".into(), "b".into()],
        driver: fake::starter(windows_answer(), calls.clone()),
        keep_ended,
    });
    (Arc::new(app), calls)
}

// ───────────────────────── a fake driver daemon ─────────────────────────

struct FakeDaemon {
    requests: Arc<Mutex<Vec<Value>>>,
    held: Arc<Mutex<Vec<Value>>>,
}

impl FakeDaemon {
    /// Listens at <home>/Library/Caches/<ns>/<ns>.sock; a cursor_feed ask gets `feed` and then the end.
    fn start(home: &str, ns: &str, feed: Vec<String>) -> FakeDaemon {
        let dir = format!("{}/Library/Caches/{}", home, ns);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(format!("{}/{}.pid", dir, ns), "4242\n").unwrap();
        let path = format!("{}/{}.sock", dir, ns);
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();
        let d = FakeDaemon { requests: Arc::new(Mutex::new(Vec::new())), held: Arc::new(Mutex::new(Vec::new())) };
        let (requests, held) = (d.requests.clone(), d.held.clone());
        std::thread::spawn(move || {
            for conn in listener.incoming().flatten() {
                let (requests, held, feed) = (requests.clone(), held.clone(), feed.clone());
                std::thread::spawn(move || {
                    let mut out = conn.try_clone().unwrap();
                    for l in BufReader::new(conn).lines() {
                        let Ok(l) = l else { break };
                        let msg = parse_str(&l).unwrap();
                        requests.lock().unwrap().push(msg.clone());
                        let args = msg.get("args");
                        let at = obj! { "pid" => args.get("pid"), "window_id" => args.get("window_id") };
                        let reply = match msg.get("method").as_str().unwrap() {
                            "cursor_feed" => {
                                let mut text = String::from("{\"ok\": true}\n");
                                for ev in &feed {
                                    text.push_str(ev);
                                    text.push('\n');
                                }
                                let _ = out.write_all(text.as_bytes());
                                return; // the daemon goes away
                            }
                            "control_state" => obj! { "ok" => true, "result" => obj! { "held" => held.lock().unwrap().clone() } },
                            "agent_windows" => obj! { "ok" => true, "result" => obj! { "windows" => vec![
                                Value::Object(obj! { "tag" => "task-1", "pid" => 501i64, "window_id" => 77i64, "idle_ms" => 12i64 }),
                                Value::Object(obj! { "tag" => "", "pid" => 1i64, "window_id" => 2i64, "idle_ms" => 3i64 }),
                            ] } },
                            "human_take" => {
                                let mut w = at.clone();
                                w.insert("state", "person");
                                *held.lock().unwrap() = vec![Value::Object(w.clone())];
                                obj! { "ok" => true, "result" => obj! { "window" => w } }
                            }
                            "human_release" | "human_continue" => {
                                held.lock().unwrap().clear();
                                obj! { "ok" => true, "result" => obj! { "window" => Value::Null } }
                            }
                            "human_watch" => obj! { "ok" => true },
                            "return_window" => obj! { "ok" => true, "result" => obj! { "returned" => "restored" } },
                            "agent_done" => obj! { "ok" => true, "result" => obj! { "returned" => vec![
                                Value::Object(obj! { "pid" => 501i64, "window_id" => 77i64, "returned" => "restored" }) ] } },
                            _ => obj! { "ok" => false, "error" => "unknown method" },
                        };
                        if out.write_all(line(reply).as_bytes()).is_err() {
                            break;
                        }
                    }
                });
            }
        });
        d
    }

    fn methods(&self) -> Vec<String> {
        self.requests.lock().unwrap().iter().map(|r| r.get("method").as_str().unwrap().to_string()).collect()
    }
}

/// No request the service makes names a session.
fn names_no_session(requests: &[Value]) -> bool {
    requests.iter().all(|r| r.get_opt("session").is_none() && r.get("args").get_opt("session").is_none())
}

// ───────────────────────── HTTP ─────────────────────────

fn serve(app: Arc<App>, listener: TcpListener) {
    std::thread::spawn(move || crate::http::serve(app, listener));
}

fn started(home: &str) -> (Arc<App>, Arc<Mutex<Vec<(String, Value)>>>, u16) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (app, calls) = app_in(home, port, false);
    serve(app.clone(), listener);
    (app, calls, port)
}

fn http(port: u16, method: &str, path: &str, extra: &str, body: &str) -> (u16, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let req = format!(
        "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n{}Content-Length: {}\r\n\r\n{}",
        method, path, port, extra, body.len(), body
    );
    s.write_all(req.as_bytes()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    let code = out[9..12].parse().unwrap();
    let body = out.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default();
    (code, body)
}

fn get_json(port: u16, path: &str) -> Value {
    let (code, body) = http(port, "GET", &format!("/testtoken-0123456789/{}", path), "", "");
    assert_eq!(code, 200, "{} answered {}", path, body);
    parse_str(&body).unwrap()
}

fn post_json(port: u16, path: &str, body: &str) -> Value {
    let (code, text) = http(port, "POST", &format!("/testtoken-0123456789/{}", path), "Content-Type: application/json\r\n", body);
    assert_eq!(code, 200, "{} answered {}", path, text);
    parse_str(&text).unwrap()
}

// ───────────────────────── the readers ─────────────────────────

fn read_all(kind: Kind, lines: &[Map]) -> (Transcript, String) {
    let dir = scratch(&format!("log-{:?}-{}", kind, lines.len()));
    let path = format!("{}/log.jsonl", dir);
    write(&path, &lines.iter().map(|l| line(l.clone())).collect::<String>());
    let mut tr = Transcript::new(&path, kind, "/Users/me");
    tr.update();
    (tr, path)
}

fn roles(items: &[Map]) -> Vec<String> {
    items.iter().map(|i| i.at("role").as_str().unwrap().to_string()).collect()
}

#[test]
fn claude_transcript_items() {
    let t = |s: &str| format!("2026-12-13T10:00:{}Z", s);
    let lines = vec![
        obj! { "type" => "user", "timestamp" => t("00.000"), "message" => obj! { "role" => "user",
            "content" => "<system-reminder>ignore</system-reminder>Open Notes and add a note" } },
        obj! { "type" => "assistant", "timestamp" => t("05.000"), "message" => obj! { "content" => vec![
            Value::Object(obj! { "type" => "thinking", "thinking" => "I should open Notes first. Then type." }),
            Value::Object(obj! { "type" => "text", "text" => "Opening Notes." }),
            Value::Object(obj! { "type" => "tool_use", "id" => "tu1", "name" => "mcp__deskmate__get_window_state", "input" => obj! { "pid" => 501i64, "window_id" => 77i64 } }),
        ] } },
        obj! { "type" => "user", "timestamp" => t("07.000"), "message" => obj! { "content" => vec![Value::Object(obj! {
            "type" => "tool_result", "tool_use_id" => "tu1",
            "content" => vec![Value::Object(obj! { "type" => "text", "text" => "{\"snapshot_id\": \"s1a\", \"tree_markdown\": \"[4] AXButton \\\"New Note\\\"\"}" })] })] } },
        obj! { "type" => "assistant", "isSidechain" => true, "timestamp" => t("08.000"), "message" => obj! { "content" => vec![
            Value::Object(obj! { "type" => "text", "text" => "a subagent's words" })] } },
        obj! { "type" => "assistant", "timestamp" => t("09.000"), "message" => obj! { "content" => vec![
            Value::Object(obj! { "type" => "tool_use", "id" => "tu2", "name" => "mcp__cua-driver__click", "input" => obj! { "pid" => 501i64, "window_id" => 77i64, "element_token" => "s1a:4" } }),
            Value::Object(obj! { "type" => "tool_use", "id" => "tu3", "name" => "Read", "input" => obj! { "file_path" => "/Users/me/p/q/r/notes.md" } }),
            Value::Object(obj! { "type" => "tool_use", "id" => "tu4", "name" => "ToolSearch", "input" => obj! {} }),
        ] } },
        obj! { "type" => "user", "timestamp" => t("10.500"), "message" => obj! { "content" => vec![Value::Object(obj! {
            "type" => "tool_result", "tool_use_id" => "tu2", "content" => "{\"ok\": true, \"effect\": \"unverifiable\", \"hint\": \"no visible change\"}" })] } },
        obj! { "type" => "user", "timestamp" => t("12.000"), "message" => obj! { "content" => "[Request interrupted by user]" } },
    ];
    let (mut tr, path) = read_all(Kind::Claude, &lines);
    let items = &tr.items;
    assert_eq!(roles(items), ["user", "thinking", "assistant", "tool", "_update", "tool", "tool", "_update", "_update", "note"]);
    assert_eq!(items[0].at("text").as_str(), Some("Open Notes and add a note"));
    assert_eq!(items[1].at("title").as_str(), Some("I should open Notes first."));
    assert_eq!(items[1].at("ms"), &Value::Int(5000));
    assert_eq!(items[3].at("what").as_str(), Some("Look at window"));
    assert_eq!(items[3].at("status").as_str(), Some("done"), "the step changes too, for a page that loads later");
    assert_eq!(items[4], obj! { "role" => "_update", "id" => "tu1", "status" => "done", "detail" => "", "ms" => 2000i64 });
    assert_eq!(items[5].at("what").as_str(), Some("Click button “New Note”"));
    assert_eq!(items[6].at("what").as_str(), Some("Read …/r/notes.md"));
    assert_eq!(items[6].at("tip").as_str(), Some("~/p/q/r/notes.md"));
    assert_eq!(items[7].at("status").as_str(), Some("unconfirmed"));
    assert_eq!(items[7].at("detail").as_str(), Some("no visible change"));
    assert_eq!(items[8].at("status").as_str(), Some("stopped"), "the interrupted Read");
    assert_eq!(items[9].at("text").as_str(), Some("The user interrupted this turn"));
    assert_eq!(tr.reader.live(&tr.items, true).unwrap(), obj! { "phase" => "think", "since" => 1797156012.0 });
    // Read on: only the new line, and a result for an earlier call updates it.
    append(&path, &line(obj! { "type" => "assistant", "timestamp" => t("12.500"), "message" => obj! { "content" => vec![
        Value::Object(obj! { "type" => "thinking", "thinking" => "" }),
        Value::Object(obj! { "type" => "tool_use", "id" => "tu5", "name" => "mcp__deskmate-driver__type_text", "input" => obj! { "text" => "milk" } })] } }));
    tr.update();
    assert_eq!(tr.items.len(), 11, "an empty thought under a second long is left out");
    assert_eq!(tr.items[10].at("what").as_str(), Some("Type 4 characters"));
    assert_eq!(tr.reader.live(&tr.items, true).unwrap().at("label").as_str(), Some("Type 4 characters"));
    assert!(tr.reader.live(&tr.items, false).is_none());
}

#[test]
fn codex_rollout_items() {
    let t = |s: &str| format!("2026-12-13T10:00:{}Z", s);
    let ev = |ts: &str, ty: &str, payload: Map| obj! { "timestamp" => t(ts), "type" => ty, "payload" => payload };
    let lines = vec![
        ev("00.000", "session_meta", obj! { "cwd" => "/w" }),
        ev("01.000", "event_msg", obj! { "type" => "task_started" }),
        ev("01.000", "event_msg", obj! { "type" => "user_message", "message" => "Rename the file" }),
        ev("04.000", "response_item", obj! { "type" => "reasoning", "summary" => vec![Value::Object(obj! { "type" => "summary_text", "text" => "**Finding the file**\n\nLooking around." })] }),
        ev("04.500", "response_item", obj! { "type" => "function_call", "name" => "exec", "call_id" => "c1",
            "arguments" => "await tools.exec_command({cmd: 'ls'}); await tools.exec_command({cmd: 'mv a b'})" }),
        ev("06.000", "response_item", obj! { "type" => "function_call_output", "call_id" => "c1", "output" => "Script completed\nok" }),
        ev("07.000", "response_item", obj! { "type" => "reasoning", "summary" => Vec::<Value>::new() }),
        ev("07.500", "response_item", obj! { "type" => "function_call", "name" => "mcp__deskmate_driver__press_key", "call_id" => "c2", "arguments" => "{\"key\": \"return\"}" }),
        ev("08.000", "event_msg", obj! { "type" => "agent_message", "message" => "Renamed." }),
        ev("08.100", "event_msg", obj! { "type" => "task_complete" }),
    ];
    let (tr, _) = read_all(Kind::Codex, &lines);
    let items = &tr.items;
    assert_eq!(roles(items), ["user", "thinking", "tool", "_update", "thinking", "tool", "assistant", "_update"]);
    assert_eq!((items[1].at("title").as_str(), items[1].at("ms")), (Some("Finding the file"), &Value::Int(3000)));
    assert_eq!(items[2].at("what").as_str(), Some("Run 2 commands"));
    assert_eq!(items[3].at("ms"), &Value::Int(1500));
    assert_eq!((items[4].at("text").as_str(), items[4].at("ms")), (Some(""), &Value::Int(1000)));
    assert_eq!(tr.not_recorded, 1);
    assert_eq!((items[5].at("what").as_str(), items[5].at("cua")), (Some("Press return"), &Value::Bool(true)));
    assert_eq!(items[7].at("status").as_str(), Some("stopped"), "the turn ended before its result");
    assert!(!tr.reader.running);
}

#[test]
fn agy_transcript_items() {
    let t = |s: &str| format!("2026-12-13T10:00:{}Z", s);
    let lines = vec![
        obj! { "type" => "USER_INPUT", "created_at" => t("00"), "content" => "<USER_REQUEST>Open Safari</USER_REQUEST>\n<meta/>" },
        obj! { "type" => "PLANNER_RESPONSE", "created_at" => t("03"), "thinking" => "Let me open it.", "content" => "",
            "tool_calls" => vec![Value::Object(obj! { "name" => "call_mcp_tool", "args" => obj! {
                "ServerName" => "\"deskmate\"", "ToolName" => "launch_app", "Arguments" => "{\"app\": \"Safari\"}" } }),
                Value::Object(obj! { "name" => "view_file", "args" => obj! { "Path" => "/Users/me/a/b/c.txt" } })] },
        obj! { "type" => "GENERIC", "created_at" => t("04"), "status" => "DONE",
            "content" => "Created At: 2026-12-13T05:00:03-05:00\nCompleted At: 2026-12-13T05:00:04-05:00\n{\"ok\": true}" },
        obj! { "type" => "GENERIC", "created_at" => t("05"), "status" => "ERROR", "content" => "no such file\nat line 2" },
        obj! { "type" => "PLANNER_RESPONSE", "created_at" => t("06"), "content" => "Safari is open." },
        obj! { "type" => "ERROR_MESSAGE", "created_at" => t("07"), "content" => "quota  exceeded" },
    ];
    let (tr, _) = read_all(Kind::Agy, &lines);
    let items = &tr.items;
    assert_eq!(roles(items), ["user", "thinking", "tool", "tool", "_update", "_update", "_update", "assistant", "note"]);
    assert_eq!(items[0].at("text").as_str(), Some("Open Safari"));
    assert_eq!(items[1].at("ms"), &Value::Int(1000), "known once the next step began");
    assert_eq!(items[2].at("what").as_str(), Some("Open Safari"));
    assert_eq!(items[3].at("what").as_str(), Some("Read …/b/c.txt"));
    assert_eq!(items[4], obj! { "role" => "_update", "id" => "t1", "ms" => 1000i64 });
    assert_eq!((items[5].at("id").as_str(), items[5].at("status").as_str(), items[5].at("ms")), (Some("a2"), Some("done"), &Value::Int(1000)));
    assert_eq!((items[6].at("status").as_str(), items[6].at("detail").as_str()), (Some("failed"), Some("no such file")));
    assert_eq!(items[8].at("text").as_str(), Some("Error: quota exceeded"));
    assert!(!tr.reader.running);
}

#[test]
fn a_long_log_is_read_from_its_tail() {
    let dir = scratch("tail");
    let path = format!("{}/big.jsonl", dir);
    let filler = format!("{{\"type\": \"system\", \"pad\": \"{}\"}}\n", "x".repeat(1 << 20));
    let mut f = std::fs::File::create(&path).unwrap();
    for _ in 0..50 {
        f.write_all(filler.as_bytes()).unwrap();
    }
    f.write_all(line(obj! { "type" => "user", "timestamp" => "2026-12-13T10:00:00Z", "message" => obj! { "content" => "hello" } }).as_bytes()).unwrap();
    drop(f);
    let mut tr = Transcript::new(&path, Kind::Claude, "/Users/me");
    tr.update();
    assert!(tr.cut);
    assert_eq!(roles(&tr.items), ["user"]);
}

// ───────────────────────── the agent list and its payloads ─────────────────────────

/// A home with a live Claude Code session, a finished one, a tap run (Codex) and a stale tap file.
fn sample_home(name: &str) -> (String, u32) {
    let home = scratch(name);
    let me = std::process::id();
    write(&format!("{}/.claude/sessions/{}.json", home, me), &dumps(&Value::Object(obj! {
        "pid" => me as i64, "sessionId" => "sess-live", "cwd" => "/w/live", "name" => "Fix the dock", "status" => "busy" })));
    let live = format!("{}/.claude/projects/-w-live/sess-live.jsonl", home);
    write(&live, &[
        line(obj! { "type" => "user", "timestamp" => iso(70.0), "message" => obj! { "content" => "Tidy the dock" } }),
        line(obj! { "type" => "assistant", "timestamp" => iso(50.0), "message" => obj! { "content" => vec![Value::Object(obj! {
            "type" => "tool_use", "id" => "x1", "name" => "mcp__deskmate-driver__click",
            "input" => obj! { "pid" => 501i64, "window_id" => 77i64, "x" => 3i64, "y" => 4i64, "session" => "claude-x-3" } })] } }),
        line(obj! { "type" => "user", "timestamp" => iso(49.0), "message" => obj! { "content" => vec![Value::Object(obj! {
            "type" => "tool_result", "tool_use_id" => "x1", "content" => "{\"ok\": true}" })] } }),
    ].concat());
    let old = format!("{}/.claude/projects/-w-old/sess-old.jsonl", home);
    write(&old, &[
        line(obj! { "type" => "ai-title", "aiTitle" => "Sort the photos" }),
        line(obj! { "type" => "assistant", "timestamp" => iso(120.0), "message" => obj! { "content" => vec![Value::Object(obj! {
            "type" => "tool_use", "id" => "y1", "name" => "mcp__cua-driver__run_steps",
            "input" => obj! { "steps" => vec![Value::Object(obj! { "tool" => "click", "args" => obj! { "pid" => 600i64, "window_id" => 88i64 } })] } })] } }),
    ].concat());
    let agents = format!("{}/Library/Caches/deskmate/agents", home);
    write(&format!("{}/1.json", agents), &dumps(&Value::Object(obj! {
        "tap_pid" => me as i64, "agent_pid" => 999999i64, "agent" => "codex", "started" => now() - 300.0, "cwd" => "/w/c",
        "busy" => now() - 30.0,
        "last" => obj! { "time" => now() - 30.0, "tool" => "click", "session" => "codex-y-5", "pid" => 700i64, "window_id" => 99i64 },
        "cursor" => Value::Null, "events" => vec![Value::Object(obj! { "time" => now() - 30.0, "tool" => "click", "what" => "(1, 2)" })],
        "ended" => Value::Null })));
    write(&format!("{}/2.json", agents), &dumps(&Value::Object(obj! {
        "tap_pid" => 999999i64, "agent_pid" => 1i64, "agent" => "claude", "ended" => now() - 3600.0,
        "last" => obj! { "pid" => 1i64 }, "busy" => now() - 3600.0 })));
    (home, me)
}

#[test]
fn state_lists_agents() {
    let (home, me) = sample_home("state");
    let (app, _) = app_in(&home, 1, false);
    let s = crate::api::state_payload(&app, None);
    let agents = s.at("agents").as_array().unwrap();
    let ids: Vec<&str> = agents.iter().map(|a| a.get("id").as_str().unwrap()).collect();
    assert_eq!(ids, [format!("tap-{}", me).as_str(), &format!("claude-{}", me), "claude-sess-old"]);
    let labels: Vec<&str> = agents.iter().map(|a| a.get("label").as_str().unwrap()).collect();
    assert_eq!(labels, ["Codex", "Claude · Fix the dock", "Claude · Sort the photos"]);
    let colors: Vec<&str> = agents.iter().map(|a| a.get("color").as_str().unwrap()).collect();
    assert_eq!(colors, ["#22d3ee", "#34d399", "#34d399"]);
    assert_eq!(agents[1].get("window"), &Value::Object(obj! { "pid" => 501i64, "window_id" => 77i64 }));
    assert_eq!(agents[2].get("window"), &Value::Object(obj! { "pid" => 600i64, "window_id" => 88i64 }));
    assert!(agents[2].get("ended").as_number().is_some());
    assert_eq!(agents[0].get("tapped"), &Value::Bool(true));
    let keys: Vec<&String> = s.iter().map(|(k, _)| k).collect();
    assert_eq!(keys, ["now", "agents", "selected", "control", "held", "error", "events", "session"]);
    assert_eq!(s.at("selected").as_str(), Some(format!("tap-{}", me).as_str()));
    assert_eq!(s.at("session").as_str(), Some("codex-y-5"));
    assert_eq!(s.at("control"), &Value::Null, "no driver daemon");
    assert_eq!(s.at("events").as_array().unwrap().len(), 1);
    // The stale tap file is gone; a run that keeps them leaves it.
    assert!(!std::path::Path::new(&format!("{}/Library/Caches/deskmate/agents/2.json", home)).exists());
    let (home2, _) = sample_home("state-keep");
    let (app2, _) = app_in(&home2, 1, true);
    crate::api::state_payload(&app2, None);
    assert!(std::path::Path::new(&format!("{}/Library/Caches/deskmate/agents/2.json", home2)).exists());
}

#[test]
fn a_tap_run_is_listed_with_its_window_and_actions() {
    let home = scratch("tap-run");
    let me = std::process::id();
    let agents_dir = format!("{}/Library/Caches/deskmate/agents", home);
    let call = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"click\",\"arguments\":\
                {\"pid\":501,\"window_id\":77,\"session\":\"agy-z-2\",\"x\":1,\"y\":2}}}\n";
    let file = std::path::PathBuf::from(format!("{}/{}.json", agents_dir, me));
    let code = crate::tap::run(&["/bin/cat".into()], std::io::Cursor::new(call.as_bytes().to_vec()), std::io::sink(), Some(file),
        false, Duration::from_millis(300));
    assert_eq!(code, 0);
    // A task the app started, whose driver runs through a tap too: the app lists it among its tasks.
    write(&format!("{}/3.json", agents_dir), &dumps(&Value::Object(obj! {
        "tap_pid" => me as i64, "agent_pid" => 999998i64, "agent" => "agy", "started" => now() - 60.0,
        "cwd" => format!("{}/Library/Application Support/io.github.zhuconv.deskmate/agents", home), "busy" => now() - 5.0,
        "last" => obj! { "time" => now() - 5.0, "tool" => "click", "session" => "agy-q-1", "pid" => 600i64, "window_id" => 88i64 },
        "events" => Vec::<Value>::new(), "ended" => Value::Null })));
    let (app, _) = app_in(&home, 1, false);
    let s = crate::api::state_payload(&app, None);
    let agents = s.at("agents").as_array().unwrap();
    let ids: Vec<&str> = agents.iter().map(|a| a.get("id").as_str().unwrap()).collect();
    assert_eq!(ids, [format!("tap-{}", me).as_str()]);
    assert_eq!(agents[0].get("tapped"), &Value::Bool(true));
    assert_eq!(agents[0].get("window"), &Value::Object(obj! { "pid" => 501i64, "window_id" => 77i64 }));
    assert!(agents[0].get("ended").as_number().is_some(), "the run is over");
    assert_eq!(s.at("session").as_str(), Some("agy-z-2"));
    let c = crate::api::chat_payload(&app, Some(&format!("tap-{}", me)), 0);
    let items = c.body.at("items").as_array().unwrap();
    assert_eq!(items[1].get("what").as_str(), Some("(1, 2)"));
}

#[test]
fn chat_payloads_and_long_poll() {
    let (home, me) = sample_home("chat");
    let (app, _) = app_in(&home, 1, false);
    let live_id = format!("claude-{}", me);
    // A terminal session the service can read.
    let c = crate::api::chat_payload(&app, Some(&live_id), 0);
    let keys: Vec<&String> = c.body.iter().map(|(k, _)| k).collect();
    assert_eq!(keys, ["agent", "items", "next", "skipped", "note", "live", "live_sig", "now"]);
    assert_eq!(roles(&c.body.at("items").as_array().unwrap().iter().map(|v| v.as_object().unwrap().clone()).collect::<Vec<_>>()), ["user", "tool", "_update"]);
    assert_eq!(c.body.at("next"), &Value::Int(3));
    assert_eq!(c.body.at("live").get("phase").as_str(), Some("think"), "Claude Code says busy");
    assert!(c.live_sig.starts_with("think|"));
    // A run the service can't read: a note, then the tap's actions.
    let c = crate::api::chat_payload(&app, Some(&format!("tap-{}", me)), 0);
    let items = c.body.at("items").as_array().unwrap();
    assert_eq!(items[0].get("text").as_str(), Some("Can't see Codex's conversation. Below are the actions it took"));
    assert_eq!(items[1].get("what").as_str(), Some("(1, 2)"));
    // Nobody to show.
    let empty = scratch("chat-empty");
    let (app0, _) = app_in(&empty, 1, false);
    let c = crate::api::chat_payload(&app0, None, 0);
    assert_eq!(dumps(&Value::Object(c.body.clone())).split(", \"now\"").next().unwrap(),
        r#"{"agent": null, "items": [], "next": 0, "live": null, "live_sig": """#);

    // The long poll: held while nothing changes, answered as soon as the log grows.
    let sig = crate::api::chat_payload(&app, Some(&live_id), 3).live_sig;
    let (app2, id2, sig2) = (app.clone(), live_id.clone(), sig.clone());
    let t0 = Instant::now();
    let waiter = std::thread::spawn(move || crate::api::chat_wait(&app2, Some(&id2), 3, true, &sig2, Some(&id2)));
    std::thread::sleep(Duration::from_millis(400));
    append(&format!("{}/.claude/projects/-w-live/sess-live.jsonl", home),
        &line(obj! { "type" => "assistant", "timestamp" => iso(0.0), "message" => obj! { "content" => vec![Value::Object(obj! { "type" => "text", "text" => "Done." })] } }));
    let got = waiter.join().unwrap();
    let waited = t0.elapsed();
    assert!(waited >= Duration::from_millis(350) && waited < Duration::from_secs(3), "{:?}", waited);
    assert_eq!(got.at("items").as_array().unwrap()[0].get("text").as_str(), Some("Done."));
    assert_eq!(got.at("next"), &Value::Int(4));
    // The first ask (no `shown`) at the start is answered at once.
    let t0 = Instant::now();
    crate::api::chat_wait(&app, Some(&live_id), 0, true, "", None);
    assert!(t0.elapsed() < Duration::from_secs(1));
    // An ask about a session the service no longer picks ends at once.
    let t0 = Instant::now();
    let got = crate::api::chat_wait(&app, Some("gone"), 4, true, "", Some("gone"));
    assert!(t0.elapsed() < Duration::from_secs(1));
    assert_eq!(got.at("agent").as_str(), Some(format!("tap-{}", me).as_str()));
}

#[test]
fn chat_holds_for_the_whole_wait() {
    let (home, me) = sample_home("chat-hold");
    let (app, _) = app_in(&home, 1, false);
    let id = format!("claude-{}", me);
    let sig = crate::api::chat_payload(&app, Some(&id), 3).live_sig;
    let t0 = Instant::now();
    let got = crate::api::chat_wait(&app, Some(&id), 3, true, &sig, Some(&id));
    assert!(t0.elapsed() >= Duration::from_millis(7900), "{:?}", t0.elapsed());
    assert_eq!(got.at("items").as_array().unwrap().len(), 0);
}

// ───────────────────────── the daemon and the person's hold ─────────────────────────

#[test]
fn person_link_against_a_fake_daemon() {
    let home = scratch("link");
    let d = FakeDaemon::start(&home, "a", vec![]);
    let link = PersonLink::new(&home, "a");
    assert!(link.supported());
    assert!(link.held().is_empty());
    let r = link.control("take", &Value::Int(501), &Value::Int(77)).unwrap();
    assert_eq!(r.get("result").get("window").get("state").as_str(), Some("person"));
    assert_eq!(link.held()[0].at("state").as_str(), Some("person"), "the cache is dropped after an action");
    assert_eq!(link.agent_windows().len(), 2);
    assert!(!PersonLink::new(&home, "b").supported(), "no daemon there");
    let requests = d.requests.lock().unwrap().clone();
    assert!(names_no_session(&requests));
    assert_eq!(requests[2], Value::Object(obj! { "method" => "human_take", "args" => obj! { "pid" => 501i64, "window_id" => 77i64 } }));
}

#[test]
fn cursor_feed_against_a_fake_daemon() {
    let home = scratch("feed");
    let events = vec![
        r#"{"type": "state", "cursor": 1, "at_ms": 1000, "label": "agent-9", "window_id": 77, "track": {"samples": []}}"#.to_string(),
        format!(r#"{{"type": "action", "cursor": 1, "at_ms": {}, "phase": "begin", "action": "click", "delivery": "foreground", "target": "pixel"}}"#, (now() * 1000.0) as i64),
        "not json".to_string(),
    ];
    let d = FakeDaemon::start(&home, "a", events);
    let feed = CursorFeed::new(&home, "a");
    assert_eq!(feed.follow(4242).unwrap(), 3.0, "the daemon closed the feed");
    let cs = feed.snapshot();
    assert_eq!(cs.len(), 1);
    assert_eq!(cs[0].events[0].get("what").as_str(), Some("foreground · by position"));
    assert_eq!(d.methods(), ["cursor_feed"]);
    // An agent only the feed knows is listed by its label, its pid found from the window list.
    let (app, calls) = app_in(&home, 1, false);
    app.feeds[0].event(&parse_str(r#"{"type": "state", "cursor": 1, "at_ms": 1000, "label": "agent-9", "window_id": 77}"#).unwrap());
    app.feeds[0].event(&parse_str(&format!(r#"{{"type": "action", "cursor": 1, "at_ms": {}, "phase": "begin", "action": "scroll"}}"#, (now() * 1000.0) as i64)).unwrap());
    let s = crate::api::state_payload(&app, None);
    let a = &s.at("agents").as_array().unwrap()[0];
    assert_eq!(a.get("id").as_str(), Some("feed-a-1"));
    assert_eq!(a.get("label").as_str(), Some("Agent · agent-9"));
    assert_eq!(a.get("color").as_str(), Some("#3b82f6"));
    assert_eq!(a.get("window"), &Value::Object(obj! { "pid" => 501i64, "window_id" => 77i64 }));
    assert_eq!(calls.lock().unwrap()[0], ("list_windows".to_string(), Value::Object(Map::new())));
}

#[test]
fn takeover_through_http() {
    let home = scratch("http");
    let d = FakeDaemon::start(&home, "a", vec![]);
    let (app, _, port) = started(&home);
    // An agent whose cursor the driver daemon shows: the app can take its window over.
    app.feeds[0].event(&parse_str(r#"{"type": "state", "cursor": 3, "at_ms": 1000, "label": "agent-2", "window_id": 77, "track": {"samples": []}}"#).unwrap());
    app.feeds[0].event(&parse_str(&format!(r#"{{"type": "action", "cursor": 3, "at_ms": {}, "phase": "begin", "action": "click"}}"#, (now() * 1000.0) as i64)).unwrap());
    let s = get_json(port, "api/state");
    assert_eq!(s.get("control"), &Value::Object(obj! { "ns" => "a", "pid" => 501i64, "window_id" => 77i64, "held" => Value::Null, "error" => Value::Null }));
    let r = post_json(port, "api/control", r#"{"pid": 501, "window_id": 77, "action": "take"}"#);
    assert_eq!(r, Value::Object(obj! { "ok" => true, "error" => Value::Null, "held" => obj! { "pid" => 501i64, "window_id" => 77i64, "state" => "person" } }));
    assert_eq!(*lock(&app.app_holds), vec![(501, 77)], "an app task's window is let go of if the app goes quiet");
    let s = get_json(port, "api/state");
    assert_eq!(s.get("control").get("held").get("state").as_str(), Some("person"));
    let held = get_json(port, "api/held");
    assert_eq!(held.get("held"), &Value::Array(vec![Value::Object(obj! { "pid" => 501i64, "window_id" => 77i64, "state" => "person", "ns" => "a" })]));
    assert_eq!(held.get("agents"), &Value::Array(vec![Value::Object(obj! { "tag" => "task-1", "pid" => 501i64, "window_id" => 77i64, "idle_ms" => 12i64, "ns" => "a" })]));
    let r = post_json(port, "api/control", r#"{"ns": "a", "pid": 501, "window_id": 77, "action": "release"}"#);
    assert_eq!(r.get("ok"), &Value::Bool(true));
    assert_eq!(lock(&app.app_holds).len(), 1, "a release naming the daemon isn't the app's");
    post_json(port, "api/control", r#"{"pid": 501, "window_id": 77, "action": "release"}"#);
    assert!(lock(&app.app_holds).is_empty());
    assert_eq!(post_json(port, "api/control", r#"{"pid": true, "window_id": 77, "action": "take"}"#), Value::Object(obj! { "ok" => false, "error" => "bad request" }));
    assert_eq!(post_json(port, "api/control", r#"{"ns": "zz", "pid": 1, "window_id": 2, "action": "take"}"#).get("error").as_str(), Some("bad request"));
    // Watch, the turn's end, a task's end.
    assert_eq!(post_json(port, "api/watch", r#"{"pid": 501, "window_id": 77, "seconds": 45.5}"#), Value::Object(obj! { "ok" => true, "daemons" => vec![Value::from("a")] }));
    assert_eq!(post_json(port, "api/return-window", r#"{"pid": 501, "window_id": 77, "only_if_moved": true}"#), Value::Object(obj! { "ok" => true, "returned" => vec![Value::from("restored")] }));
    let r = post_json(port, "api/agent-done", r#"{"tag": "task-1"}"#);
    assert_eq!(r.get("returned"), &Value::Array(vec![Value::Object(obj! { "pid" => 501i64, "window_id" => 77i64, "returned" => "restored", "ns" => "a" })]));
    assert_eq!(post_json(port, "api/agent-done", r#"{"tag": "   "}"#).get("error").as_str(), Some("bad request"));
    let requests = d.requests.lock().unwrap().clone();
    assert!(names_no_session(&requests));
    let find = |m: &str| requests.iter().find(|r| r.get("method").as_str() == Some(m)).unwrap().get("args").clone();
    assert_eq!(find("human_watch"), Value::Object(obj! { "pid" => 501i64, "window_id" => 77i64, "seconds" => 30i64 }));
    assert_eq!(find("return_window"), Value::Object(obj! { "pid" => 501i64, "window_id" => 77i64, "only_if_moved" => true }));
    assert_eq!(find("agent_done"), Value::Object(obj! { "tag" => "task-1" }));
}

#[test]
fn app_holds_are_let_go_when_the_app_goes_quiet() {
    let home = scratch("quiet");
    let d = FakeDaemon::start(&home, "a", vec![]);
    let (app, _) = app_in(&home, 1, false);
    let r = crate::api::control_action(&app, &parse_str(r#"{"pid": 501, "window_id": 77, "action": "take"}"#).unwrap()).ok().unwrap();
    assert_eq!(r.at("ok"), &Value::Bool(true));
    *lock(&app.last_request) = now() - 60.0;
    let a = app.clone();
    std::thread::spawn(move || crate::api::release_app_holds_when_quiet(&a));
    let t0 = Instant::now();
    while !lock(&app.app_holds).is_empty() || !d.methods().contains(&"human_release".to_string()) {
        assert!(t0.elapsed() < Duration::from_secs(8));
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(d.held.lock().unwrap().is_empty());
}

#[test]
fn windows_through_http() {
    let home = scratch("win");
    let (_, calls, port) = started(&home);
    let w = get_json(port, "api/window?pid=501&window_id=77");
    assert_eq!(dumps(&w), r#"{"window": {"pid": 501, "window_id": 77, "app": "Notes", "title": "Groceries", "bounds": {"x": 10.0, "y": 20.0, "width": 800.0, "height": 600.0}, "on_screen": true}, "error": null}"#);
    assert_eq!(get_json(port, "api/window?pid=501&window_id=5"), Value::Object(obj! { "window" => Value::Null, "error" => "That window is closed" }));
    assert_eq!(http(port, "GET", "/testtoken-0123456789/api/window?pid=x&window_id=5", "", "").0, 400);
    // Watch's raise: done, or told in words when the app keeps the window hidden.
    let r = post_json(port, "api/front", r#"{"pid": 501, "window_id": 77}"#);
    assert_eq!((r.get("ok"), r.get("window").get("app").as_str()), (&Value::Bool(true), Some("Notes")));
    let r = post_json(port, "api/front", r#"{"pid": 999999, "window_id": 78}"#);
    assert_eq!(r.get("error").as_str(), Some("Hidden's window is hidden. Click Hidden in the Dock to show it, then try again."));
    assert_eq!(post_json(port, "api/front", r#"{"pid": "1", "window_id": 78}"#).get("error").as_str(), Some("bad request"));
    let calls = calls.lock().unwrap();
    assert!(calls.iter().all(|(_, args)| args.get_opt("session").is_none()));
    // Pressing Watch is the person's yes to bringing the window forward.
    assert!(calls.iter().any(|(n, a)| n == "bring_to_front"
        && a == &Value::Object(obj! { "pid" => 501i64, "window_id" => 77i64, "user_allowed_foreground" => true })));
}

#[test]
fn http_checks() {
    let home = scratch("checks");
    let (_, _, port) = started(&home);
    let tok = "/testtoken-0123456789";
    assert_eq!(http(port, "GET", "/wrong/api/state", "", ""), (404, "not found".into()));
    assert_eq!(http(port, "GET", tok, "", "").0, 404);
    assert_eq!(http(port, "GET", &format!("{}/", tok), "", "").0, 404, "the web page is gone");
    assert_eq!(http(port, "GET", &format!("{}/api/frame", tok), "", "").0, 404);
    assert_eq!(http(port, "GET", "/healthz", "", "").0, 404);
    // Another site's page, by a name that isn't this Mac's
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.write_all(format!("GET {}/api/state HTTP/1.1\r\nHost: evil.example:{}\r\n\r\n", tok, port).as_bytes()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    assert!(out.starts_with("HTTP/1.0 403 Forbidden\r\n") && out.ends_with("\r\n\r\nforbidden"), "{}", out);
    assert!(out.contains("Cache-Control: no-store\r\n") && out.contains("Content-Type: text/plain\r\n"));
    assert_eq!(http(port, "POST", &format!("{}/api/control", tok), "Content-Type: text/plain\r\n", "{}"), (415, "json only".into()));
    assert_eq!(http(port, "POST", &format!("{}/api/control", tok), "Content-Type: application/json\r\n", "{"), (400, "bad json".into()));
    let big = "x".repeat(70000);
    assert_eq!(http(port, "POST", &format!("{}/api/control", tok), "Content-Type: application/json; charset=utf-8\r\n", &big).0, 413);
    let (code, body) = http(port, "POST", &format!("{}/api/control", tok), "Content-Type: application/json\r\n", "[1]");
    assert_eq!((code, body.as_str()), (500, r#"{"error": "'list' object has no attribute 'get'"}"#));
    let (code, body) = http(port, "GET", &format!("{}/api/chat?since=abc", tok), "", "");
    assert_eq!((code, body.as_str()), (500, r#"{"error": "invalid literal for int() with base 10: 'abc'"}"#));
    let r = post_json(port, "api/control", r#"{"pid": 1, "window_id": 2, "action": "take"}"#);
    assert_eq!(r, Value::Object(obj! { "ok" => false, "error" => "No agent is working in your apps now" }));
    // The front window's long poll: at once for an old seq, held for the current one.
    let f = get_json(port, "api/front?after=-1&wait=8");
    assert_eq!(dumps(&f), r#"{"pid": null, "window_id": null, "bounds": null, "seq": 0}"#);
    let t0 = Instant::now();
    get_json(port, "api/front?after=0&wait=0.3");
    assert!(t0.elapsed() >= Duration::from_millis(250));
    assert_eq!(http(port, "GET", &format!("{}/api/front?after=x", tok), "", "").0, 400);
    let body = parse_bytes(http(port, "GET", &format!("{}/api/held", tok), "", "").1.as_bytes()).unwrap();
    assert_eq!((body.get("held"), body.get("agents")), (&Value::Array(vec![]), &Value::Array(vec![])));
}
