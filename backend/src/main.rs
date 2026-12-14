//! Deskmate's backend: tells the Deskmate app which agents are at work in this Mac's apps, where,
//! and what they say and do (their conversations, read from the agents' own logs), and carries
//! the person's Watch, Take over and hand-back to Deskmate Driver's daemon.
//!
//!     deskmate-backend [--log FILE]
//!     deskmate-backend tap [command args…]
//!
//! Listens on 127.0.0.1:47811 (DESKMATE_PORT) only, under a random token kept in
//! ~/Library/Caches/deskmate/token, and quits after 15 minutes without a request. With `tap` it is
//! instead an agent's MCP server command: it runs the driver and notes what the agent does (tap.rs).
//!
//! Its own reads of the driver never name a session and are display-only, so they can't disturb an
//! agent's session or element tokens.

mod api;
mod app;
mod daemon;
mod driver;
mod front;
mod http;
mod json;
mod labels;
mod readers;
mod sessions;
mod tap;
mod token;
mod util;
#[cfg(test)]
mod tests;

use app::{App, Config, DRIVER, FEED_NAMESPACES};
use std::net::TcpListener;
use std::sync::Arc;

/// The home folder: $HOME, else the user's entry in the password database; no trailing slash.
fn home() -> String {
    let h = std::env::var("HOME").ok().unwrap_or_else(|| unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() {
            String::new()
        } else {
            std::ffi::CStr::from_ptr((*pw).pw_dir).to_string_lossy().into_owned()
        }
    });
    let h = h.trim_end_matches('/');
    if h.is_empty() { "/".into() } else { h.into() }
}

/// `--log FILE`: the app starts the service with no way to send a child's output to a file, so the
/// service appends its own output there.
fn log_to(path: &str) {
    if let Some((dir, _)) = path.rsplit_once('/') {
        if !dir.is_empty() {
            let _ = std::fs::create_dir_all(dir);
        }
    }
    let c = match std::ffi::CString::new(path) {
        Ok(c) => c,
        Err(_) => return,
    };
    unsafe {
        let fd = libc::open(c.as_ptr(), libc::O_WRONLY | libc::O_CREAT | libc::O_APPEND | libc::O_CLOEXEC, 0o644);
        if fd >= 0 {
            libc::dup2(fd, 1);
            libc::dup2(fd, 2);
            libc::close(fd);
        }
    }
}

fn main() {
    let home = home();
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("tap") {
        std::process::exit(tap::main(&home, &args[2..]));
    }
    let port = match std::env::var("DESKMATE_PORT") {
        Err(_) => 47811,
        Ok(p) => match util::parse_int(&p).and_then(|n| u16::try_from(n).ok()) {
            Some(n) => n,
            None => {
                eprintln!("deskmate: DESKMATE_PORT={:?} is not a port", p);
                std::process::exit(1);
            }
        },
    };
    let token = match token::read_token(&app::Paths::new(&home).cache) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("deskmate: can't keep the token in ~/Library/Caches/deskmate ({})", util::os_error(&e));
            std::process::exit(1);
        }
    };
    if args.len() == 3 && args[1] == "--log" {
        log_to(&args[2]);
    }
    let listener = match TcpListener::bind(("127.0.0.1", port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("deskmate: 127.0.0.1:{} is unavailable ({})", port, util::os_error(&e));
            std::process::exit(1);
        }
    };
    let app = Arc::new(App::new(Config {
        driver: driver::spawn_starter(DRIVER.to_string()),
        home,
        port,
        token: token.clone(),
        namespaces: FEED_NAMESPACES.iter().map(|s| s.to_string()).collect(),
        keep_ended: std::env::var("DESKMATE_KEEP_ENDED").map_or(false, |v| !v.is_empty()),
    }));
    for feed in &app.feeds {
        let feed = feed.clone();
        std::thread::spawn(move || feed.run());
    }
    let a = app.clone();
    std::thread::spawn(move || a.front.loop_forever());
    let a = app.clone();
    std::thread::spawn(move || api::quit_when_unused(&a));
    let a = app.clone();
    std::thread::spawn(move || api::release_app_holds_when_quiet(&a));
    println!("deskmate: http://127.0.0.1:{}/{}/", port, token);
    http::serve(app, listener);
}
