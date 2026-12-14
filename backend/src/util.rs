//! Text, numbers and times as the labels and the log readers take them: what counts as whitespace,
//! a text in one line, cutting by character, number formats, integers and floats from text, the
//! timestamps in the agents' logs, and when a process started.

use crate::json::{text_of, Value};
use std::time::{SystemTime, UNIX_EPOCH};

/// Whitespace: Unicode's, and the ASCII separators U+001C to U+001F.
pub fn is_space(c: char) -> bool {
    c.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&c)
}

/// Without the whitespace at either end.
pub fn strip(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// The words: the runs of text between whitespace.
pub fn split_ws(s: &str) -> impl Iterator<Item = &str> {
    s.split(is_space).filter(|p| !p.is_empty())
}

/// The words joined by single spaces.
pub fn join_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for p in split_ws(s) {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(p);
    }
    out
}

/// Nothing but ASCII whitespace.
pub fn blank_bytes(b: &[u8]) -> bool {
    b.iter().all(|c| matches!(c, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c))
}

pub fn char_len(s: &str) -> usize {
    s.chars().count()
}

/// The first `n` characters (code points).
pub fn take_chars(s: &str, n: usize) -> &str {
    match s.char_indices().nth(n) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

/// The first line: what comes before the first `\n`.
pub fn first_line(s: &str) -> &str {
    s.split('\n').next().unwrap_or("")
}

/// A text in one line of at most `n` characters.
pub fn one_line(s: &str, n: usize) -> String {
    let line = join_ws(s);
    if char_len(&line) <= n {
        line
    } else {
        let mut t = take_chars(&line, n.saturating_sub(1)).to_string();
        t.push('…');
        t
    }
}

/// `one_line` of any value as text; nothing for a null, false, zero or empty one.
pub fn one_line_v(v: &Value, n: usize) -> String {
    if v.truthy() {
        one_line(&text_of(v), n)
    } else {
        String::new()
    }
}

/// "1 character", "5 characters".
pub fn count(n: usize, word: &str) -> String {
    format!("{} {}{}", n, word, if n == 1 { "" } else { "s" })
}

/// A word character: a letter, a digit or `_`.
pub fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Case folded, to compare labels: lowercase, with the common full foldings (ß as ss).
pub fn casefold(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            'ß' | 'ẞ' => out.push_str("ss"),
            'ς' => out.push('σ'),
            'ſ' => out.push('s'),
            c => out.extend(c.to_lowercase()),
        }
    }
    out
}

/// Every character but an ASCII letter or digit as `-`: how Claude Code names a project folder.
pub fn dashed(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// Case-insensitive (ASCII) search for an ASCII needle.
pub fn find_ci(hay: &str, needle: &str) -> Option<usize> {
    let h = hay.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() {
        return Some(0);
    }
    (0..h.len().saturating_sub(n.len() - 1)).find(|&i| h[i..i + n.len()].eq_ignore_ascii_case(n))
}

// ───────────────────────── numbers ─────────────────────────

/// `x` in at most six significant digits, with an exponent when it is very large or small (C's `%g`).
pub fn fmt_g(x: f64) -> String {
    if x.is_nan() {
        return "nan".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "inf".into() } else { "-inf".into() };
    }
    if x == 0.0 {
        return if x.is_sign_negative() { "-0".into() } else { "0".into() };
    }
    let e = format!("{:.5e}", x);
    let (mant, exp) = e.split_at(e.find('e').unwrap());
    let exp: i32 = exp[1..].parse().unwrap_or(0);
    if exp < -4 || exp >= 6 {
        let mant = trim_zeros(mant);
        format!("{}e{}{:02}", mant, if exp < 0 { '-' } else { '+' }, exp.abs())
    } else {
        trim_zeros(&format!("{:.*}", (5 - exp) as usize, x)).to_string()
    }
}

fn trim_zeros(s: &str) -> &str {
    if s.contains('.') {
        s.trim_end_matches('0').trim_end_matches('.')
    } else {
        s
    }
}

/// `x` with one decimal, rounded half to even on the exact value.
pub fn fmt_1f(x: f64) -> String {
    if x.is_nan() {
        "nan".into()
    } else if x.is_infinite() {
        if x > 0.0 { "inf".into() } else { "-inf".into() }
    } else {
        format!("{:.1}", x)
    }
}

/// Digit groups: `1_000` but not `_1`, `1_` or `1__0`.
fn drop_underscores(s: &str) -> Option<String> {
    if !s.contains('_') {
        return Some(s.to_string());
    }
    let b = s.as_bytes();
    for (i, &c) in b.iter().enumerate() {
        if c == b'_' {
            let before = i > 0 && b[i - 1].is_ascii_digit();
            let after = b.get(i + 1).map_or(false, |c| c.is_ascii_digit());
            if !before || !after {
                return None;
            }
        }
    }
    Some(s.replace('_', ""))
}

/// An integer from text: surrounding whitespace, a sign, digit groups. Beyond i64 it saturates.
pub fn parse_int(s: &str) -> Option<i64> {
    let t = drop_underscores(strip(s))?;
    let (neg, digits) = match t.as_bytes().first()? {
        b'-' => (true, &t[1..]),
        b'+' => (false, &t[1..]),
        _ => (false, &t[..]),
    };
    if digits.is_empty() || !digits.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(match digits.parse::<i64>() {
        Ok(n) => if neg { -n } else { n },
        Err(_) => if neg { i64::MIN } else { i64::MAX },
    })
}

/// A float from text: surrounding whitespace, a sign, digit groups, inf, infinity and nan.
pub fn parse_float(s: &str) -> Option<f64> {
    let t = drop_underscores(strip(s))?;
    let body = t.trim_start_matches(['+', '-']);
    let lower = body.to_ascii_lowercase();
    if !(lower == "inf" || lower == "infinity" || lower == "nan") && !body.starts_with(|c: char| c.is_ascii_digit() || c == '.') {
        return None;
    }
    if t.len() - body.len() > 1 {
        return None;
    }
    t.parse::<f64>().ok()
}

/// An integer from a JSON value, as a pid may be written: an int, a bool, a float (its integer
/// part) or an integer in text; None for anything else.
pub fn to_int(v: &Value) -> Option<i64> {
    match v {
        Value::Int(i) => Some(*i),
        Value::Bool(b) => Some(*b as i64),
        Value::Float(f) if f.is_finite() && f.abs() < 9.2e18 => Some(f.trunc() as i64),
        Value::Str(s) => parse_int(s),
        _ => None,
    }
}

// ───────────────────────── time ─────────────────────────

pub fn now() -> f64 {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    d.as_secs() as f64 + d.subsec_nanos() as f64 * 1e-9
}

fn local_tm(t: i64) -> Option<libc::tm> {
    let tt = t as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let r = unsafe { libc::localtime_r(&tt, &mut tm) };
    if r.is_null() {
        None
    } else {
        Some(tm)
    }
}

/// The local time of day as HH:MM:SS.
pub fn clock() -> String {
    match local_tm(now() as i64) {
        Some(tm) => format!("{:02}:{:02}:{:02}", tm.tm_hour, tm.tm_min, tm.tm_sec),
        None => "??:??:??".into(),
    }
}

/// The local date of `t` as YYYY/MM/DD.
pub fn day_folder(t: f64) -> Option<String> {
    let tm = local_tm(t.floor() as i64)?;
    Some(format!("{:04}/{:02}/{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday))
}

fn is_leap(y: i64) -> bool {
    y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)
}

fn days_in_month(y: i64, m: i64) -> i64 {
    [31, if is_leap(y) { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][(m - 1) as usize]
}

/// Days since 0001-01-01 (that day is 1).
fn ymd_to_ord(y: i64, m: i64, d: i64) -> i64 {
    let prev = y - 1;
    let before_year = prev * 365 + prev / 4 - prev / 100 + prev / 400;
    let before_month: i64 = (1..m).map(|k| days_in_month(y, k)).sum();
    before_year + before_month + d
}

fn utc_to_seconds(y: i64, mo: i64, d: i64, h: i64, mi: i64, s: i64) -> Option<i64> {
    if !(1..=9999).contains(&y) {
        return None;
    }
    Some(((ymd_to_ord(y, mo, d) * 24 + h) * 60 + mi) * 60 + s)
}

const EPOCH_SECONDS: i64 = 719163 * 24 * 60 * 60;

fn local(u: i64) -> Option<i64> {
    let tm = local_tm(u - EPOCH_SECONDS)?;
    utc_to_seconds(
        tm.tm_year as i64 + 1900,
        tm.tm_mon as i64 + 1,
        tm.tm_mday as i64,
        tm.tm_hour as i64,
        tm.tm_min as i64,
        tm.tm_sec as i64,
    )
}

/// A local time with no offset as seconds since 0001-01-01; where the clocks go back, the first of the two.
fn local_to_seconds(y: i64, mo: i64, d: i64, h: i64, mi: i64, s: i64) -> Option<i64> {
    const MAX_FOLD: i64 = 24 * 3600;
    let t = utc_to_seconds(y, mo, d, h, mi, s)?;
    let a = local(t)? - t;
    let u1 = t - a;
    let t1 = local(u1)?;
    let b;
    if t1 == t {
        let u2 = u1 - MAX_FOLD;
        let bb = local(u2)? - u2;
        if a == bb {
            return Some(u1);
        }
        b = bb;
    } else {
        b = t1 - u1;
    }
    let u2 = t - b;
    let t2 = local(u2)?;
    if t2 == t {
        return Some(u2);
    }
    if t1 == t {
        return Some(u1);
    }
    Some(u1.max(u2))
}

fn digits_at(b: &[u8], at: usize, n: usize) -> Option<i64> {
    let mut v = 0i64;
    for k in 0..n {
        let c = *b.get(at + k)?;
        if !c.is_ascii_digit() {
            return None;
        }
        v = v * 10 + (c - b'0') as i64;
    }
    Some(v)
}

/// HH[:MM[:SS[.fff[fff]]]] over `b[start..end]` (it may read past `end`, into the rest of the
/// string): (h, m, s, µs, more text follows).
fn hh_mm_ss_ff(b: &[u8], start: usize, end: usize) -> Option<(i64, i64, i64, i64, bool)> {
    let at = |i: usize| b.get(i).copied().unwrap_or(0);
    let mut vals = [0i64; 3];
    let mut p = start;
    let mut i = 0;
    while i < 3 {
        vals[i] = digits_at(b, p, 2)?;
        p += 2;
        let c = at(p);
        p += 1;
        if p >= end {
            return Some((vals[0], vals[1], vals[2], 0, c != 0));
        } else if c == b':' {
            i += 1;
            continue;
        } else if c == b'.' {
            break;
        } else {
            return None;
        }
    }
    let remains = end - p;
    if remains != 6 && remains != 3 {
        return None;
    }
    let mut us = digits_at(b, p, remains)?;
    if remains == 3 {
        us *= 1000;
    }
    Some((vals[0], vals[1], vals[2], us, at(p + remains) != 0))
}

/// An ISO 8601 date and time as seconds since 1970: YYYY-MM-DD, then any one character and the
/// time (exactly 3 or 6 fraction digits), offsets as +HH:MM[:SS[.ffffff]], a time without one in
/// local time.
pub fn iso_timestamp(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    let year = digits_at(b, 0, 4)?;
    if b.get(4) != Some(&b'-') {
        return None;
    }
    let month = digits_at(b, 5, 2)?;
    if b.get(7) != Some(&b'-') {
        return None;
    }
    let day = digits_at(b, 8, 2)?;
    let (mut h, mut mi, mut sec, mut us) = (0, 0, 0, 0);
    let mut tz: Option<(i64, i64)> = None;
    if b.len() > 10 {
        let skip = if b[10] & 0x80 == 0 {
            11
        } else {
            match b[10] & 0xf0 {
                0xe0 => 13,
                0xf0 => 14,
                _ => 12,
            }
        };
        let t = b.get(skip..)?;
        let len = t.len();
        // The first sign starts the offset; an empty time part reads as no time at all.
        let tzpos = if len == 0 { 1 } else { t.iter().position(|&c| c == b'+' || c == b'-').unwrap_or(len) };
        let (hh, mm, ss, ff, more) = hh_mm_ss_ff(t, 0, tzpos)?;
        h = hh;
        mi = mm;
        sec = ss;
        us = ff;
        if tzpos >= len {
            if more {
                return None;
            }
        } else {
            let tzlen = len - tzpos;
            if tzlen != 6 && tzlen != 9 && tzlen != 16 {
                return None;
            }
            let sign = if t[tzpos] == b'-' { -1 } else { 1 };
            let (th, tm, ts, tus, more) = hh_mm_ss_ff(t, tzpos + 1, len)?;
            if more {
                return None;
            }
            let off = sign * (th * 3600 + tm * 60 + ts);
            let off_us = sign * tus;
            if (off * 1_000_000 + off_us).abs() >= 86_400_000_000 {
                return None;
            }
            tz = Some((off, off_us));
        }
    }
    if !(1..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || h > 23
        || mi > 59
        || sec > 59
    {
        return None;
    }
    match tz {
        Some((off, off_us)) => {
            let days = ymd_to_ord(year, month, day) - 719163;
            let total = (days * 86400 + h * 3600 + mi * 60 + sec) * 1_000_000 + us - (off * 1_000_000 + off_us);
            Some(total as f64 / 1e6)
        }
        None => {
            let secs = local_to_seconds(year, month, day, h, mi, sec)?;
            Some((secs - EPOCH_SECONDS) as f64 + us as f64 / 1e6)
        }
    }
}

/// A log's timestamp (`Z` for UTC too), None when it isn't one.
pub fn iso_time(v: &Value) -> Option<f64> {
    match v {
        Value::Str(s) => iso_time_str(s),
        _ => None,
    }
}

pub fn iso_time_str(s: &str) -> Option<f64> {
    iso_timestamp(&s.replace('Z', "+00:00"))
}

/// When a process started, from `ps -o lstart=` ("Mon Dec 14 09:30:00 2026", local time).
pub fn mktime_lstart(text: &str) -> Option<f64> {
    const DAYS: [&str; 7] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    let parts: Vec<&str> = split_ws(text).collect();
    if parts.len() != 5 || !DAYS.contains(&parts[0].to_ascii_lowercase().as_str()) {
        return None;
    }
    let month = MONTHS.iter().position(|m| *m == parts[1].to_ascii_lowercase())? as i64 + 1;
    let small = |s: &str, max: i64| -> Option<i64> {
        if s.is_empty() || s.len() > 2 || !s.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let v: i64 = s.parse().ok()?;
        if v > max { None } else { Some(v) }
    };
    let day = small(parts[2], 31).filter(|d| *d >= 1)?;
    let hms: Vec<&str> = parts[3].split(':').collect();
    if hms.len() != 3 {
        return None;
    }
    let (h, mi, s) = (small(hms[0], 23)?, small(hms[1], 59)?, small(hms[2], 61)?);
    if parts[4].len() != 4 || !parts[4].bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let year: i64 = parts[4].parse().ok()?;
    if year < 1 || day > days_in_month(year, month) {
        return None;
    }
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    tm.tm_year = (year - 1900) as i32;
    tm.tm_mon = (month - 1) as i32;
    tm.tm_mday = day as i32;
    tm.tm_hour = h as i32;
    tm.tm_min = mi as i32;
    tm.tm_sec = s as i32;
    tm.tm_isdst = -1;
    tm.tm_wday = -1;
    let t = unsafe { libc::mktime(&mut tm) };
    if t == -1 && tm.tm_wday == -1 {
        return None;
    }
    Some(t as f64)
}

/// An I/O error as "[Errno 61] Connection refused".
pub fn os_error(e: &std::io::Error) -> String {
    match e.raw_os_error() {
        Some(n) => {
            let msg = unsafe { std::ffi::CStr::from_ptr(libc::strerror(n)) }.to_string_lossy().into_owned();
            format!("[Errno {}] {}", n, msg)
        }
        None if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock => "timed out".into(),
        None => e.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whitespace_and_lines() {
        assert_eq!(join_ws("  a\t b\n\u{a0}c\u{1c} "), "a b c");
        assert_eq!(one_line("abcdef", 4), "abc…");
        assert_eq!(one_line("abc", 3), "abc");
        assert_eq!(take_chars("héllo", 2), "hé");
        assert_eq!(dashed("/Users/a b/.x"), "-Users-a-b--x");
    }

    #[test]
    fn numbers() {
        assert_eq!(fmt_g(100.5), "100.5");
        assert_eq!(fmt_g(1234567.0), "1.23457e+06");
        assert_eq!(fmt_g(0.00001), "1e-05");
        assert_eq!(fmt_g(123456.5), "123456");
        assert_eq!(fmt_g(3.0), "3");
        assert_eq!(fmt_1f(1765681230.25), "1765681230.2");
        assert_eq!(parse_int(" 1_000 "), Some(1000));
        assert_eq!(parse_int("+7"), Some(7));
        assert_eq!(parse_int("1__0"), None);
        assert_eq!(parse_int("abc"), None);
        assert_eq!(parse_int(""), None);
        assert_eq!(parse_float("8"), Some(8.0));
        assert_eq!(parse_float(" inf "), Some(f64::INFINITY));
        assert_eq!(parse_float("e5"), None);
    }

    #[test]
    fn iso_times() {
        assert_eq!(iso_time_str("2026-12-13T10:20:30.123Z"), Some(1797157230.123));
        assert_eq!(iso_time_str("2026-12-13T10:20:30Z"), Some(1797157230.0));
        assert_eq!(iso_time_str("2026-12-13T05:20:30-05:00"), Some(1797157230.0));
        assert_eq!(iso_time_str("2026-12-13T10:20:30.123456+00:00"), Some(1797157230.123456));
        // Only 3 or 6 fraction digits, and a separator needs a time after it.
        assert_eq!(iso_time_str("2026-12-13T10:20:30.1234Z"), None);
        assert_eq!(iso_time_str("2026-12-13T10:20:30.123456789Z"), None);
        assert_eq!(iso_time_str("2026-13-13T10:20:30Z"), None);
        assert_eq!(iso_time_str("2026-12-13T"), None);
        assert_eq!(iso_time_str("garbage"), None);
        assert_eq!(iso_time_str("2026-12-13T10:20Z"), Some(1797157200.0));
        assert!(iso_time_str("2026-12-13").is_some()); // naive: local midnight
    }
}
