//! What a step, a thought and a user's message read as in the panel: the agent's tool calls in a
//! few words (never the text typed), how a driver call went, a thought's one-line title, the
//! element names learned from the window snapshots an agent read. The same rules as the app's
//! (src/labels.ts), with the regular expressions written out by hand.

use crate::json::{parse_str, text_of, Map, Value};
use crate::obj;
use crate::util::{char_len, count, first_line, fmt_g, find_ci, is_space, is_word, join_ws, one_line, one_line_v, split_ws, strip, take_chars};
use std::collections::HashMap;

/// The driver's tools as a person would say them.
pub fn verb(tool: &str) -> Option<&'static str> {
    Some(match tool {
        "click" => "Click",
        "double_click" => "Double-click",
        "right_click" => "Right-click",
        "move_cursor" => "Move cursor",
        "type_text" => "Type",
        "set_value" => "Fill in",
        "press_key" => "Press",
        "hotkey" => "Press",
        "scroll" => "Scroll",
        "drag" => "Drag",
        "invoke_menu" => "Choose",
        "launch_app" => "Open",
        "kill_app" => "Quit",
        "bring_to_front" => "Bring to front",
        "set_window_frame" => "Resize window",
        "get_window_state" => "Look at window",
        "get_desktop_state" => "Look at desktop",
        "list_windows" => "List windows",
        "list_apps" => "List apps",
        "zoom" => "Zoom in",
        "verify_state" => "Check result",
        "page" => "Read page",
        "run_steps" => "Run steps",
        "run_script" => "Run script",
        "start_session" => "Start session",
        "end_session" => "End session",
        "get_session" => "Check session",
        "get_browser_state" => "Look at page",
        "browser_prepare" => "Prepare browser",
        "browser_click" => "Click in page",
        "browser_type" => "Type in page",
        "browser_navigate" => "Go to",
        "browser_pointer" => "Move pointer in page",
        "clipboard_read" => "Read clipboard",
        "clipboard_write" => "Copy",
        "get_accessibility_tree" => "Read UI tree",
        "check_permissions" => "Check permissions",
        "get_guide" => "Read guide",
        "get_screen_size" => "Read screen size",
        "get_cursor_position" => "Read cursor position",
        "agent_display" => "Agent display",
        "health_report" => "Health check",
        _ => return None,
    })
}

/// Claude Code's own tools: the verb before what the call names (Bash says it in its description).
fn builtin_verb(tool: &str) -> Option<&'static str> {
    Some(match tool {
        "Read" => "Read",
        "Edit" | "MultiEdit" | "NotebookEdit" => "Edit",
        "Write" => "Write",
        "Grep" => "Search",
        "Glob" => "Find files",
        "WebSearch" => "Search the web",
        "WebFetch" => "Read web page",
        "Agent" | "Task" => "Delegate",
        "Skill" => "Use skill",
        "TodoWrite" => "Update todos",
        "AskUserQuestion" => "Ask the user",
        _ => return None,
    })
}

pub fn agy_verb(tool: &str) -> Option<&'static str> {
    Some(match tool {
        "read_file" | "view_file" => "Read",
        "write_file" => "Write",
        "edit_file" => "Edit",
        "list_dir" => "List folder",
        "search_web" => "Search the web",
        "read_url_content" => "Read web page",
        "grep_search" => "Search",
        "find_by_name" => "Find files",
        "update_steps" => "Update steps",
        "schedule" => "Schedule",
        "manage_task" => "Manage task",
        _ => return None,
    })
}

/// Codex's code mode: what its script calls, in words.
fn codex_tool(name: &str) -> Option<&'static str> {
    Some(match name {
        "exec_command" => "Run command",
        "write_stdin" => "Send input to command",
        "view_image" => "View image",
        "apply_patch" => "Edit files",
        "clock__curr_time" => "Check the time",
        _ => return None,
    })
}

fn role_word(role: &str) -> Option<&'static str> {
    Some(match role {
        "AXButton" => "button",
        "AXMenuItem" => "menu item",
        "AXMenuBarItem" => "menu",
        "AXTextField" => "text field",
        "AXTextArea" => "text area",
        "AXSearchField" => "search field",
        "AXCheckBox" => "checkbox",
        "AXRadioButton" => "radio button",
        "AXLink" => "link",
        "AXPopUpButton" => "pop-up menu",
        "AXComboBox" => "combo box",
        "AXTab" => "tab",
        "AXRow" => "row",
        "AXCell" => "cell",
        "AXImage" => "image",
        "AXStaticText" => "text",
        "AXSlider" => "slider",
        "AXWindow" => "window",
        "AXDisclosureTriangle" => "disclosure triangle",
        "AXMenuButton" => "menu button",
        _ => return None,
    })
}

/// Reads (and housekeeping) that aren't listed among an agent's actions.
const QUIET: [&str; 13] = [
    "get_", "list_", "check_", "describe", "health", "set_agent_cursor", "set_config", "start_session",
    "end_session", "verify_state", "zoom", "page", "parse_visual_regions",
];

pub fn quiet(tool: &str) -> bool {
    QUIET.iter().any(|p| tool.starts_with(p))
}

/// The MCP names of a driver's tools: ours (`deskmate`, `deskmate-driver` before 0.1.3), and
/// cua-driver's, which terminal sessions may still call (Codex writes `_` for `-`).
const DRIVER_PREFIXES: [&str; 5] =
    ["mcp__deskmate__", "mcp__deskmate-driver__", "mcp__deskmate_driver__", "mcp__cua-driver__", "mcp__cua_driver__"];

/// `^mcp__(deskmate|(deskmate|cua)[-_]driver)__(.+)$`: the driver tool a call names.
pub fn driver_tool(name: &str) -> Option<&str> {
    let rest = DRIVER_PREFIXES.iter().find_map(|p| name.strip_prefix(p))?;
    let rest = rest.strip_suffix('\n').unwrap_or(rest);
    if rest.is_empty() || rest.contains('\n') {
        None
    } else {
        Some(rest)
    }
}

fn empty_obj() -> Value {
    Value::Object(Map::new())
}

/// The part after the last `:`, or all of it when there is none.
fn after_last_colon(s: &str) -> &str {
    match s.rfind(':') {
        Some(i) => &s[i + 1..],
        None => s,
    }
}

/// The `text` argument when it is there (even as null), else `value`.
fn text_or_value(args: &Value) -> &Value {
    args.get_opt("text").unwrap_or_else(|| args.get("value"))
}

fn is_typing(tool: &str) -> bool {
    matches!(tool, "type_text" | "set_value" | "browser_type" | "clipboard_write")
}

/// A few words about an action, for a run whose conversation can't be read. Never the text being
/// typed.
pub fn describe(tool: &str, args: &Value) -> String {
    if is_typing(tool) {
        return match text_or_value(args) {
            Value::Str(s) => count(char_len(s), "character"),
            _ => String::new(),
        };
    }
    if tool == "run_steps" {
        if let Value::Array(steps) = args.get("steps") {
            let names: Vec<String> = steps.iter().filter(|s| s.is_object()).map(|s| text_of(s.get("tool"))).collect();
            let shown = names.iter().take(6).cloned().collect::<Vec<_>>().join(", ");
            return format!("{}: {}{}", count(names.len(), "step"), shown, if names.len() > 6 { "…" } else { "" });
        }
    }
    for key in ["keys", "key", "app", "bundle_id", "name", "menu_path", "direction", "url", "action"] {
        let v = args.get(key);
        let s = match v {
            Value::Array(items) => Some(items.iter().map(text_of).collect::<Vec<_>>().join(" ")),
            v if v.is_str_or_number() => Some(text_of(v)),
            _ => None,
        };
        if let Some(s) = s {
            if !s.is_empty() {
                return take_chars(&s, 60).to_string();
            }
        }
    }
    if args.get("element_token").truthy() {
        return format!("[{}]", after_last_colon(&text_of(args.get("element_token"))));
    }
    if let (Some(x), Some(y)) = (args.get("x").as_number(), args.get("y").as_number()) {
        return format!("({}, {})", fmt_g(x), fmt_g(y));
    }
    String::new()
}

/// The pid and window an action names; move_cursor and a few others nest them in `target`.
pub fn window_of(args: &Value) -> (Value, Value) {
    let target = args.get("target");
    let target = if target.is_object() { target } else { &crate::json::NULL };
    let pid = target.get_opt("pid").unwrap_or_else(|| args.get("pid"));
    let wid = target.get_opt("window_id").unwrap_or_else(|| args.get("window_id"));
    match pid.as_int() {
        Some(p) if p > 0 => (pid.clone(), if wid.as_int().is_some() { wid.clone() } else { Value::Null }),
        _ => (Value::Null, Value::Null),
    }
}

// ───────────────────────── element names ─────────────────────────

/// The element names in the window snapshots an agent read, for its later clicks by token.
#[derive(Default)]
pub struct Names {
    snaps: Vec<(Value, HashMap<i64, (String, String)>)>,
}

impl Names {
    pub fn learn(&mut self, text: &str) {
        let (snap, tree): (Value, Option<String>) = match parse_str(text) {
            Some(j) => match &j {
                Value::Object(_) => (j.get("snapshot_id").clone(), j.get("tree_markdown").as_str().map(String::from)),
                _ => return,
            },
            None => match snapshot_id(text) {
                Some(id) => (Value::Str(id.to_string()), Some(text.to_string())),
                None => return,
            },
        };
        let tree = match tree {
            Some(t) if snap.truthy() => t,
            _ => return,
        };
        let rows: HashMap<i64, (String, String)> =
            tree_rows(&tree).into_iter().map(|(i, role, q, d)| (i, (role, if q.is_empty() { d } else { q }))).collect();
        match self.snaps.iter_mut().find(|(k, _)| crate::json::same_value(k, &snap)) {
            Some(slot) => slot.1 = rows,
            None => self.snaps.push((snap, rows)),
        }
        while self.snaps.len() > 40 {
            self.snaps.remove(0);
        }
    }

    pub fn of(&self, token: &Value) -> String {
        let s = text_of(token);
        let (snap, idx) = match s.rfind(':') {
            Some(i) => (&s[..i], &s[i + 1..]),
            None => ("", &s[..]),
        };
        let digits = !idx.is_empty() && idx.bytes().all(|c| c.is_ascii_digit());
        let hit = if digits {
            let n: Option<i64> = idx.parse().ok();
            self.snaps
                .iter()
                .find(|(k, _)| k.as_str() == Some(snap))
                .and_then(|(_, rows)| n.and_then(|n| rows.get(&n)))
        } else {
            None
        };
        let kind = hit.and_then(|(role, _)| role_word(role)).unwrap_or("");
        if let Some((_, name)) = hit {
            if !strip(name).is_empty() {
                return if kind.is_empty() {
                    format!("“{}”", one_line(name, 40))
                } else {
                    format!("{} “{}”", kind, one_line(name, 40))
                };
            }
        }
        if !kind.is_empty() {
            kind.to_string()
        } else if digits {
            format!("item {}", idx)
        } else {
            String::new()
        }
    }
}

/// `"snapshot_id"\s*:\s*"(s[0-9a-f]+)"`, as agy shows a result as text.
fn snapshot_id(text: &str) -> Option<&str> {
    let key = "\"snapshot_id\"";
    let mut from = 0;
    while let Some(i) = text[from..].find(key) {
        let at = from + i;
        let rest = text[at + key.len()..].trim_start_matches(is_space);
        if let Some(rest) = rest.strip_prefix(':') {
            let rest = rest.trim_start_matches(is_space);
            if let Some(rest) = rest.strip_prefix("\"s") {
                let n = rest.bytes().take_while(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')).count();
                if n > 0 && rest.as_bytes().get(n) == Some(&b'"') {
                    let start = text.len() - rest.len() - 1;
                    return Some(&text[start..start + 1 + n]);
                }
            }
        }
        from = at + 1;
    }
    None
}

/// `TREE_ROW.findall(tree)`: `\[(\d+)\] (AX\w+)(?: "([^"\n]*)"| \(([^)\n]*)\))?`.
fn tree_rows(tree: &str) -> Vec<(i64, String, String, String)> {
    let mut out = Vec::new();
    let b = tree.as_bytes();
    let mut i = 0;
    while let Some(off) = memchr::memchr(b'[', &b[i..]) {
        let start = i + off;
        let mut p = start + 1;
        let digits = b[p..].iter().take_while(|c| c.is_ascii_digit()).count();
        let ok = digits > 0 && tree[p + digits..].starts_with("] AX");
        if !ok {
            i = start + 1;
            continue;
        }
        let n: i64 = tree[p..p + digits].parse().unwrap_or(i64::MAX);
        p += digits + 2; // "] "
        let role_len = 2 + tree[p + 2..].chars().take_while(|&c| is_word(c)).map(char::len_utf8).sum::<usize>();
        if role_len == 2 {
            i = start + 1;
            continue;
        }
        let role = tree[p..p + role_len].to_string();
        p += role_len;
        let (mut q, mut d) = (String::new(), String::new());
        let rest = &tree[p..];
        if let Some(r) = rest.strip_prefix(" \"") {
            if let Some(end) = r.find(|c| c == '"' || c == '\n') {
                if r.as_bytes()[end] == b'"' {
                    q = r[..end].to_string();
                    p += 2 + end + 1;
                }
            }
        } else if let Some(r) = rest.strip_prefix(" (") {
            if let Some(end) = r.find(|c| c == ')' || c == '\n') {
                if r.as_bytes()[end] == b')' {
                    d = r[..end].to_string();
                    p += 2 + end + 1;
                }
            }
        }
        out.push((n, role, q, d));
        i = p;
    }
    out
}

// ───────────────────────── steps ─────────────────────────

/// A driver call in a few words: Click button “7”, Type 5 characters, Choose File › Save.
pub fn driver_label(tool: &Value, args: &Value, names: &Names) -> String {
    let empty = empty_obj();
    let args = if args.is_object() { args } else { &empty };
    let tool_s = tool.as_str();
    let verb_s: String = match tool_s.and_then(verb) {
        Some(v) => v.to_string(),
        None if tool.truthy() => text_of(tool),
        None => String::new(),
    };
    let target = if args.get("element_token").truthy() { names.of(args.get("element_token")) } else { String::new() };
    if tool_s.map_or(false, is_typing) {
        let mut words = verb_s;
        if let Value::Str(s) = text_or_value(args) {
            words.push(' ');
            words.push_str(&count(char_len(s), "character"));
        }
        if !target.is_empty() {
            words.push_str(" in ");
            words.push_str(&target);
        }
        return words;
    }
    if tool_s == Some("run_steps") {
        if let Value::Array(steps) = args.get("steps") {
            let parts: Vec<String> =
                steps.iter().filter(|s| s.is_object()).map(|s| driver_label(s.get("tool"), s.get("args"), names)).collect();
            if parts.len() == 1 {
                return parts[0].clone();
            }
            return format!(
                "{} steps: {}{}",
                parts.len(),
                parts.iter().take(3).cloned().collect::<Vec<_>>().join(", "),
                if parts.len() > 3 { "…" } else { "" }
            );
        }
    }
    if !target.is_empty() {
        return format!("{} {}", verb_s, target);
    }
    if let Value::Array(path) = args.get("path") {
        return format!("{} {}", verb_s, path.iter().map(text_of).collect::<Vec<_>>().join(" › "));
    }
    let keys = args.get_opt("keys").unwrap_or_else(|| args.get("key"));
    if keys.truthy() {
        let k = match keys {
            Value::Array(ks) => ks.iter().map(text_of).collect::<Vec<_>>().join("+"),
            other => text_of(other),
        };
        return format!("{} {}", verb_s, k);
    }
    for key in ["app", "name", "bundle_id", "url", "query", "direction", "action", "topic"] {
        let v = args.get(key);
        if v.is_str_or_number() && !text_of(v).is_empty() {
            return format!("{} {}", verb_s, one_line_v(v, 60));
        }
    }
    if let (Some(x), Some(y)) = (args.get("x").as_number(), args.get("y").as_number()) {
        return format!("{} ({}, {})", verb_s, fmt_g(x), fmt_g(y));
    }
    verb_s
}

/// `interrupted|doesn't want to proceed|was cancell?ed|turn was cancell?ed`, any case.
pub fn stopped(text: &str) -> bool {
    ["interrupted", "doesn't want to proceed", "was canceled", "was cancelled"].iter().any(|n| find_ci(text, n).is_some())
}

/// `\b<word>\b`, any case.
fn has_word(text: &str, word: &str) -> bool {
    let mut from = 0;
    while let Some(i) = find_ci(&text[from..], word) {
        let at = from + i;
        let before = text[..at].chars().next_back().map_or(true, |c| !is_word(c));
        let after = text[at + word.len()..].chars().next().map_or(true, |c| !is_word(c));
        if before && after {
            return true;
        }
        from = at + text[at..].chars().next().map_or(1, char::len_utf8);
    }
    false
}

/// `\bfailed\b|^error\b|\brefused\b`, any case.
fn says_failed(first: &str) -> bool {
    let error_first = first.len() >= 5
        && first.as_bytes()[..5].eq_ignore_ascii_case(b"error")
        && first[5..].chars().next().map_or(true, |c| !is_word(c));
    error_first || has_word(first, "failed") || has_word(first, "refused")
}

/// How a driver call went, from its result: done once it confirmed the effect, unconfirmed when
/// it sent the input but couldn't see it work, noop when nothing seemed to happen.
pub fn driver_outcome(texts: &[String], is_error: bool) -> (&'static str, String) {
    let joined = texts.join("\n");
    let joined = strip(&joined);
    let first = one_line(first_line(joined), 160);
    if is_error {
        return (if stopped(joined) { "stopped" } else { "failed" }, first);
    }
    for t in texts {
        let j = match parse_str(t) {
            Some(j) => j,
            None => continue,
        };
        if j.is_object() {
            let effect = j.get("effect").as_str();
            if effect == Some("unverifiable") {
                return ("unconfirmed", one_line_v(j.get("hint"), 160));
            }
            if effect == Some("suspected_noop") {
                return ("noop", one_line_v(j.get("hint").or(j.get("escalation").get("reason")), 160));
            }
            if j.get("ok") == &Value::Bool(false) || j.get("error").truthy() {
                let e = j.get("error");
                return ("failed", if e.truthy() { one_line_v(e, 160) } else { one_line(&first, 160) });
            }
            return ("done", String::new());
        }
    }
    if says_failed(&first) {
        return ("failed", first);
    }
    ("done", String::new())
}

/// ~/a/b/c/d.md reads …/c/d.md.
pub fn short_path(p: &str, home: &str) -> String {
    let p = match p.strip_prefix(home) {
        Some(rest) => format!("~{}", rest),
        None => p.to_string(),
    };
    let parts: Vec<&str> = p.split('/').collect();
    if parts.len() <= 3 || strip(&p).contains(' ') {
        p
    } else {
        format!("…/{}", parts[parts.len() - 2..].join("/"))
    }
}

/// A tool call as one line of the steps' box.
pub fn step_item(name: &Value, args: &Value, t: Option<f64>, names: &Names, home: &str) -> Map {
    let empty = empty_obj();
    let args = if args.is_object() { args } else { &empty };
    let name_s = if name.truthy() { name.as_str().unwrap_or("") } else { "" };
    if let Some(tool) = driver_tool(name_s) {
        return obj! {
            "role" => "tool", "cua" => true, "name" => tool,
            "what" => driver_label(&Value::Str(tool.to_string()), args, names), "time" => t,
        };
    }
    let short = name_s.split("__").last().unwrap_or("");
    let key = ["description", "file_path", "path", "pattern", "query", "url", "prompt", "skill"]
        .into_iter()
        .find(|k| args.get(k).as_str().map_or(false, |s| !s.is_empty()));
    let mut what = key.map(|k| one_line(first_line(args.get(k).as_str().unwrap()), 300)).unwrap_or_default();
    let mut tip = what.clone();
    if matches!(key, Some("file_path") | Some("path")) {
        tip = match what.strip_prefix(home) {
            Some(rest) => format!("~{}", rest),
            None => what.clone(),
        };
        what = short_path(&what, home);
    }
    let verb_s = builtin_verb(short).unwrap_or(if short == "Bash" { "" } else { short });
    let words = format!("{} {}", verb_s, one_line(&what, 90));
    let words = strip(&words);
    obj! {
        "role" => "tool", "cua" => false, "name" => short, "tip" => tip,
        "what" => if words.is_empty() { short } else { words }, "time" => t,
    }
}

/// A result's texts: a string, or the text blocks of a list.
pub fn texts_of(content: &Value) -> Vec<String> {
    match content {
        Value::Str(s) => vec![s.clone()],
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b.is_object() && matches!(b.get("type").as_str(), Some("text") | Some("input_text")))
            .map(|b| b.get("text").as_str().unwrap_or("").to_string())
            .collect(),
        _ => Vec::new(),
    }
}

// ───────────────────────── thoughts and messages ─────────────────────────

/// `^\s*\*\*(.+?)\*\*\s*$` (multiline): a line that is a bold heading.
fn bold_heading(text: &str) -> Option<&str> {
    for line in text.split('\n') {
        let body = line.trim_start_matches(is_space);
        let inner = match body.strip_prefix("**") {
            Some(r) => r,
            None => continue,
        };
        let first = match inner.chars().next() {
            Some(c) => c.len_utf8(),
            None => continue,
        };
        let mut from = first;
        while let Some(i) = inner[from..].find("**") {
            let at = from + i;
            if inner[at + 2..].chars().all(is_space) {
                return Some(&inner[..at]);
            }
            from = at + inner[at..].chars().next().map_or(1, char::len_utf8);
        }
    }
    None
}

/// The paragraphs: the text split at each `\n\s*\n` (a blank line, whitespace allowed).
fn paragraphs(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut search = 0;
    while let Some(i) = text[search..].find('\n') {
        let nl = search + i;
        let after = &text[nl + 1..];
        let run = after.len() - after.trim_start_matches(is_space).len();
        match after[..run].rfind('\n') {
            Some(last) => {
                out.push(&text[start..nl]);
                start = nl + 1 + last + 1;
                search = start;
            }
            None => search = nl + 1,
        }
    }
    out.push(&text[start..]);
    out
}

/// A stretch of thinking in one line: Codex's first bold heading, else its first sentence.
pub fn thought_title(text: &str) -> String {
    if let Some(h) = bold_heading(text) {
        return one_line(h, 140);
    }
    let para = paragraphs(text).into_iter().find(|p| !strip(p).is_empty()).unwrap_or("");
    let first = join_ws(para);
    // (.+?[.!?。！？])(?=\s|$)
    let chars: Vec<(usize, char)> = first.char_indices().collect();
    for k in 1..chars.len() {
        let (at, c) = chars[k];
        if matches!(c, '.' | '!' | '?' | '。' | '！' | '？') {
            let next = chars.get(k + 1).map(|x| x.1);
            if next.map_or(true, is_space) {
                return one_line(&first[..at + c.len_utf8()], 140);
            }
        }
    }
    one_line(&first, 140)
}

/// The text between the first `open` and the `close` after it (`open(.*?)close`, DOTALL).
pub fn between<'a>(text: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let i = text.find(open)? + open.len();
    let j = text[i..].find(close)?;
    Some(&text[i..i + j])
}

/// What a person typed, without what Claude Code wraps around it.
pub fn clean_user(text: &str) -> Option<String> {
    let mut kept = String::with_capacity(text.len());
    let mut rest = text;
    // <system-reminder>.*?</system-reminder>, removed everywhere
    loop {
        match rest.find("<system-reminder>") {
            Some(i) => match rest[i + 17..].find("</system-reminder>") {
                Some(j) => {
                    kept.push_str(&rest[..i]);
                    rest = &rest[i + 17 + j + 18..];
                }
                None => {
                    kept.push_str(rest);
                    break;
                }
            },
            None => {
                kept.push_str(rest);
                break;
            }
        }
    }
    let text = strip(&kept);
    if text.is_empty() {
        return None;
    }
    if text.starts_with("<command-name>") {
        let name = between(text, "<command-name>", "</command-name>").map(strip).unwrap_or("");
        let args = between(text, "<command-args>", "</command-args>").map(strip).unwrap_or("");
        let both = format!("{} {}", name, args);
        let both = strip(&both);
        return if both.is_empty() { None } else { Some(both.to_string()) };
    }
    if ["<local-command-stdout>", "<local-command-caveat>", "<task-notification>", "Caveat:"].iter().any(|p| text.starts_with(p)) {
        return None;
    }
    // <pasted_content[^>]*>\s* becomes "[Pasted content]\n"; the closing tags go
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("<pasted_content") {
        let tail = &rest[i + 15..];
        match tail.find('>') {
            Some(j) => {
                out.push_str(&rest[..i]);
                out.push_str("[Pasted content]\n");
                rest = tail[j + 1..].trim_start_matches(is_space);
            }
            None => break,
        }
    }
    out.push_str(rest);
    Some(strip(&out.replace("</pasted_content>", "")).to_string())
}

/// `\b...`: is the character before byte `at` a non-word one (or the start)?
fn boundary_before(text: &str, at: usize) -> bool {
    text[..at].chars().next_back().map_or(true, |c| !is_word(c))
}

fn word_run(s: &str) -> usize {
    s.chars().take_while(|&c| is_word(c)).map(char::len_utf8).sum()
}

/// A Codex code-mode script by what it calls: Run 3 commands, Search the web “…”.
pub fn exec_label(body: &str) -> (String, bool) {
    // \btools\.(\w+)\s*\(
    let mut calls: Vec<&str> = Vec::new();
    let mut from = 0;
    while let Some(i) = body[from..].find("tools.") {
        let at = from + i;
        let mut next = at + 1;
        if boundary_before(body, at) {
            let name_at = at + 6;
            let n = word_run(&body[name_at..]);
            if n > 0 {
                let after = body[name_at + n..].trim_start_matches(is_space);
                if after.starts_with('(') {
                    calls.push(&body[name_at..name_at + n]);
                    next = body.len() - after.len() + 1;
                }
            }
        }
        from = next;
    }
    // mcp__(deskmate|cua)_driver__(\w+): the driver's tools, as a script calls them
    let mut driver_calls: Vec<&str> = Vec::new();
    let mut from = 0;
    while let Some((i, len)) = ["mcp__deskmate_driver__", "mcp__cua_driver__"]
        .iter()
        .filter_map(|p| body[from..].find(p).map(|i| (i, p.len())))
        .min()
    {
        let at = from + i + len;
        let n = word_run(&body[at..]);
        if n > 0 {
            if !driver_calls.contains(&&body[at..at + n]) {
                driver_calls.push(&body[at..at + n]);
            }
            from = at + n;
        } else {
            from = at;
        }
    }
    if !driver_calls.is_empty() {
        let mut words: Vec<String> = Vec::new();
        for x in driver_calls.iter().take(6) {
            let w = verb(x).map(String::from).unwrap_or_else(|| x.to_string());
            if !words.contains(&w) {
                words.push(w);
            }
        }
        return (format!("Run script: {}", words.join(", ")), true);
    }
    let mut parts: Vec<String> = Vec::new();
    let mut seen: Vec<&str> = Vec::new();
    for name in &calls {
        if seen.contains(name) {
            continue;
        }
        seen.push(name);
        let n = calls.iter().filter(|c| *c == name).count();
        if *name == "web__run" {
            parts.push(match web_query(body) {
                Some(q) => format!("Search the web “{}”", one_line(q, 40)),
                None => "Search the web".into(),
            });
        } else if *name == "exec_command" {
            parts.push(if n > 1 { format!("Run {} commands", n) } else { "Run command".into() });
        } else {
            parts.push(codex_tool(name).map(String::from).unwrap_or_else(|| name.to_string()));
        }
    }
    let label = parts.iter().take(4).cloned().collect::<Vec<_>>().join(", ");
    (if label.is_empty() { "Run script".into() } else { label }, false)
}

/// `\bq\s*:\s*['"]([^'"]+)`.
fn web_query(body: &str) -> Option<&str> {
    for (at, c) in body.char_indices() {
        if c != 'q' || !boundary_before(body, at) {
            continue;
        }
        let rest = body[at + 1..].trim_start_matches(is_space);
        let rest = match rest.strip_prefix(':') {
            Some(r) => r.trim_start_matches(is_space),
            None => continue,
        };
        let rest = match rest.strip_prefix(|c| c == '\'' || c == '"') {
            Some(r) => r,
            None => continue,
        };
        let n = rest.find(|c| c == '\'' || c == '"').unwrap_or(rest.len());
        if n > 0 {
            return Some(&rest[..n]);
        }
    }
    None
}

/// agy writes some tool-call arguments as JSON text: '"deskmate"' for deskmate.
pub fn unquote(v: &Value) -> Value {
    if let Value::Str(s) = v {
        if s.starts_with('"') {
            if let Some(j) = parse_str(s) {
                return j;
            }
        }
    }
    v.clone()
}

/// Words joined by single spaces, as the labels compare them.
pub fn same_label(a: &Value, b: &Value) -> bool {
    fn norm(v: &Value) -> String {
        let s = if v.truthy() { text_of(v) } else { String::new() };
        crate::util::casefold(&split_ws(&s).collect::<Vec<_>>().join(" "))
    }
    a.truthy() && norm(a) == norm(b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::parse_str as js;

    #[test]
    fn describes_actions() {
        assert_eq!(describe("type_text", &js(r#"{"text": "hello"}"#).unwrap()), "5 characters");
        assert_eq!(describe("type_text", &js(r#"{"text": null, "value": "x"}"#).unwrap()), "");
        assert_eq!(describe("hotkey", &js(r#"{"keys": ["cmd", "s"]}"#).unwrap()), "cmd s");
        assert_eq!(describe("click", &js(r#"{"element_token": "s01:7"}"#).unwrap()), "[7]");
        assert_eq!(describe("click", &js(r#"{"x": 10.5, "y": 2}"#).unwrap()), "(10.5, 2)");
        assert_eq!(describe("run_steps", &js(r#"{"steps": [{"tool": "click"}, {"tool": "type_text"}, 3]}"#).unwrap()), "2 steps: click, type_text");
        assert_eq!(describe("launch_app", &js(r#"{"app": true}"#).unwrap()), "True");
        assert_eq!(describe("scroll", &js(r#"{}"#).unwrap()), "");
    }

    #[test]
    fn labels_driver_calls_with_learned_names() {
        let mut names = Names::default();
        names.learn(r#"{"snapshot_id": "s0eb", "tree_markdown": "- [3] AXButton \"Delete\"\n- [4] AXTextField (Search)\n- [5] AXGroup"}"#);
        let label = |tool: &str, args: &str| driver_label(&Value::Str(tool.into()), &js(args).unwrap(), &names);
        assert_eq!(label("click", r#"{"element_token": "s0eb:3"}"#), "Click button “Delete”");
        assert_eq!(label("type_text", r#"{"element_token": "s0eb:4", "text": "abc"}"#), "Type 3 characters in text field “Search”");
        assert_eq!(label("click", r#"{"element_token": "s0eb:5"}"#), "Click item 5");
        assert_eq!(label("click", r#"{"element_token": "s0eb:9"}"#), "Click item 9");
        assert_eq!(label("invoke_menu", r#"{"path": ["File", "Save"]}"#), "Choose File › Save");
        assert_eq!(label("hotkey", r#"{"keys": ["cmd", "w"]}"#), "Press cmd+w");
        assert_eq!(label("launch_app", r#"{"app": "Notes"}"#), "Open Notes");
        assert_eq!(label("click", r#"{"x": 3, "y": 4.25}"#), "Click (3, 4.25)");
        assert_eq!(label("run_steps", r#"{"steps": [{"tool": "click", "args": {"x": 1, "y": 2}}, {"tool": "press_key", "args": {"key": "return"}}]}"#),
            "2 steps: Click (1, 2), Press return");
        assert_eq!(label("frobnicate", r#"{}"#), "frobnicate");
        // agy shows a snapshot as text
        let mut names = names;
        names.learn("\"snapshot_id\": \"s77\"\n[2] AXLink \"Home\"");
        assert_eq!(driver_label(&"click".into(), &js(r#"{"element_token": "s77:2"}"#).unwrap(), &names), "Click link “Home”");
    }

    #[test]
    fn outcomes() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(driver_outcome(&s(&[r#"{"ok": true}"#]), false), ("done", String::new()));
        assert_eq!(driver_outcome(&s(&[r#"{"effect": "unverifiable", "hint": "no change seen"}"#]), false), ("unconfirmed", "no change seen".into()));
        assert_eq!(driver_outcome(&s(&[r#"{"effect": "suspected_noop", "escalation": {"reason": "same frame"}}"#]), false), ("noop", "same frame".into()));
        assert_eq!(driver_outcome(&s(&[r#"{"ok": false, "error": "no such window"}"#]), false), ("failed", "no such window".into()));
        assert_eq!(driver_outcome(&s(&["Error: it broke\nmore"]), false), ("failed", "Error: it broke".into()));
        assert_eq!(driver_outcome(&s(&["the click failed."]), false), ("failed", "the click failed.".into()));
        assert_eq!(driver_outcome(&s(&["unfailed things"]), false), ("done", String::new()));
        assert_eq!(driver_outcome(&s(&["The user doesn't want to proceed"]), true).0, "stopped");
        assert_eq!(driver_outcome(&s(&["boom"]), true), ("failed", "boom".into()));
    }

    #[test]
    fn steps_of_other_tools() {
        let names = Names::default();
        let home = "/Users/me";
        let it = step_item(&"Read".into(), &js(r#"{"file_path": "/Users/me/a/b/c/d.md"}"#).unwrap(), Some(5.0), &names, home);
        assert_eq!(it.at("what").as_str(), Some("Read …/c/d.md"));
        assert_eq!(it.at("tip").as_str(), Some("~/a/b/c/d.md"));
        let it = step_item(&"Bash".into(), &js(r#"{"description": "List files\nmore", "command": "ls"}"#).unwrap(), None, &names, home);
        assert_eq!(it.at("what").as_str(), Some("List files"));
        let it = step_item(&"mcp__other__thing".into(), &js("{}").unwrap(), None, &names, home);
        assert_eq!(it.at("what").as_str(), Some("thing"));
        assert_eq!(it.at("name").as_str(), Some("thing"));
        let it = step_item(&"mcp__deskmate-driver__click".into(), &js(r#"{"x": 1, "y": 2}"#).unwrap(), None, &names, home);
        assert_eq!((it.at("cua"), it.at("what").as_str()), (&Value::Bool(true), Some("Click (1, 2)")));
        let it = step_item(&"mcp__cua-driver__click".into(), &js(r#"{"x": 1, "y": 2}"#).unwrap(), None, &names, home);
        assert_eq!((it.at("cua"), it.at("what").as_str()), (&Value::Bool(true), Some("Click (1, 2)")));
        assert_eq!(short_path("/Users/me/a b/c/d/e", home), "~/a b/c/d/e");
    }

    #[test]
    fn titles_and_messages() {
        assert_eq!(thought_title("**Planning the fix**\n\nThen more."), "Planning the fix");
        assert_eq!(thought_title("I will look. Then act."), "I will look.");
        assert_eq!(thought_title("\n  \nFirst para v1.2 here\n\nSecond."), "First para v1.2 here");
        assert_eq!(thought_title("好的。然后"), "好的。然后");
        assert_eq!(thought_title("Done!"), "Done!");
        assert_eq!(clean_user("<system-reminder>x</system-reminder>  hi "), Some("hi".into()));
        assert_eq!(clean_user("<command-name>/foo</command-name><command-args> a </command-args>"), Some("/foo a".into()));
        assert_eq!(clean_user("<local-command-stdout>x</local-command-stdout>"), None);
        assert_eq!(clean_user("see <pasted_content id=\"1\">\n  data</pasted_content> ok"), Some("see [Pasted content]\ndata ok".into()));
    }

    #[test]
    fn codex_scripts() {
        assert_eq!(exec_label("const a = await tools.exec_command({cmd: 'ls'}); await tools.exec_command({})"), ("Run 2 commands".into(), false));
        assert_eq!(exec_label("tools.web__run({q: 'rust json'})"), ("Search the web “rust json”".into(), false));
        assert_eq!(exec_label("mcp__deskmate_driver__click(); mcp__deskmate_driver__click(); mcp__deskmate_driver__type_text()"), ("Run script: Click, Type".into(), true));
        assert_eq!(exec_label("mcp__cua_driver__press_key(); mcp__deskmate_driver__click(); mcp__cua_driver__type_text()"), ("Run script: Press, Click, Type".into(), true));
        assert_eq!(exec_label("print(1)"), ("Run script".into(), false));
        assert_eq!(exec_label("mytools.view_image ( x )"), ("Run script".into(), false));
    }

    #[test]
    fn labels_compare_loosely() {
        assert!(same_label(&"Claude  Code-3".into(), &"claude code-3".into()));
        assert!(!same_label(&Value::Null, &Value::Null));
        assert_eq!(driver_tool("mcp__deskmate__click"), Some("click"));
        assert_eq!(driver_tool("mcp__deskmate-driver__click"), Some("click"));
        assert_eq!(driver_tool("mcp__deskmate-backend__click"), None);
        assert_eq!(driver_tool("mcp__deskmate_driver__get_window_state"), Some("get_window_state"));
        assert_eq!(driver_tool("mcp__cua_driver__click\n"), Some("click"));
        assert_eq!(driver_tool("mcp__cua-driver__"), None);
        assert_eq!(driver_tool("mcp__other__click"), None);
    }
}
