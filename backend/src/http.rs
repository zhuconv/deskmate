//! The HTTP side: 127.0.0.1 only, one request per connection (HTTP/1.0, as Python's
//! BaseHTTPRequestHandler answers), every path under the random token. Only this Mac's own pages can
//! reach it by name (the Host check stops DNS rebinding), and a POST must carry a JSON body, which a
//! page on another site can't send here without a CORS preflight this service never answers.

use crate::api;
use crate::app::App;
use crate::json::{dumps, dumps_ascii, parse_bytes, repr_str, type_name, Map, Value};
use crate::obj;
use crate::util::{is_space, parse_float, parse_int, split_ws, take_chars};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::Arc;

pub struct Response {
    pub code: u16,
    pub ctype: &'static str,
    pub body: Vec<u8>,
}

const JSON: &str = "application/json; charset=utf-8";

fn text(code: u16, body: &str) -> Response {
    Response { code, ctype: "text/plain", body: body.as_bytes().to_vec() }
}

fn json(m: Map) -> Response {
    Response { code: 200, ctype: JSON, body: dumps(&Value::Object(m)).into_bytes() }
}

fn json_ascii(m: Map) -> Response {
    Response { code: 200, ctype: JSON, body: dumps_ascii(&Value::Object(m)).into_bytes() }
}

/// What Python sends for an exception inside a handler: 500 and the exception's text.
fn failed(why: &str) -> Response {
    Response { code: 500, ctype: JSON, body: dumps_ascii(&Value::Object(obj! { "error" => why })).into_bytes() }
}

fn reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Request Entity Too Large",
        414 => "Request-URI Too Long",
        415 => "Unsupported Media Type",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        505 => "HTTP Version Not Supported",
        _ => "",
    }
}

fn http_date() -> String {
    let t = crate::util::now() as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::gmtime_r(&t, &mut tm) };
    const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    format!(
        "{}, {:02} {} {} {:02}:{:02}:{:02} GMT",
        DAYS[tm.tm_wday as usize % 7],
        tm.tm_mday,
        MONTHS[tm.tm_mon as usize % 12],
        tm.tm_year + 1900,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec
    )
}

fn write_response(stream: &mut TcpStream, r: &Response) {
    let head = format!(
        "HTTP/1.0 {} {}\r\nServer: deskmate\r\nDate: {}\r\nContent-Type: {}\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n\r\n",
        r.code,
        reason(r.code),
        http_date(),
        r.ctype,
        r.body.len()
    );
    let mut out = head.into_bytes();
    out.extend_from_slice(&r.body);
    let _ = stream.write_all(&out);
    let _ = stream.flush();
}

// ───────────────────────── URLs ─────────────────────────

/// `urlparse(target)`: (path, query).
pub fn split_target(target: &str) -> (String, String) {
    let mut url = target;
    // a scheme ("http:") and a netloc ("//host")
    if let Some(i) = url.find(':') {
        if i > 0 && url[..i].chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c)) {
            url = &url[i + 1..];
        }
    }
    if let Some(rest) = url.strip_prefix("//") {
        url = &rest[rest.find(['/', '?', '#']).unwrap_or(rest.len())..];
    }
    let url = url.split('#').next().unwrap_or("");
    let (path, query) = match url.split_once('?') {
        Some((p, q)) => (p, q),
        None => (url, ""),
    };
    // ;params after the last segment
    let last = path.rfind('/').map_or(0, |i| i);
    let path = match path[last..].find(';') {
        Some(j) => &path[..last + j],
        None => path,
    };
    (path.to_string(), query.to_string())
}

/// `urllib.parse.unquote(s.replace("+", " "))` of a request target decoded as Latin-1: ASCII runs
/// are %-decoded as UTF-8 (bad bytes become U+FFFD), other characters stay as they are.
fn unquote_plus(s: &str) -> String {
    let s = s.replace('+', " ");
    let mut out = String::new();
    let mut run: Vec<u8> = Vec::new();
    let flush = |run: &mut Vec<u8>, out: &mut String| {
        out.push_str(&String::from_utf8_lossy(run));
        run.clear();
    };
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if !c.is_ascii() {
            flush(&mut run, &mut out);
            out.push(c);
            i += 1;
            continue;
        }
        if c == '%' && i + 2 < chars.len() && chars[i + 1].is_ascii_hexdigit() && chars[i + 2].is_ascii_hexdigit() {
            let v = u8::from_str_radix(&format!("{}{}", chars[i + 1], chars[i + 2]), 16).unwrap();
            run.push(v);
            i += 3;
            continue;
        }
        run.push(c as u8);
        i += 1;
    }
    flush(&mut run, &mut out);
    out
}

/// `parse_qsl(query, keep_blank_values)`.
pub fn parse_qsl(query: &str, keep_blank: bool) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for field in query.split('&') {
        if field.is_empty() {
            continue;
        }
        let (name, value) = match field.split_once('=') {
            Some((n, v)) => (n, v),
            None if keep_blank => (field, ""),
            None => continue,
        };
        if !value.is_empty() || keep_blank {
            out.push((unquote_plus(name), unquote_plus(value)));
        }
    }
    out
}

/// `{k: v[0] for k, v in parse_qs(query).items()}[key]`.
fn first<'a>(q: &'a [(String, String)], key: &str) -> Option<&'a str> {
    q.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

// ───────────────────────── requests ─────────────────────────

struct Request {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
}

impl Request {
    /// `self.headers.get(name)`: the first one, case-insensitively.
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

fn latin1(b: &[u8]) -> String {
    b.iter().map(|&c| c as char).collect()
}

/// Reads a request line or a header line, at most `max` bytes.
fn read_line(r: &mut BufReader<&TcpStream>, max: usize) -> std::io::Result<Vec<u8>> {
    let mut line = Vec::new();
    r.by_ref().take(max as u64).read_until(b'\n', &mut line)?;
    Ok(line)
}

/// The request line and headers; Err is the answer to a malformed request (None: just close).
fn read_head(r: &mut BufReader<&TcpStream>) -> Result<Request, Option<Response>> {
    let raw = read_line(r, 65537).map_err(|_| None)?;
    if raw.len() > 65536 {
        return Err(Some(text(414, "Request-URI Too Long")));
    }
    if raw.is_empty() {
        return Err(None);
    }
    let line = latin1(&raw);
    let line = line.trim_end_matches(['\r', '\n']);
    let words: Vec<&str> = split_ws(line).collect();
    let (method, target) = match words.len() {
        0 => return Err(None),
        3 => {
            let v = words[2];
            if !v.starts_with("HTTP/") {
                return Err(Some(text(400, "Bad request version")));
            }
            let nums: Vec<&str> = v[5..].split('.').collect();
            let ok = nums.len() == 2 && nums.iter().all(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()));
            if !ok {
                return Err(Some(text(400, "Bad request version")));
            }
            if nums[0].parse::<u32>().unwrap_or(9) >= 2 {
                return Err(Some(text(505, "Invalid HTTP version")));
            }
            (words[0], words[1])
        }
        2 if words[0] == "GET" => (words[0], words[1]),
        2 => return Err(Some(text(400, "Bad HTTP/0.9 request type"))),
        _ => return Err(Some(text(400, "Bad request syntax"))),
    };
    let mut headers: Vec<(String, String)> = Vec::new();
    loop {
        let raw = read_line(r, 65537).map_err(|_| None)?;
        if raw.len() > 65536 {
            return Err(Some(text(431, "Line too long")));
        }
        if raw.is_empty() || raw == b"\r\n" || raw == b"\n" {
            break;
        }
        if headers.len() >= 100 {
            return Err(Some(text(431, "Too many headers")));
        }
        let h = latin1(&raw);
        if h.starts_with([' ', '\t']) {
            if let Some(last) = headers.last_mut() {
                last.1.push_str(h.trim_end_matches(['\r', '\n']));
            }
            continue;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.push((k.to_string(), v.trim_start_matches([' ', '\t']).trim_end_matches(['\r', '\n']).to_string()));
        }
    }
    Ok(Request { method: method.to_string(), target: target.to_string(), headers })
}

pub fn serve(app: Arc<App>, listener: TcpListener) {
    for stream in listener.incoming() {
        let stream = match stream {
            Ok(s) => s,
            Err(_) => continue,
        };
        let app = app.clone();
        std::thread::spawn(move || handle(&app, stream));
    }
}

fn handle(app: &App, mut stream: TcpStream) {
    let mut reader = BufReader::new(&stream);
    let answer = match read_head(&mut reader) {
        Err(None) => None,
        Err(Some(r)) => Some(r),
        Ok(req) => match req.method.as_str() {
            "GET" => Some(get(app, &req)),
            "POST" => post(app, &req, &mut reader),
            _ => Some(text(501, "Unsupported method")),
        },
    };
    drop(reader);
    if let Some(r) = answer {
        write_response(&mut stream, &r);
    }
    let _ = stream.shutdown(Shutdown::Write);
}

fn host_ok(app: &App, req: &Request) -> bool {
    let host = req.header("Host").unwrap_or("");
    host == format!("127.0.0.1:{}", app.port) || host == format!("localhost:{}", app.port)
}

/// `int(text)`'s complaint.
fn int_error(s: &str) -> String {
    format!("invalid literal for int() with base 10: {}", take_chars(&repr_str(s), 200))
}

fn get(app: &App, req: &Request) -> Response {
    if !host_ok(app, req) {
        return text(403, "forbidden");
    }
    let (path, query) = split_target(&req.target);
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() < 3 || parts[1] != app.token {
        return text(404, "not found");
    }
    app.touch();
    let q = parse_qsl(&query, false);
    match parts[2..].join("/").as_str() {
        "api/state" => json(api::state_payload(app, first(&q, "agent"))),
        "api/front" => {
            if first(&q, "after").is_none() {
                return json_ascii(app.front.payload());
            }
            let after = parse_int(first(&q, "after").unwrap_or("-1"));
            let wait = first(&q, "wait").map_or(Some(20.0), parse_float);
            match (after, wait) {
                (Some(after), Some(wait)) => {
                    let wait = if wait.is_nan() { 0.0 } else { wait.clamp(0.0, 20.0) };
                    json_ascii(app.front.wait(after, wait))
                }
                _ => text(400, "bad request"),
            }
        }
        "api/held" => json(obj! {
            "now" => crate::util::now(), "held" => api::all_held(app), "agents" => api::all_agent_windows(app),
        }),
        "api/window" => {
            let pid = parse_int(first(&q, "pid").unwrap_or(""));
            let wid = parse_int(first(&q, "window_id").unwrap_or(""));
            match (pid, wid) {
                (Some(p), Some(w)) => {
                    let (info, err) = api::window_info(app, &Value::Int(p), &Value::Int(w));
                    json(obj! { "window" => info, "error" => err })
                }
                _ => text(400, "bad request"),
            }
        }
        "api/chat" => {
            let since = match first(&q, "since") {
                None => 0,
                Some(s) => match parse_int(s) {
                    Some(n) => n,
                    None => return failed(&int_error(s)),
                },
            };
            let blank = parse_qsl(&query, true);
            let shown = first(&blank, "shown");
            json(api::chat_wait(app, first(&q, "agent"), since, first(&q, "wait") == Some("1"), first(&q, "live").unwrap_or(""), shown))
        }
        _ => text(404, "not found"),
    }
}

fn post(app: &App, req: &Request, reader: &mut BufReader<&TcpStream>) -> Option<Response> {
    if !host_ok(app, req) {
        return Some(text(403, "forbidden"));
    }
    let (path, _) = split_target(&req.target);
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() < 3 || parts[1] != app.token {
        return Some(text(404, "not found"));
    }
    let ctype = req.header("Content-Type").unwrap_or("");
    if ctype.split(';').next().unwrap_or("").trim_matches(is_space) != "application/json" {
        return Some(text(415, "json only"));
    }
    let length = match req.header("Content-Length") {
        None | Some("") => 0,
        Some(v) => match parse_int(v) {
            Some(n) => n.max(0),
            None => return None, // Python's handler fails here and closes the connection
        },
    };
    if length > 65536 {
        // Read what was sent (within reason) first, so the answer isn't lost to a reset connection.
        let _ = reader.get_ref().set_read_timeout(Some(std::time::Duration::from_secs(2)));
        let _ = std::io::copy(&mut reader.by_ref().take((length as u64).min(1 << 20)), &mut std::io::sink());
        return Some(text(413, "too large"));
    }
    let mut body = vec![0u8; length as usize];
    if reader.read_exact(&mut body).is_err() {
        return None;
    }
    let body = match parse_bytes(if body.is_empty() { b"{}" } else { &body }) {
        Some(b) => b,
        None => return Some(text(400, "bad json")),
    };
    app.touch();
    let rest = parts[2..].join("/");
    let known = ["api/control", "api/front", "api/watch", "api/return-window", "api/agent-done"];
    if !known.contains(&rest.as_str()) {
        return Some(text(404, "not found"));
    }
    if !body.is_object() {
        return Some(failed(&format!("'{}' object has no attribute 'get'", type_name(&body))));
    }
    Some(match rest.as_str() {
        "api/control" => match api::control_action(app, &body) {
            Ok(m) => json(m),
            Err(e) => failed(&e.0),
        },
        "api/front" => json(api::bring_forward(app, &body)),
        "api/watch" => json(api::watch_window(app, &body)),
        "api/return-window" => json(api::return_window(app, &body)),
        _ => json(api::agent_done(app, &body)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_like_python() {
        assert_eq!(split_target("/tok/api/state?agent=a%20b#x"), ("/tok/api/state".into(), "agent=a%20b".into()));
        assert_eq!(split_target("http://127.0.0.1:1/tok/api/held"), ("/tok/api/held".into(), "".into()));
        assert_eq!(split_target("/tok/api/state;p=1?x=1"), ("/tok/api/state".into(), "x=1".into()));
        let q = parse_qsl("since=3&live=tool%7C1.0%7CClick+%E2%80%9C7%E2%80%9D&shown=&x&agent=%ZZ", false);
        assert_eq!(q, vec![("since".into(), "3".into()), ("live".into(), "tool|1.0|Click “7”".into()), ("agent".into(), "%ZZ".into())]);
        let blank = parse_qsl("shown=&x", true);
        assert_eq!(blank, vec![("shown".into(), "".into()), ("x".into(), "".into())]);
        assert_eq!(unquote_plus("%e2%80"), "\u{fffd}");
        assert_eq!(int_error("abc"), "invalid literal for int() with base 10: 'abc'");
    }
}
