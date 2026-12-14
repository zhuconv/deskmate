//! JSON as this service reads and writes it: objects keep their keys in order (a repeated key keeps
//! its first place and its last value), integers and floats stay apart, NaN and Infinity are
//! accepted, and strings reject raw control characters. Output puts ", " between items and ": "
//! after keys, and writes each float in the shortest digits that read back the same. A lone UTF-16
//! surrogate escape reads as U+FFFD.

use std::collections::HashMap;
use std::fmt::Write as _;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Array(Vec<Value>),
    Object(Map),
}

/// An object: its keys in insertion order.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Map(Vec<(String, Value)>);

pub static NULL: Value = Value::Null;

impl Map {
    pub fn new() -> Self {
        Map(Vec::new())
    }
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    pub fn get_mut(&mut self, key: &str) -> Option<&mut Value> {
        self.0.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    /// Sets `key`; an existing key keeps its place.
    pub fn insert(&mut self, key: impl Into<String>, value: impl Into<Value>) {
        let key = key.into();
        let value = value.into();
        match self.get_mut(&key) {
            Some(slot) => *slot = value,
            None => self.0.push((key, value)),
        }
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &Value)> {
        self.0.iter().map(|(k, v)| (k, v))
    }
    /// The value at `key`; null when missing.
    pub fn at(&self, key: &str) -> &Value {
        self.get(key).unwrap_or(&NULL)
    }
}

impl Value {
    /// The value at `key` of an object; null when missing or when this isn't an object.
    pub fn get(&self, key: &str) -> &Value {
        match self {
            Value::Object(m) => m.at(key),
            _ => &NULL,
        }
    }
    /// The value at `key` when the key is there (even as null).
    pub fn get_opt(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Object(m) => m.get(key),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::Str(s) => Some(s),
            _ => None,
        }
    }
    pub fn as_object(&self) -> Option<&Map> {
        match self {
            Value::Object(m) => Some(m),
            _ => None,
        }
    }
    #[cfg(test)]
    pub fn as_array(&self) -> Option<&Vec<Value>> {
        match self {
            Value::Array(a) => Some(a),
            _ => None,
        }
    }
    pub fn is_null(&self) -> bool {
        matches!(self, Value::Null)
    }
    pub fn is_object(&self) -> bool {
        matches!(self, Value::Object(_))
    }
    /// Whether the value counts as given: not null, false, 0, an empty text, list or object.
    pub fn truthy(&self) -> bool {
        match self {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::Int(i) => *i != 0,
            Value::Float(f) => *f != 0.0,
            Value::Str(s) => !s.is_empty(),
            Value::Array(a) => !a.is_empty(),
            Value::Object(m) => !m.is_empty(),
        }
    }
    /// This value when it counts as given (see truthy), else `other`.
    pub fn or<'a>(&'a self, other: &'a Value) -> &'a Value {
        if self.truthy() {
            self
        } else {
            other
        }
    }
    /// An integer; a bool counts as 0 or 1.
    pub fn as_int(&self) -> Option<i64> {
        match self {
            Value::Int(i) => Some(*i),
            Value::Bool(b) => Some(*b as i64),
            _ => None,
        }
    }
    /// A number; a bool counts as 0 or 1.
    pub fn as_number(&self) -> Option<f64> {
        match self {
            Value::Int(i) => Some(*i as f64),
            Value::Float(f) => Some(*f),
            Value::Bool(b) => Some(*b as i64 as f64),
            _ => None,
        }
    }
    /// A text or a number (a bool counts as one).
    pub fn is_str_or_number(&self) -> bool {
        matches!(self, Value::Str(_) | Value::Int(_) | Value::Float(_) | Value::Bool(_))
    }
}

impl From<&str> for Value {
    fn from(s: &str) -> Value {
        Value::Str(s.to_string())
    }
}
impl From<String> for Value {
    fn from(s: String) -> Value {
        Value::Str(s)
    }
}
impl From<&String> for Value {
    fn from(s: &String) -> Value {
        Value::Str(s.clone())
    }
}
impl From<bool> for Value {
    fn from(b: bool) -> Value {
        Value::Bool(b)
    }
}
impl From<i64> for Value {
    fn from(i: i64) -> Value {
        Value::Int(i)
    }
}
impl From<usize> for Value {
    fn from(i: usize) -> Value {
        Value::Int(i as i64)
    }
}
impl From<f64> for Value {
    fn from(f: f64) -> Value {
        Value::Float(f)
    }
}
impl From<Map> for Value {
    fn from(m: Map) -> Value {
        Value::Object(m)
    }
}
impl From<Vec<Value>> for Value {
    fn from(a: Vec<Value>) -> Value {
        Value::Array(a)
    }
}
impl From<&Value> for Value {
    fn from(v: &Value) -> Value {
        v.clone()
    }
}
impl<T: Into<Value>> From<Option<T>> for Value {
    fn from(o: Option<T>) -> Value {
        match o {
            Some(v) => v.into(),
            None => Value::Null,
        }
    }
}

/// An object literal: `obj! { "a" => 1i64, "b" => "x" }`.
#[macro_export]
macro_rules! obj {
    ($($k:expr => $v:expr),* $(,)?) => {{
        #[allow(unused_mut)]
        let mut m = $crate::json::Map::new();
        $( m.insert($k, $v); )*
        m
    }};
}

// ───────────────────────── reading ─────────────────────────

/// JSON from bytes: a UTF-8 BOM is dropped, invalid UTF-8 anywhere fails.
pub fn parse_bytes(b: &[u8]) -> Option<Value> {
    let b = b.strip_prefix(b"\xef\xbb\xbf").unwrap_or(b);
    let s = std::str::from_utf8(b).ok()?;
    parse_text(s)
}

/// JSON from text: a leading BOM fails.
pub fn parse_str(s: &str) -> Option<Value> {
    if s.starts_with('\u{feff}') {
        return None;
    }
    parse_text(s)
}

fn parse_text(s: &str) -> Option<Value> {
    let mut p = Parser { b: s.as_bytes(), i: 0, depth: 0 };
    p.ws();
    let v = p.value()?;
    p.ws();
    if p.i != p.b.len() {
        return None;
    }
    Some(v)
}

struct Parser<'a> {
    b: &'a [u8],
    i: usize,
    depth: usize,
}

const MAX_DEPTH: usize = 1000; // deeper nesting doesn't parse

impl<'a> Parser<'a> {
    fn ws(&mut self) {
        while let Some(&c) = self.b.get(self.i) {
            if c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' {
                self.i += 1;
            } else {
                break;
            }
        }
    }

    fn lit(&mut self, word: &[u8], v: Value) -> Option<Value> {
        if self.b[self.i..].starts_with(word) {
            self.i += word.len();
            Some(v)
        } else {
            None
        }
    }

    fn value(&mut self) -> Option<Value> {
        let c = *self.b.get(self.i)?;
        match c {
            b'"' => {
                self.i += 1;
                Some(Value::Str(self.string()?))
            }
            b'{' => self.object(),
            b'[' => self.array(),
            b'n' => self.lit(b"null", Value::Null),
            b't' => self.lit(b"true", Value::Bool(true)),
            b'f' => self.lit(b"false", Value::Bool(false)),
            b'N' => self.lit(b"NaN", Value::Float(f64::NAN)),
            b'I' => self.lit(b"Infinity", Value::Float(f64::INFINITY)),
            b'-' if self.b[self.i..].starts_with(b"-Infinity") => {
                self.i += 9;
                Some(Value::Float(f64::NEG_INFINITY))
            }
            b'-' | b'0'..=b'9' => self.number(),
            _ => None,
        }
    }

    fn number(&mut self) -> Option<Value> {
        let b = self.b;
        let start = self.i;
        let mut i = self.i;
        let digit = |i: usize| b.get(i).map_or(false, |c| c.is_ascii_digit());
        if b[i] == b'-' {
            i += 1;
        }
        match b.get(i) {
            Some(b'0') => i += 1,
            Some(b'1'..=b'9') => {
                while digit(i) {
                    i += 1;
                }
            }
            _ => return None,
        }
        let mut float = false;
        if b.get(i) == Some(&b'.') && digit(i + 1) {
            float = true;
            i += 1;
            while digit(i) {
                i += 1;
            }
        }
        if matches!(b.get(i), Some(b'e') | Some(b'E')) {
            let e = i;
            i += 1;
            if matches!(b.get(i), Some(b'+') | Some(b'-')) {
                i += 1;
            }
            let digits = i;
            while digit(i) {
                i += 1;
            }
            if i > digits {
                float = true;
            } else {
                i = e; // not an exponent after all
            }
        }
        self.i = i;
        let text = std::str::from_utf8(&b[start..i]).ok()?;
        if float {
            text.parse::<f64>().ok().map(Value::Float)
        } else {
            match text.parse::<i64>() {
                Ok(n) => Some(Value::Int(n)),
                Err(_) => text.parse::<f64>().ok().map(Value::Float), // beyond i64: a float
            }
        }
    }

    /// After the opening quote.
    fn string(&mut self) -> Option<String> {
        let b = self.b;
        let mut out = String::new();
        loop {
            let rel = memchr::memchr2(b'"', b'\\', &b[self.i..])?;
            let chunk = &b[self.i..self.i + rel];
            if chunk.iter().any(|&c| c < 0x20) {
                return None; // a raw control character (strict mode)
            }
            // The input is valid UTF-8 and the chunk ends before an ASCII quote or backslash.
            out.push_str(unsafe { std::str::from_utf8_unchecked(chunk) });
            self.i += rel;
            if b[self.i] == b'"' {
                self.i += 1;
                return Some(out);
            }
            self.i += 1; // the backslash
            let e = *b.get(self.i)?;
            self.i += 1;
            match e {
                b'"' => out.push('"'),
                b'\\' => out.push('\\'),
                b'/' => out.push('/'),
                b'b' => out.push('\u{8}'),
                b'f' => out.push('\u{c}'),
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                b'u' => {
                    let mut c = self.hex4()?;
                    if (0xd800..0xdc00).contains(&c) && b[self.i..].starts_with(b"\\u") {
                        let save = self.i;
                        self.i += 2;
                        let c2 = self.hex4()?;
                        if (0xdc00..0xe000).contains(&c2) {
                            c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
                        } else {
                            self.i = save;
                        }
                    }
                    out.push(char::from_u32(c).unwrap_or('\u{fffd}'));
                }
                _ => return None,
            }
        }
    }

    fn hex4(&mut self) -> Option<u32> {
        let h = self.b.get(self.i..self.i + 4)?;
        let mut v = 0u32;
        for &c in h {
            v = v * 16 + (c as char).to_digit(16)?;
        }
        self.i += 4;
        Some(v)
    }

    fn array(&mut self) -> Option<Value> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return None;
        }
        self.i += 1;
        let mut items = Vec::new();
        self.ws();
        if self.b.get(self.i) == Some(&b']') {
            self.i += 1;
            self.depth -= 1;
            return Some(Value::Array(items));
        }
        loop {
            items.push(self.value()?);
            self.ws();
            match self.b.get(self.i)? {
                b',' => {
                    self.i += 1;
                    self.ws();
                }
                b']' => {
                    self.i += 1;
                    self.depth -= 1;
                    return Some(Value::Array(items));
                }
                _ => return None,
            }
        }
    }

    fn object(&mut self) -> Option<Value> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return None;
        }
        self.i += 1;
        let mut entries: Vec<(String, Value)> = Vec::new();
        let mut index: Option<HashMap<String, usize>> = None;
        self.ws();
        if self.b.get(self.i) == Some(&b'}') {
            self.i += 1;
            self.depth -= 1;
            return Some(Value::Object(Map(entries)));
        }
        loop {
            if self.b.get(self.i) != Some(&b'"') {
                return None;
            }
            self.i += 1;
            let key = self.string()?;
            self.ws();
            if self.b.get(self.i) != Some(&b':') {
                return None;
            }
            self.i += 1;
            self.ws();
            let v = self.value()?;
            // A repeated key keeps its first place, with the last value.
            let at = match &index {
                Some(ix) => ix.get(&key).copied(),
                None => entries.iter().position(|(k, _)| *k == key),
            };
            match at {
                Some(j) => entries[j].1 = v,
                None => {
                    if let Some(ix) = &mut index {
                        ix.insert(key.clone(), entries.len());
                    }
                    entries.push((key, v));
                    if index.is_none() && entries.len() > 32 {
                        index = Some(entries.iter().enumerate().map(|(j, (k, _))| (k.clone(), j)).collect());
                    }
                }
            }
            self.ws();
            match self.b.get(self.i)? {
                b',' => {
                    self.i += 1;
                    self.ws();
                }
                b'}' => {
                    self.i += 1;
                    self.depth -= 1;
                    return Some(Value::Object(Map(entries)));
                }
                _ => return None,
            }
        }
    }
}

// ───────────────────────── writing ─────────────────────────

/// The value as JSON text, characters beyond ASCII as they are.
pub fn dumps(v: &Value) -> String {
    let mut out = String::new();
    write(&mut out, v, false);
    out
}

/// The value as JSON text, characters beyond ASCII escaped (`\u00e9`).
pub fn dumps_ascii(v: &Value) -> String {
    let mut out = String::new();
    write(&mut out, v, true);
    out
}

pub fn write(out: &mut String, v: &Value, ascii: bool) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Int(i) => {
            let _ = write!(out, "{}", i);
        }
        Value::Float(f) => {
            if f.is_nan() {
                out.push_str("NaN");
            } else if f.is_infinite() {
                out.push_str(if *f > 0.0 { "Infinity" } else { "-Infinity" });
            } else {
                out.push_str(&float_digits(*f));
            }
        }
        Value::Str(s) => write_str(out, s, ascii),
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                write(out, x, ascii);
            }
            out.push(']');
        }
        Value::Object(m) => {
            out.push('{');
            for (i, (k, x)) in m.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                write_str(out, k, ascii);
                out.push_str(": ");
                write(out, x, ascii);
            }
            out.push('}');
        }
    }
}

fn write_str(out: &mut String, s: &str, ascii: bool) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c if ascii && (c as u32) > 0x7e => {
                let mut units = [0u16; 2];
                for u in c.encode_utf16(&mut units) {
                    let _ = write!(out, "\\u{:04x}", u);
                }
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// A finite float in the shortest digits that read back the same: fixed notation from 1e-4 up to
/// 1e16 (a whole number as `1.0`), and `1e+16` / `1e-05` beyond.
pub fn float_digits(f: f64) -> String {
    let s = format!("{:?}", f);
    match s.find('e') {
        None => s,
        Some(i) => {
            let (mant, exp) = (&s[..i], &s[i + 1..]);
            let (sign, digits) = match exp.strip_prefix('-') {
                Some(d) => ('-', d),
                None => ('+', exp),
            };
            format!("{}e{}{:0>2}", mant, sign, digits)
        }
    }
}

// ───────────────────────── values compared, and as text ─────────────────────────

/// Whether two values are the same: numbers by value across ints, floats and bools (1, 1.0 and
/// true are), texts exactly, lists and objects item by item.
pub fn same_value(a: &Value, b: &Value) -> bool {
    use Value::*;
    match (a, b) {
        (Null, Null) => true,
        (Str(x), Str(y)) => x == y,
        (Array(x), Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same_value(p, q)),
        (Object(x), Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).map_or(false, |w| same_value(v, w)))
        }
        (Int(_) | Bool(_), Int(_) | Bool(_)) => a.as_int() == b.as_int(),
        (Int(_) | Bool(_) | Float(_), Int(_) | Bool(_) | Float(_)) => {
            let (x, y) = (a.as_number().unwrap(), b.as_number().unwrap());
            match (a, b) {
                (Float(_), Float(_)) => x == y,
                // int vs float: equal only when the float is that integer exactly
                (Float(f), other) | (other, Float(f)) => {
                    f.fract() == 0.0 && f.abs() < 9.2e18 && other.as_int() == Some(*f as i64)
                }
                _ => x == y,
            }
        }
        _ => false,
    }
}

/// A value as text: a text as it is; null, true and false as None, True and False; an integer in
/// digits, a float in its shortest digits with its point (2.0, nan, inf); a list or object as
/// `quoted` writes it.
pub fn text_of(v: &Value) -> String {
    match v {
        Value::Str(s) => s.clone(),
        Value::Null => "None".into(),
        Value::Bool(true) => "True".into(),
        Value::Bool(false) => "False".into(),
        Value::Int(i) => i.to_string(),
        Value::Float(f) => float_text(*f),
        _ => quoted(v),
    }
}

fn float_text(f: f64) -> String {
    if f.is_nan() {
        "nan".into()
    } else if f.is_infinite() {
        if f > 0.0 { "inf".into() } else { "-inf".into() }
    } else {
        float_digits(f)
    }
}

/// A value written out with its texts in quotes (see quote): ['a', 1.5, None], {'on': True}.
pub fn quoted(v: &Value) -> String {
    match v {
        Value::Str(s) => quote(s),
        Value::Array(a) => format!("[{}]", a.iter().map(quoted).collect::<Vec<_>>().join(", ")),
        Value::Object(m) => format!(
            "{{{}}}",
            m.iter().map(|(k, x)| format!("{}: {}", quote(k), quoted(x))).collect::<Vec<_>>().join(", ")
        ),
        other => text_of(other),
    }
}

/// A text in single quotes (double ones when it holds a single quote but no double), with its
/// backslashes, tabs, newlines, returns, its own quote and characters that don't print escaped.
pub fn quote(s: &str) -> String {
    let quote = if s.contains('\'') && !s.contains('"') { '"' } else { '\'' };
    let mut out = String::with_capacity(s.len() + 2);
    out.push(quote);
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c if c == quote => {
                out.push('\\');
                out.push(c);
            }
            c if !printable(c) => {
                let n = c as u32;
                let _ = if n < 0x100 {
                    write!(out, "\\x{:02x}", n)
                } else if n < 0x10000 {
                    write!(out, "\\u{:04x}", n)
                } else {
                    write!(out, "\\U{:08x}", n)
                };
            }
            c => out.push(c),
        }
    }
    out.push(quote);
    out
}

/// Whether a character prints as itself, without Unicode's tables: controls, separators and the
/// common format characters don't.
fn printable(c: char) -> bool {
    let n = c as u32;
    !(n < 0x20
        || (0x7f..=0xa0).contains(&n)
        || n == 0xad
        || n == 0x1680
        || (0x2000..=0x200f).contains(&n)
        || (0x2028..=0x202f).contains(&n)
        || (0x205f..=0x206f).contains(&n)
        || n == 0x3000
        || n == 0xfeff
        || (0xe000..=0xf8ff).contains(&n))
}

/// A value's type as the error texts name it.
pub fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "NoneType",
        Value::Bool(_) => "bool",
        Value::Int(_) => "int",
        Value::Float(_) => "float",
        Value::Str(_) => "str",
        Value::Array(_) => "list",
        Value::Object(_) => "dict",
    }
}

/// A value as a map key: 1, 1.0 and true are the same key, as they are the same value.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub enum Key {
    None,
    Int(i64),
    Float(u64),
    Str(String),
    Other(String),
}

impl Key {
    pub fn of(v: &Value) -> Key {
        match v {
            Value::Null => Key::None,
            Value::Bool(b) => Key::Int(*b as i64),
            Value::Int(i) => Key::Int(*i),
            Value::Float(f) if f.fract() == 0.0 && f.abs() < 9.2e18 => Key::Int(*f as i64),
            Value::Float(f) => Key::Float(f.to_bits()),
            Value::Str(s) => Key::Str(s.clone()),
            other => Key::Other(quoted(other)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads() {
        let v = parse_bytes(br#"{"b": 1, "a": 2.0, "b": 3, "s": "x\u00e9\ud83d\ude00", "n": null, "t": [true, false, NaN, -Infinity, 1e2, -0]}"#).unwrap();
        let m = v.as_object().unwrap();
        assert_eq!(m.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), ["b", "a", "s", "n", "t"]);
        assert_eq!(v.get("b"), &Value::Int(3));
        assert_eq!(v.get("a"), &Value::Float(2.0));
        assert_eq!(v.get("s").as_str(), Some("xé😀"));
        assert_eq!(v.get("t").as_array().unwrap()[4], Value::Float(100.0));
        assert_eq!(v.get("t").as_array().unwrap()[5], Value::Int(0));
        // A lone surrogate becomes U+FFFD; anything else malformed doesn't parse.
        assert_eq!(parse_bytes(br#""a\ud83dz""#), Some(Value::Str("a\u{fffd}z".into())));
        for bad in [&b"{\"a\":1,}"[..], b"[1,]", b"01", b"1.", b"\"a\tb\"", b"{'a':1}", b"[1] x", b"\"\xff\"", b""] {
            assert_eq!(parse_bytes(bad), None, "{:?}", String::from_utf8_lossy(bad));
        }
        assert_eq!(parse_bytes(b"\xef\xbb\xbf{}\r\n"), Some(Value::Object(Map::new())));
        assert_eq!(parse_str("\u{feff}{}"), None);
    }

    #[test]
    fn writes() {
        let m = obj! { "a" => 1i64, "b" => 1765681234.5, "c" => "é\n\u{1}\"", "d" => Value::Null, "e" => vec![Value::Float(1e16), Value::Float(1e-5), Value::Float(0.1)] };
        assert_eq!(dumps(&Value::Object(m.clone())),
            r#"{"a": 1, "b": 1765681234.5, "c": "é\n\u0001\"", "d": null, "e": [1e+16, 1e-05, 0.1]}"#);
        assert_eq!(dumps_ascii(&Value::Str("\u{e9}\u{1f600}".into())), r#""\u00e9\ud83d\ude00""#);
        assert_eq!(float_digits(1.0), "1.0");
        assert_eq!(float_digits(-0.0), "-0.0");
        assert_eq!(float_digits(1.5e300), "1.5e+300");
    }

    #[test]
    fn compares_and_writes_out_values() {
        assert!(same_value(&Value::Int(1), &Value::Float(1.0)));
        assert!(same_value(&Value::Bool(true), &Value::Int(1)));
        assert!(!same_value(&Value::Str("1".into()), &Value::Int(1)));
        assert_eq!(text_of(&Value::Float(2.0)), "2.0");
        assert_eq!(quoted(&parse_str(r#"{"a": [1, "it's", null, true]}"#).unwrap()), r#"{'a': [1, "it's", None, True]}"#);
        assert_eq!(Key::of(&Value::Float(5.0)), Key::of(&Value::Int(5)));
    }
}
