//! The window in front of the person, read from CoreGraphics about eight times a second (no
//! subprocess, no permission: only owner, number, layer, alpha and frame are read). Deskmate
//! long-polls it, so its watch bar shows the moment the person brings an agent's window forward and
//! goes the moment they leave.

use crate::app::lock;
use crate::json::{Map, Value};
use crate::obj;
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(120);

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FrontNow {
    pub pid: Option<i64>,
    pub window_id: Option<i64>,
    pub bounds: Option<(f64, f64, f64, f64)>,
}

impl FrontNow {
    fn payload(&self, seq: i64) -> Map {
        let bounds = match self.bounds {
            Some((x, y, w, h)) => Value::Object(obj! { "x" => x, "y" => y, "width" => w, "height" => h }),
            None => Value::Null,
        };
        obj! { "pid" => self.pid, "window_id" => self.window_id, "bounds" => bounds, "seq" => seq }
    }
}

pub struct Front {
    state: Mutex<(i64, FrontNow)>,
    cond: Condvar,
}

impl Default for Front {
    fn default() -> Self {
        Front { state: Mutex::new((0, FrontNow::default())), cond: Condvar::new() }
    }
}

impl Front {
    pub fn loop_forever(&self) {
        let mut drivers: HashMap<i64, bool> = HashMap::new();
        loop {
            let now = read(&mut drivers);
            self.set(now);
            std::thread::sleep(POLL);
        }
    }

    pub fn set(&self, now: FrontNow) {
        let mut s = lock(&self.state);
        if s.1 != now {
            s.1 = now;
            s.0 += 1;
            self.cond.notify_all();
        }
    }

    pub fn payload(&self) -> Map {
        let s = lock(&self.state);
        s.1.payload(s.0)
    }

    /// The front window once it differs from `after` (a seq), or as it is after `timeout`.
    pub fn wait(&self, after: i64, timeout: f64) -> Map {
        let deadline = Instant::now() + Duration::from_secs_f64(timeout.max(0.0));
        let mut s = lock(&self.state);
        while s.0 == after {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            s = self.cond.wait_timeout(s, left).unwrap_or_else(|e| e.into_inner()).0;
        }
        s.1.payload(s.0)
    }
}

// ───────────────────────── CoreGraphics ─────────────────────────

#[repr(C)]
#[derive(Default)]
struct CGRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

type CFRef = *const c_void;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFRef;
    fn CGRectMakeWithDictionaryRepresentation(dict: CFRef, rect: *mut CGRect) -> bool;
    static kCGWindowLayer: CFRef;
    static kCGWindowOwnerPID: CFRef;
    static kCGWindowNumber: CFRef;
    static kCGWindowBounds: CFRef;
    static kCGWindowAlpha: CFRef;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFArrayGetCount(array: CFRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CFRef, i: isize) -> CFRef;
    fn CFDictionaryGetValue(dict: CFRef, key: CFRef) -> CFRef;
    fn CFNumberGetValue(number: CFRef, the_type: isize, value: *mut c_void) -> u8;
    fn CFRelease(cf: CFRef);
}

extern "C" {
    fn proc_pidpath(pid: i32, buffer: *mut c_void, size: u32) -> i32;
}

const ON_SCREEN_ONLY_NO_DESKTOP: u32 = 1 | 16;
const SINT64: isize = 4;
const DOUBLE: isize = 13;

unsafe fn int_of(d: CFRef, key: CFRef) -> Option<i64> {
    let r = CFDictionaryGetValue(d, key);
    if r.is_null() {
        return None;
    }
    let mut v: i64 = 0;
    if CFNumberGetValue(r, SINT64, &mut v as *mut i64 as *mut c_void) != 0 {
        Some(v)
    } else {
        None
    }
}

unsafe fn double_of(d: CFRef, key: CFRef) -> Option<f64> {
    let r = CFDictionaryGetValue(d, key);
    if r.is_null() {
        return None;
    }
    let mut v: f64 = 0.0;
    if CFNumberGetValue(r, DOUBLE, &mut v as *mut f64 as *mut c_void) != 0 {
        Some(v)
    } else {
        None
    }
}

/// Whether `pid` is a driver (ours, `deskmate`, or a terminal agent's cua-driver): its agent-cursor
/// overlay is a screen-sized window on the ordinary layer, kept just above the window the agent
/// works in, so it is never the window in front.
fn is_driver(pid: Option<i64>, cache: &mut HashMap<i64, bool>) -> bool {
    let pid = match pid {
        Some(p) if p != 0 => p,
        _ => return false,
    };
    if !cache.contains_key(&pid) {
        if cache.len() > 512 {
            cache.clear(); // pids get reused
        }
        let yes = executable(pid).map_or(false, |path| {
            let name = path.rsplit('/').next().unwrap_or("");
            name == "deskmate" || name.starts_with("deskmate-driver") || name.starts_with("cua-driver")
        });
        cache.insert(pid, yes);
    }
    cache[&pid]
}

/// The program process `pid` runs, with links resolved; None when it can't be read.
pub fn executable(pid: i64) -> Option<String> {
    let mut buf = [0u8; 4096];
    let n = unsafe { proc_pidpath(pid as i32, buf.as_mut_ptr() as *mut c_void, 4096) };
    if n <= 0 {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf8_lossy(&buf[..end]).into_owned())
}

/// On screen only, no desktop, front to back: the first ordinary window (layer 0) that shows and
/// isn't a sliver is the one the person works in; panels and the menu bar sit on other layers.
fn read(drivers: &mut HashMap<i64, bool>) -> FrontNow {
    unsafe {
        let windows = CGWindowListCopyWindowInfo(ON_SCREEN_ONLY_NO_DESKTOP, 0);
        if windows.is_null() {
            return FrontNow::default();
        }
        let mut found = FrontNow::default();
        for i in 0..CFArrayGetCount(windows) {
            let d = CFArrayGetValueAtIndex(windows, i);
            if int_of(d, kCGWindowLayer) != Some(0) || double_of(d, kCGWindowAlpha).unwrap_or(0.0) <= 0.0 {
                continue;
            }
            let mut r = CGRect::default();
            let b = CFDictionaryGetValue(d, kCGWindowBounds);
            if b.is_null() || !CGRectMakeWithDictionaryRepresentation(b, &mut r) {
                continue;
            }
            if r.w < 80.0 || r.h < 60.0 {
                continue;
            }
            let pid = int_of(d, kCGWindowOwnerPID);
            if is_driver(pid, drivers) {
                continue;
            }
            found = FrontNow { pid, window_id: int_of(d, kCGWindowNumber), bounds: Some((r.x, r.y, r.w, r.h)) };
            break;
        }
        CFRelease(windows);
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_poll_answers_on_change_or_timeout() {
        let f = std::sync::Arc::new(Front::default());
        assert_eq!(f.payload().at("seq"), &Value::Int(0));
        let t0 = Instant::now();
        let p = f.wait(0, 0.2);
        assert!(t0.elapsed() >= Duration::from_millis(190));
        assert_eq!(p.at("pid"), &Value::Null);
        let g = f.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            g.set(FrontNow { pid: Some(5), window_id: Some(9), bounds: Some((0.0, 25.0, 800.0, 600.0)) });
        });
        let p = f.wait(0, 5.0);
        assert_eq!(p.at("seq"), &Value::Int(1));
        assert_eq!(crate::json::dumps(&Value::Object(p)),
            r#"{"pid": 5, "window_id": 9, "bounds": {"x": 0.0, "y": 25.0, "width": 800.0, "height": 600.0}, "seq": 1}"#);
        // an older seq answers at once
        assert_eq!(f.wait(-1, 5.0).at("seq"), &Value::Int(1));
    }

    #[test]
    fn reads_the_window_list() {
        // Reading needs no permission; on a Mac with a screen it finds some window or none.
        let _ = read(&mut HashMap::new());
    }
}
