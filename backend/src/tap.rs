//! `deskmate-backend tap [command args…]`: an MCP server command for an agent that runs the driver
//! (`deskmate-driver mcp` unless given another command) and passes stdio through unchanged. On the
//! side it keeps ~/Library/Caches/deskmate/agents/<tap pid>.json, which this service reads (see
//! sessions.rs): which agent process it serves, the window its latest tool call aimed at, and its
//! latest actions, never the text the agent types. A file it can't write never stops the
//! connection. It exits when either side closes, with the command's status; the file stays, marked
//! ended, until this service deletes it ten minutes later.

use crate::app::{lock, Paths, DRIVER};
use crate::json::{dumps, parse_bytes, same_value, Map, Value};
use crate::labels::{describe, quiet, window_of};
use crate::obj;
use crate::util::{now, os_error};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

/// The latest actions the file keeps.
const MAX_EVENTS: usize = 30;
/// How long the command gets to exit by itself once a side has closed, before it is asked to.
pub const GRACE: Duration = Duration::from_secs(5);
/// How long it gets once asked (SIGTERM), before it is made to (SIGKILL).
const TERM_GRACE: Duration = Duration::from_secs(2);
/// How long its last output still gets passed on once it has exited: a process it started may hold
/// its output open.
const DRAIN: Duration = Duration::from_secs(2);

/// The command's pid, for the signal handler.
static COMMAND_PID: AtomicI32 = AtomicI32::new(0);

/// SIGTERM, SIGINT and SIGHUP go on to the command, which ends the connection its own way.
extern "C" fn forward(sig: libc::c_int) {
    let pid = COMMAND_PID.load(Ordering::SeqCst);
    if pid > 0 {
        unsafe { libc::kill(pid, sig) };
    }
}

/// The tap on this process's own stdio, its file in `home`'s cache.
pub fn main(home: &str, args: &[String]) -> i32 {
    let command = if args.is_empty() { vec![DRIVER.to_string(), "mcp".to_string()] } else { args.to_vec() };
    let file = PathBuf::from(format!("{}/{}.json", Paths::new(home).state_dir, std::process::id()));
    run(&command, std::io::stdin(), std::io::stdout(), Some(file), true, GRACE)
}

/// Which side closed first.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Closed {
    /// The agent's requests ended, or the command stopped taking them.
    Requests,
    /// The agent stopped taking the command's output.
    Agent,
    /// The command closed its output.
    Command,
}

/// Runs `command` between `input` and `output`, keeping `file` (none: no file); `signals` forwards
/// this process's SIGTERM, SIGINT and SIGHUP to it. Returns the command's exit code, or 128 plus the
/// signal that ended it.
pub fn run<I, O>(command: &[String], input: I, output: O, file: Option<PathBuf>, signals: bool, grace: Duration) -> i32
where
    I: Read + Send + 'static,
    O: Write + Send + 'static,
{
    let Some((program, args)) = command.split_first() else { return 127 };
    let mut child = match Command::new(program).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("deskmate tap: can't start {}: {}", program, os_error(&e));
            return 127;
        }
    };
    if signals {
        COMMAND_PID.store(child.id() as i32, Ordering::SeqCst);
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            unsafe { libc::signal(sig, forward as extern "C" fn(libc::c_int) as libc::sighandler_t) };
        }
    }
    let state = Arc::new(Mutex::new(State::new(file)));
    lock(&state).save();
    let to_command = Arc::new(Mutex::new(child.stdin.take()));
    let from_command = child.stdout.take();
    let (tx, rx) = mpsc::channel();
    {
        let (to_command, state, tx) = (to_command.clone(), state.clone(), tx.clone());
        std::thread::spawn(move || {
            pass_requests(input, &to_command, &state);
            let _ = tx.send(Closed::Requests);
        });
    }
    if let Some(from_command) = from_command {
        std::thread::spawn(move || {
            let _ = tx.send(pass_output(from_command, output));
        });
    }
    let first = rx.recv().unwrap_or(Closed::Command);
    // The command's input ends too, which ends most commands. A write still on its way keeps it open:
    // then the command is asked to stop after `grace`.
    if let Ok(mut w) = to_command.try_lock() {
        w.take();
    }
    let status = settle(&mut child, grace);
    if signals {
        // Its pid may go to another process now.
        COMMAND_PID.store(0, Ordering::SeqCst);
    }
    if first == Closed::Requests {
        // What the command wrote before it went still reaches the agent.
        let _ = rx.recv_timeout(DRAIN);
    }
    let mut s = lock(&state);
    s.map.insert("ended", now());
    s.save();
    code_of(status)
}

/// The agent's requests to the command, line by line and unchanged, each tool call noted on the way.
fn pass_requests(input: impl Read, to_command: &Mutex<Option<ChildStdin>>, state: &Mutex<State>) {
    let mut input = BufReader::new(input);
    let mut line = Vec::new();
    loop {
        line.clear();
        match input.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let sent = match lock(to_command).as_mut() {
            Some(w) => w.write_all(&line).and_then(|_| w.flush()).is_ok(),
            None => false,
        };
        let mut s = lock(state);
        if s.note(&line) {
            s.save();
        }
        drop(s);
        if !sent {
            return;
        }
    }
}

/// The command's output to the agent, unchanged, as it comes.
fn pass_output(mut from: impl Read, mut to: impl Write) -> Closed {
    let mut buf = vec![0u8; 64 << 10];
    loop {
        let n = match from.read(&mut buf) {
            Ok(0) => return Closed::Command,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Closed::Command,
        };
        if to.write_all(&buf[..n]).and_then(|_| to.flush()).is_err() {
            return Closed::Agent;
        }
    }
}

/// The command's exit: by itself within `grace`, else once asked (SIGTERM), else once made to.
fn settle(child: &mut Child, grace: Duration) -> ExitStatus {
    if let Some(s) = exit_within(child, grace) {
        return s;
    }
    unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
    if let Some(s) = exit_within(child, TERM_GRACE) {
        return s;
    }
    let _ = child.kill();
    child.wait().unwrap_or_else(|_| ExitStatus::from_raw(1 << 8))
}

fn exit_within(child: &mut Child, limit: Duration) -> Option<ExitStatus> {
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(s)) => return Some(s),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            Ok(None) => return None,
            Err(_) => return Some(ExitStatus::from_raw(1 << 8)),
        }
    }
}

/// The command's exit code, or 128 plus the signal that ended it.
fn code_of(status: ExitStatus) -> i32 {
    status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}

/// The kind of agent process `pid` is, by its program: claude, codex, agy or gemini, else the
/// program's own name.
fn agent_kind(pid: i64) -> String {
    const KINDS: [&str; 4] = ["claude", "codex", "agy", "gemini"];
    let path = match crate::front::executable(pid) {
        Some(p) => p.to_lowercase(),
        None => return "unknown".into(),
    };
    let name = path.rsplit('/').next().unwrap_or("");
    // A program named for its version says what it is in its folder: …/claude/versions/2.1.340.
    match KINDS.iter().find(|k| name.contains(*k)).or_else(|| KINDS.iter().find(|k| path.contains(*k))) {
        Some(k) => k.to_string(),
        None if name.is_empty() => "unknown".into(),
        None => name.to_string(),
    }
}

/// What the file says, and where it goes.
struct State {
    file: Option<PathBuf>,
    map: Map,
}

impl State {
    fn new(file: Option<PathBuf>) -> State {
        let agent_pid = unsafe { libc::getppid() } as i64;
        let env = |name: &str| std::env::var(name).ok();
        let map = obj! {
            "tap_pid" => std::process::id() as i64,
            "agent_pid" => agent_pid,
            "agent" => agent_kind(agent_pid),
            "started" => now(),
            "cwd" => std::env::current_dir().ok().map(|d| d.to_string_lossy().into_owned()),
            // Claude Code passes these to its MCP servers; this service finds the conversation by them.
            "claude_session_id" => env("CLAUDE_CODE_SESSION_ID"),
            "claude_project_dir" => env("CLAUDE_PROJECT_DIR"),
            "busy" => Value::Null,     // the time of the agent's latest tool call
            "last" => Value::Null,     // the latest tool call that named a window
            "cursor" => Value::Null,   // kept for the file's shape: nothing asks the driver for it
            "events" => Vec::<Value>::new(), // the latest actions, oldest first
            "ended" => Value::Null,    // when the connection closed
        };
        State { file, map }
    }

    /// Writes the file whole (a new copy renamed over it), as far as it can.
    fn save(&self) {
        if let Some(file) = &self.file {
            let _ = write_whole(file, &dumps(&Value::Object(self.map.clone())));
        }
    }

    /// Notes the tool calls in one line from the agent; whether it had any. A line it can't read
    /// is passed on all the same.
    fn note(&mut self, line: &[u8]) -> bool {
        let msg = match parse_bytes(line) {
            Some(m) => m,
            None => return false,
        };
        let msgs: Vec<&Value> = match &msg {
            Value::Array(batch) => batch.iter().collect(),
            m => vec![m],
        };
        let mut any = false;
        for m in msgs {
            if m.get("method").as_str() == Some("tools/call") {
                self.call(m.get("params"));
                any = true;
            }
        }
        any
    }

    fn call(&mut self, params: &Value) {
        let empty = Value::Object(Map::new());
        let tool = params.get("name").as_str().unwrap_or("");
        let args = if params.get("arguments").is_object() { params.get("arguments") } else { &empty };
        let mut session = args.get("session").as_str().map(String::from);
        let t = now();
        self.map.insert("busy", t);
        let (mut pid, mut wid) = window_of(args);
        // run_steps names the window inside each step: the last one that names one counts.
        let steps = match args.get("steps") {
            Value::Array(steps) if tool == "run_steps" => steps.as_slice(),
            _ => &[],
        };
        for step in steps {
            let step_args = if step.get("args").is_object() { step.get("args") } else { &empty };
            let (step_pid, step_wid) = window_of(step_args);
            if step_pid.truthy() {
                if step_wid.truthy() {
                    wid = step_wid;
                } else if !same_value(&step_pid, &pid) {
                    wid = Value::Null;
                }
                pid = step_pid;
            }
            if session.as_deref().map_or(true, str::is_empty) {
                if let Some(s) = step_args.get("session").as_str() {
                    session = Some(s.to_string());
                }
            }
        }
        if pid.truthy() {
            let last = obj! { "time" => t, "tool" => tool, "session" => session.clone(), "pid" => pid.clone(), "window_id" => wid.clone() };
            self.map.insert("last", last);
        }
        if !tool.is_empty() && !quiet(tool) {
            let event = obj! {
                "time" => t, "tool" => tool, "what" => describe(tool, args), "session" => session, "pid" => pid, "window_id" => wid,
            };
            if let Some(Value::Array(events)) = self.map.get_mut("events") {
                events.push(Value::Object(event));
                let extra = events.len().saturating_sub(MAX_EVENTS);
                events.drain(..extra);
            }
        }
    }
}

/// `text` as the whole of `file`: a new copy beside it, renamed over it, so a reader never sees half.
fn write_whole(file: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut new = file.as_os_str().to_owned();
    new.push(".tmp");
    std::fs::write(&new, text)?;
    std::fs::rename(&new, file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::parse_str;
    use crate::tests::scratch;
    use std::io::Cursor;
    use std::os::unix::net::UnixStream;

    /// What the tap passed on to the agent.
    #[derive(Clone, Default)]
    struct Seen(Arc<Mutex<Vec<u8>>>);

    impl Write for Seen {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Seen {
        fn text(&self) -> String {
            String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
        }
    }

    fn sh(script: &str) -> Vec<String> {
        vec!["/bin/sh".into(), "-c".into(), script.into()]
    }

    const QUICK: Duration = Duration::from_millis(300);

    #[test]
    fn passes_both_ways_unchanged_and_notes_the_calls() {
        let dir = scratch("tap-both");
        let file = PathBuf::from(format!("{}/agents/1.json", dir));
        let requests = [
            r#"{"jsonrpc":"2.0","id":0,"method":"initialize","params":{}}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"click","arguments":{"pid":501,"window_id":77,"session":"agy-a-3","element_token":"s1:4"}}}"#,
            "not json, passed on all the same",
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"type_text","arguments":{"text":"my secret","session":"agy-a-3"}}}"#,
            r#"[{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_window_state","arguments":{"pid":502,"window_id":78}}}]"#,
        ];
        // The last line has no newline: it goes on as it came.
        let input = requests.join("\n");
        let seen = Seen::default();
        // The command echoes what it gets.
        let code = run(&["/bin/cat".into()], Cursor::new(input.clone().into_bytes()), seen.clone(), Some(file.clone()), false, QUICK);
        assert_eq!(code, 0);
        assert_eq!(seen.text(), input);
        let state = parse_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        let keys: Vec<&String> = state.as_object().unwrap().iter().map(|(k, _)| k).collect();
        assert_eq!(keys, ["tap_pid", "agent_pid", "agent", "started", "cwd", "claude_session_id", "claude_project_dir", "busy",
            "last", "cursor", "events", "ended"]);
        assert_eq!(state.get("tap_pid"), &Value::Int(std::process::id() as i64));
        assert!(state.get("busy").as_number().is_some() && state.get("ended").as_number().is_some());
        // The latest call that named a window, a read in a batch; the actions leave reads out.
        let last = state.get("last");
        assert_eq!((last.get("tool").as_str(), last.get("pid"), last.get("window_id")), (Some("get_window_state"), &Value::Int(502), &Value::Int(78)));
        let events = state.get("events").as_array().unwrap();
        let what: Vec<&str> = events.iter().map(|e| e.get("what").as_str().unwrap()).collect();
        assert_eq!(what, ["[4]", "9 characters"], "never the text typed");
        assert_eq!(events[0].get("session").as_str(), Some("agy-a-3"));
        assert!(!std::fs::read_to_string(&file).unwrap().contains("secret"));
    }

    #[test]
    fn a_batch_of_steps_names_its_window_in_the_steps() {
        let mut s = State::new(None);
        let steps = r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"run_steps","arguments":{"steps":[
            {"tool":"click","args":{"pid":7,"window_id":70,"session":"codex-b-1"}},{"tool":"press_key","args":{"pid":7,"key":"return"}}]}}}"#;
        assert!(s.note(steps.replace('\n', "").as_bytes()));
        let last = s.map.at("last");
        assert_eq!((last.get("pid"), last.get("window_id"), last.get("session").as_str()), (&Value::Int(7), &Value::Int(70), Some("codex-b-1")));
        assert_eq!(s.map.at("events").as_array().unwrap()[0].get("what").as_str(), Some("2 steps: click, press_key"));
        assert!(!s.note(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}\n"), "only tool calls count");
    }

    #[test]
    fn keeps_only_the_latest_actions() {
        let mut s = State::new(None);
        for i in 0..40 {
            let call = format!(r#"{{"jsonrpc":"2.0","id":{},"method":"tools/call","params":{{"name":"click","arguments":{{"x":{},"y":0}}}}}}"#, i, i);
            s.note(call.as_bytes());
        }
        let events = s.map.at("events").as_array().unwrap();
        assert_eq!(events.len(), MAX_EVENTS);
        assert_eq!(events[0].get("what").as_str(), Some("(10, 0)"));
    }

    #[test]
    fn a_file_it_cannot_write_changes_nothing_for_the_agent() {
        let dir = scratch("tap-nofile");
        std::fs::write(format!("{}/blocker", dir), "a file, not a folder").unwrap();
        let file = PathBuf::from(format!("{}/blocker/agents/1.json", dir));
        let input = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"click\",\"arguments\":{\"pid\":1,\"window_id\":2}}}\n";
        let seen = Seen::default();
        let code = run(&["/bin/cat".into()], Cursor::new(input.as_bytes().to_vec()), seen.clone(), Some(file.clone()), false, QUICK);
        assert_eq!((code, seen.text().as_str()), (0, input));
        assert!(!file.exists());
    }

    #[test]
    fn ends_when_the_command_does_while_the_agent_still_has_its_side_open() {
        let (agent, input) = UnixStream::pair().unwrap();
        (&agent).write_all(b"hello\n").unwrap();
        let seen = Seen::default();
        let t0 = Instant::now();
        let code = run(&sh("read line; echo \"got $line\"; exit 3"), input, seen.clone(), None, false, QUICK);
        assert_eq!((code, seen.text().as_str()), (3, "got hello\n"));
        assert!(t0.elapsed() < Duration::from_secs(5));
        drop(agent);
    }

    #[test]
    fn ends_when_the_agent_closes_its_side() {
        let seen = Seen::default();
        // The command finishes its output after its input ends, and it all reaches the agent.
        let code = run(&sh("cat; echo bye; exit 5"), Cursor::new(b"hi\n".to_vec()), seen.clone(), None, false, QUICK);
        assert_eq!((code, seen.text().as_str()), (5, "hi\nbye\n"));
        // A command that doesn't end with its input is asked to.
        let t0 = Instant::now();
        let code = run(&sh("exec sleep 30"), Cursor::new(Vec::new()), Seen::default(), None, false, QUICK);
        assert_eq!(code, 128 + libc::SIGTERM);
        assert!(t0.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn says_when_the_command_cannot_start() {
        let code = run(&["/nonexistent/deskmate-driver".into(), "mcp".into()], Cursor::new(Vec::new()), Seen::default(), None, false, QUICK);
        assert_eq!(code, 127);
    }
}
