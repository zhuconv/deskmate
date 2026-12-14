//! A Deskmate Driver MCP connection of the backend's own (`deskmate-driver mcp` on stdio). It never
//! names a session. Used for reads (list_windows) and Watch's bring_to_front.

use crate::json::{dumps, parse_bytes, same_value, text_of, type_name, Map, Value};
use crate::obj;
use crate::util::os_error;
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Instant;

/// A running MCP server: what we write to and read from, and its process when it is one.
pub struct Proc {
    pub child: Option<Child>,
    pub input: Box<dyn Write + Send>,
    pub output: File,
}

pub type Starter = Box<dyn Fn() -> Result<Proc, String> + Send + Sync>;

/// Starts `<program> mcp`; a failure reads as "[Errno 2] No such file or directory: '<program>'".
pub fn spawn_starter(program: String) -> Starter {
    Box::new(move || {
        let mut child = Command::new(&program)
            .arg("mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("{}: '{}'", os_error(&e), program))?;
        let input = child.stdin.take().ok_or("no stdin")?;
        let output = File::from(std::os::fd::OwnedFd::from(child.stdout.take().ok_or("no stdout")?));
        Ok(Proc { child: Some(child), input: Box::new(input), output })
    })
}

struct Conn {
    p: Option<Proc>,
    n: i64,
    buf: Vec<u8>,
}

pub struct Driver {
    start: Starter,
    conn: Mutex<Conn>,
}

impl Conn {
    fn send(&mut self, msg: &Map) -> Result<(), String> {
        let p = self.p.as_mut().ok_or("Deskmate Driver exited")?;
        let mut line = dumps(&Value::Object(msg.clone()));
        line.push('\n');
        p.input.write_all(line.as_bytes()).and_then(|_| p.input.flush()).map_err(|e| os_error(&e))
    }

    fn read_line(&mut self, deadline: Instant, timeout: f64) -> Result<Vec<u8>, String> {
        loop {
            if let Some(i) = memchr::memchr(b'\n', &self.buf) {
                let line = self.buf[..=i].to_vec();
                self.buf.drain(..=i);
                return Ok(line);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            let gave_up = || format!("Deskmate Driver gave no answer in {}s", timeout as i64);
            if left.is_zero() {
                return Err(gave_up());
            }
            let p = self.p.as_mut().ok_or("Deskmate Driver exited")?;
            let mut pfd = libc::pollfd { fd: p.output.as_raw_fd(), events: libc::POLLIN, revents: 0 };
            let ms = left.as_millis().min(i32::MAX as u128).max(1) as i32;
            let r = unsafe { libc::poll(&mut pfd, 1, ms) };
            if r < 0 {
                let e = std::io::Error::last_os_error();
                if e.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(os_error(&e));
            }
            if r == 0 {
                return Err(gave_up());
            }
            let mut chunk = [0u8; 65536];
            match p.output.read(&mut chunk) {
                Ok(0) => {
                    if self.buf.is_empty() {
                        return Err("Deskmate Driver exited".into());
                    }
                    return Ok(std::mem::take(&mut self.buf));
                }
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => return Err(os_error(&e)),
            }
        }
    }

    fn request(&mut self, method: &str, params: Value, timeout: f64) -> Result<Value, String> {
        self.n += 1;
        let rid = self.n;
        self.send(&obj! { "jsonrpc" => "2.0", "id" => rid, "method" => method, "params" => params })?;
        let deadline = Instant::now() + std::time::Duration::from_secs_f64(timeout);
        loop {
            let line = self.read_line(deadline, timeout)?;
            let msg = parse_bytes(&line).ok_or("Expecting value: line 1 column 1 (char 0)")?;
            if !msg.is_object() {
                return Err(format!("'{}' object has no attribute 'get'", type_name(&msg)));
            }
            if same_value(msg.get("id"), &Value::Int(rid)) {
                return Ok(msg);
            }
        }
    }

    fn exited(&mut self) -> bool {
        match &mut self.p {
            None => true,
            Some(p) => match &mut p.child {
                Some(c) => !matches!(c.try_wait(), Ok(None)),
                None => false,
            },
        }
    }

    fn stop(&mut self) {
        if let Some(mut p) = self.p.take() {
            if let Some(c) = &mut p.child {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
        self.buf.clear();
    }
}

impl Driver {
    pub fn new(start: Starter) -> Driver {
        Driver { start, conn: Mutex::new(Conn { p: None, n: 0, buf: Vec::new() }) }
    }

    fn start(&self, c: &mut Conn) -> Result<(), String> {
        c.stop();
        c.p = Some((self.start)()?);
        c.n = 0;
        let init = obj! {
            "protocolVersion" => "2025-06-18", "capabilities" => Map::new(),
            "clientInfo" => obj! { "name" => "deskmate", "version" => "1" },
        };
        c.request("initialize", Value::Object(init), 15.0)?;
        c.send(&obj! { "jsonrpc" => "2.0", "method" => "notifications/initialized" })
    }

    /// (structuredContent, None) or (None, error text).
    pub fn call(&self, tool: &str, args: Map, timeout: f64) -> (Option<Value>, Option<String>) {
        let mut c = crate::app::lock(&self.conn);
        let mut err = String::new();
        let params = Value::Object(obj! { "name" => tool, "arguments" => args });
        for _ in 0..2 {
            let attempt = (|| -> Result<Value, String> {
                if c.exited() {
                    self.start(&mut c)?;
                }
                c.request("tools/call", params.clone(), timeout)
            })();
            match attempt {
                Ok(msg) => {
                    let res = msg.get("result");
                    let res = if res.truthy() { res.clone() } else { Value::Object(Map::new()) };
                    if msg.get("error").truthy() || res.get("isError").truthy() {
                        let text = match res.get("content") {
                            Value::Array(cs) => cs
                                .iter()
                                .filter(|b| b.get("type").as_str() == Some("text"))
                                .map(|b| b.get("text").as_str().unwrap_or(""))
                                .collect::<Vec<_>>()
                                .join(" "),
                            _ => String::new(),
                        };
                        let message = msg.get("error").get("message");
                        let why = if message.truthy() {
                            text_of(message)
                        } else if !text.is_empty() {
                            text
                        } else {
                            "Deskmate Driver refused".into()
                        };
                        return (None, Some(why));
                    }
                    let sc = res.get("structuredContent");
                    return (Some(if sc.truthy() { sc.clone() } else { Value::Object(Map::new()) }), None);
                }
                Err(e) => {
                    c.stop();
                    err = e;
                }
            }
        }
        (None, Some(format!("Can't reach Deskmate Driver: {}", err)))
    }
}

#[cfg(test)]
pub mod fake {
    //! An MCP server on pipes, answering tools/call with whatever `answer` returns.
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::fd::FromRawFd;
    use std::sync::Arc;

    pub type Answer = Arc<dyn Fn(&str, &Value) -> Value + Send + Sync>;

    pub fn starter(answer: Answer, calls: Arc<Mutex<Vec<(String, Value)>>>) -> Starter {
        Box::new(move || {
            let (mut a, mut b) = ([0i32; 2], [0i32; 2]);
            unsafe {
                libc::pipe(a.as_mut_ptr());
                libc::pipe(b.as_mut_ptr());
            }
            // a: us -> server, b: server -> us
            let to_server = unsafe { File::from_raw_fd(a[1]) };
            let server_in = unsafe { File::from_raw_fd(a[0]) };
            let mut server_out = unsafe { File::from_raw_fd(b[1]) };
            let from_server = unsafe { File::from_raw_fd(b[0]) };
            let answer = answer.clone();
            let calls = calls.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(server_in).lines() {
                    let Ok(line) = line else { break };
                    let msg = crate::json::parse_str(&line).unwrap();
                    let id = msg.get("id").clone();
                    let reply = match msg.get("method").as_str() {
                        Some("initialize") => obj! { "jsonrpc" => "2.0", "id" => id, "result" => obj! { "protocolVersion" => "2025-06-18" } },
                        Some("tools/call") => {
                            let name = msg.get("params").get("name").as_str().unwrap_or("").to_string();
                            let args = msg.get("params").get("arguments").clone();
                            calls.lock().unwrap().push((name.clone(), args.clone()));
                            obj! { "jsonrpc" => "2.0", "id" => id, "result" => answer(&name, &args) }
                        }
                        _ => continue,
                    };
                    let mut out = dumps(&Value::Object(reply));
                    out.push('\n');
                    if server_out.write_all(out.as_bytes()).is_err() {
                        break;
                    }
                }
            });
            Ok(Proc { child: None, input: Box::new(to_server), output: from_server })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn calls_tools_and_reports_refusals() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let answer: fake::Answer = Arc::new(|name, _args| match name {
            "list_windows" => Value::Object(obj! { "structuredContent" => obj! { "windows" => vec![Value::Object(obj! { "window_id" => 7i64 })] } }),
            _ => Value::Object(obj! { "isError" => true, "content" => vec![Value::Object(obj! { "type" => "text", "text" => "no such tool" })] }),
        });
        let d = Driver::new(fake::starter(answer, calls.clone()));
        let (sc, err) = d.call("list_windows", obj! { "pid" => 5i64 }, 5.0);
        assert_eq!(err, None);
        assert_eq!(sc.unwrap().get("windows").as_array().unwrap().len(), 1);
        let (sc, err) = d.call("nope", Map::new(), 5.0);
        assert_eq!((sc, err.as_deref()), (None, Some("no such tool")));
        // Every call names no session: only the arguments it was given.
        let seen = calls.lock().unwrap();
        assert_eq!(seen[0], ("list_windows".to_string(), Value::Object(obj! { "pid" => 5i64 })));
    }

    #[test]
    fn says_when_the_driver_is_missing() {
        let d = Driver::new(spawn_starter("/nonexistent/deskmate-driver".into()));
        let (sc, err) = d.call("list_windows", Map::new(), 1.0);
        assert!(sc.is_none());
        assert_eq!(err.unwrap(), "Can't reach Deskmate Driver: [Errno 2] No such file or directory: '/nonexistent/deskmate-driver'");
    }
}
