// How a step reads: the driver's calls and the agents' own tools in a few words.
// The same as the backend's (backend/src/labels.rs: driver_label, step_item, driver_outcome, thought_title),
// so a task the app started reads the same as one started in a terminal.
import type { Item, StepStatus } from "./api";

/** The driver's tools as a person would say them. Never the text typed. */
export const VERBS: Record<string, string> = {
  click: "Click", double_click: "Double-click", right_click: "Right-click", move_cursor: "Move cursor",
  type_text: "Type", set_value: "Fill in", press_key: "Press", hotkey: "Press", scroll: "Scroll",
  drag: "Drag", invoke_menu: "Choose", launch_app: "Open", kill_app: "Quit",
  bring_to_front: "Bring to front", set_window_frame: "Resize window", get_window_state: "Look at window",
  get_desktop_state: "Look at desktop", list_windows: "List windows", list_apps: "List apps", zoom: "Zoom in",
  verify_state: "Check result", page: "Read page", run_steps: "Run steps", run_script: "Run script",
  start_session: "Start session", end_session: "End session", get_session: "Check session",
  get_browser_state: "Look at page", browser_prepare: "Prepare browser", browser_click: "Click in page",
  browser_type: "Type in page", browser_navigate: "Go to", browser_pointer: "Move pointer in page",
  clipboard_read: "Read clipboard", clipboard_write: "Copy", get_accessibility_tree: "Read UI tree",
  check_permissions: "Check permissions", get_guide: "Read guide", get_screen_size: "Read screen size",
  get_cursor_position: "Read cursor position", agent_display: "Agent display", health_report: "Health check",
};

/** The agents' own tools: the verb before what the call names (Bash says it in its description). */
const BUILTIN_VERBS: Record<string, string> = {
  Read: "Read", Edit: "Edit", MultiEdit: "Edit", Write: "Write", NotebookEdit: "Edit", Grep: "Search", Glob: "Find files",
  WebSearch: "Search the web", WebFetch: "Read web page", Agent: "Delegate", Task: "Delegate", Skill: "Use skill",
  TodoWrite: "Update todos", AskUserQuestion: "Ask the user", ToolSearch: "Find tools",
};

const ROLE_WORDS: Record<string, string> = {
  AXButton: "button", AXMenuItem: "menu item", AXMenuBarItem: "menu", AXTextField: "text field", AXTextArea: "text area",
  AXSearchField: "search field", AXCheckBox: "checkbox", AXRadioButton: "radio button", AXLink: "link", AXPopUpButton: "pop-up menu",
  AXComboBox: "combo box", AXTab: "tab", AXRow: "row", AXCell: "cell", AXImage: "image", AXStaticText: "text",
  AXSlider: "slider", AXWindow: "window", AXDisclosureTriangle: "disclosure triangle", AXMenuButton: "menu button",
};

const TYPING = new Set(["type_text", "set_value", "browser_type", "clipboard_write"]);
/** A driver tool's MCP name: ours (`deskmate`, `deskmate-driver` before 0.1.3), or cua-driver's as terminal sessions
 * may still call it (Codex writes `_` for `-`). */
const DRIVER_TOOL = /^mcp__(?:deskmate|(?:deskmate|cua)[-_]driver)__(.+)$/;
const TREE_ROW = /\[(\d+)\] (AX\w+)(?: "([^"\n]*)"| \(([^)\n]*)\))?/g;
const SNAPSHOT = /"snapshot_id"\s*:\s*"(s[0-9a-f]+)"/;
const STOPPED = /interrupted|doesn't want to proceed|was cancell?ed|turn was cancell?ed/i;

type Args = Record<string, unknown>;

export function oneLine(text: unknown, n = 140): string {
  const line = String(text ?? "").split(/\s+/).filter(Boolean).join(" ");
  return line.length <= n ? line : line.slice(0, n - 1) + "…";
}

/** A stretch of thinking in one line: its latest bold heading (Codex), else its first sentence. */
export function thoughtTitle(text: string): string {
  const heads = [...text.matchAll(/^\s*\*\*(.+?)\*\*\s*$/gm)];
  if (heads.length) return oneLine(heads[heads.length - 1][1]);
  const first = (text.split(/\n\s*\n/).find((p) => p.trim()) ?? "").split(/\s+/).filter(Boolean).join(" ");
  const sentence = /^(.+?[.!?。！？])(?=\s|$)/.exec(first) ?? /^(.+?[。！？])/.exec(first);
  return oneLine(sentence ? sentence[1] : first);
}

export function shortPath(path: string, home: string): string {
  let p = path;
  if (home && p.startsWith(home)) p = "~" + p.slice(home.length);
  const parts = p.split("/");
  return parts.length <= 3 || p.trim().includes(" ") ? p : "…/" + parts.slice(-2).join("/");
}

/** The element names in the window snapshots an agent read, for its later clicks by token. */
export class Names {
  private snaps = new Map<string, Map<number, [string, string]>>();

  learn(text: string) {
    let snap: string | null = null;
    let tree: string | null = null;
    try {
      const j = JSON.parse(text) as { snapshot_id?: unknown; tree_markdown?: unknown };
      if (j && typeof j === "object") {
        snap = typeof j.snapshot_id === "string" ? j.snapshot_id : null;
        tree = typeof j.tree_markdown === "string" ? j.tree_markdown : null;
      }
    } catch {
      const m = SNAPSHOT.exec(text ?? "");
      if (m) [snap, tree] = [m[1], text];
    }
    if (!snap || !tree) return;
    const rows = new Map<number, [string, string]>();
    for (const m of tree.matchAll(TREE_ROW)) rows.set(Number(m[1]), [m[2], m[3] || m[4] || ""]);
    this.snaps.set(snap, rows);
    while (this.snaps.size > 40) this.snaps.delete(this.snaps.keys().next().value as string);
  }

  of(token: unknown): string {
    const text = String(token);
    const cut = text.lastIndexOf(":");
    const idx = text.slice(cut + 1);
    const known = /^\d+$/.test(idx) ? this.snaps.get(text.slice(0, cut))?.get(Number(idx)) : undefined;
    const kind = known ? ROLE_WORDS[known[0]] ?? "" : "";
    if (known && known[1].trim()) return kind ? `${kind} “${oneLine(known[1], 40)}”` : `“${oneLine(known[1], 40)}”`;
    return kind || (/^\d+$/.test(idx) ? `item ${idx}` : "");
  }
}

/** "1 character", "5 characters". */
function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Whether a tool's name is a driver's (see DRIVER_TOOL). */
export const isDriverTool = (name: string) => DRIVER_TOOL.test(name ?? "");

/** A driver call in a few words: Click button “7”, Type 5 characters, Choose File › Save. */
export function driverLabel(tool: string, raw: unknown, names: Names): string {
  const args = (raw && typeof raw === "object" ? raw : {}) as Args;
  const verb = VERBS[tool] ?? tool ?? "";
  const target = args.element_token ? names.of(args.element_token) : "";
  if (TYPING.has(tool)) {
    const text = args.text ?? args.value;
    return verb + (typeof text === "string" ? ` ${count(text.length, "character")}` : "") + (target ? ` in ${target}` : "");
  }
  if (tool === "run_steps" && Array.isArray(args.steps)) {
    const parts = (args.steps as Args[]).filter((s) => s && typeof s === "object")
      .map((s) => driverLabel(String(s.tool), s.args, names));
    if (parts.length === 1) return parts[0];
    return `${parts.length} steps: ` + parts.slice(0, 3).join(", ") + (parts.length > 3 ? "…" : "");
  }
  if (target) return `${verb} ${target}`;
  if (Array.isArray(args.path)) return verb + " " + args.path.map(String).join(" › ");
  const keys = args.keys ?? args.key;
  if (keys) return verb + " " + (Array.isArray(keys) ? keys.map(String).join("+") : String(keys));
  for (const key of ["app", "name", "bundle_id", "url", "query", "direction", "action", "topic"]) {
    const v = args[key];
    if ((typeof v === "string" && v) || typeof v === "number") return verb + " " + oneLine(v, 60);
  }
  if (typeof args.x === "number" && typeof args.y === "number") return `${verb} (${args.x}, ${args.y})`;
  return verb;
}

/** A tool call as one row: the driver's in its words, the agent's own by what it names. */
export function stepItem(name: string, raw: unknown, time: number, names: Names, home: string): Item {
  const args = (raw && typeof raw === "object" ? raw : {}) as Args;
  const m = DRIVER_TOOL.exec(name ?? "");
  if (m) return { role: "tool", cua: true, name: m[1], what: driverLabel(m[1], args, names), time };
  const short = (name ?? "").split("__").pop() ?? "";
  // Claude Code loads MCP tools on demand: name the tools it loaded, as their own rows will.
  const select = short === "ToolSearch" && typeof args.query === "string" ? /^select:(.+)$/.exec(args.query) : null;
  if (select) {
    const tools = select[1].split(",").map((t) => t.trim().replace(/^mcp__[\w-]+__/, "")).filter(Boolean);
    return { role: "tool", cua: false, name: short, tip: args.query as string, what: `Load tools ${oneLine(tools.join(", "), 90)}`, time };
  }
  const key = ["description", "file_path", "path", "pattern", "query", "url", "prompt", "skill"]
    .find((k) => typeof args[k] === "string" && args[k]);
  let what = key ? oneLine(String(args[key]).split("\n")[0], 300) : "";
  let tip = what;
  if (key === "file_path" || key === "path") {
    tip = home && what.startsWith(home) ? "~" + what.slice(home.length) : what;
    what = shortPath(what, home);
  }
  const verb = BUILTIN_VERBS[short] ?? (short === "Bash" ? "" : short);
  return { role: "tool", cua: false, name: short, tip, what: `${verb} ${oneLine(what, 90)}`.trim() || short, time };
}

// `deskmate call <tool> '<json>'` as the driver skill's shell route writes it (`deskmate-driver call` and
// `cua-driver call` too, as earlier and terminal sessions may still write it).
const CLI_CALL = /(?:^|[\s;&|(`])(?:[\w./~-]*\/)?(?:deskmate|deskmate-driver|cua-driver)\s+call\b/g;
const CLI_VALUED = new Set(["--socket", "--screenshot-out-file"]);

/** The first driver call a shell command makes, and how many it makes: the step reads as that call. */
export function driverFromShell(command: string): { tool: string; args: unknown; calls: number } | null {
  if (!command.includes("deskmate") && !command.includes("cua-driver")) return null;
  const found = [...command.matchAll(CLI_CALL)];
  if (!found.length) return null;
  let rest = command.slice((found[0].index ?? 0) + found[0][0].length);
  const word = () => {
    rest = rest.replace(/^[ \t]+/, "");
    if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      const value = end < 0 ? rest.slice(1) : rest.slice(1, end);
      rest = end < 0 ? "" : rest.slice(end + 1);
      return { value, quoted: true };
    }
    if (rest.startsWith('"')) {
      let value = "";
      let i = 1;
      for (; i < rest.length && rest[i] !== '"'; i++) {
        if (rest[i] === "\\" && i + 1 < rest.length && '"\\$`'.includes(rest[i + 1])) i++;
        value += rest[i];
      }
      rest = rest.slice(i + 1);
      return { value, quoted: true };
    }
    const m = /^[^\s;&|)]*/.exec(rest);
    const value = m ? m[0] : "";
    rest = rest.slice(value.length);
    return { value, quoted: false };
  };
  let token = word();
  while (token.value.startsWith("--")) {
    if (CLI_VALUED.has(token.value)) word();
    token = word();
  }
  if (!/^[a-z_][a-z0-9_]*$/.test(token.value)) return null;
  const tool = token.value;
  const json = word();
  let args: unknown = {};
  if (json.value.trim().startsWith("{")) {
    try {
      args = JSON.parse(json.value);
    } catch {
      args = {};
    }
  }
  return { tool, args, calls: found.length };
}

/** How a driver call went, from its result: done once it confirmed the effect, unconfirmed when it
 * sent the input but couldn't see it work, noop when nothing seemed to happen. */
export function driverOutcome(texts: string[], isError: boolean): { status: StepStatus; detail: string } {
  const joined = texts.join("\n").trim();
  const first = oneLine(joined.split("\n")[0], 160);
  if (isError) return { status: STOPPED.test(joined) ? "stopped" : "failed", detail: first };
  for (const t of texts) {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(t) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!j || typeof j !== "object") continue;
    if (j.effect === "unverifiable") return { status: "unconfirmed", detail: oneLine(j.hint, 160) };
    if (j.effect === "suspected_noop") {
      const escalation = j.escalation as { reason?: unknown } | undefined;
      return { status: "noop", detail: oneLine(j.hint || escalation?.reason, 160) };
    }
    if (j.ok === false || j.error) return { status: "failed", detail: oneLine(j.error || first, 160) };
    return { status: "done", detail: "" };
  }
  if (/\bfailed\b|^error\b|\brefused\b/i.test(first)) return { status: "failed", detail: first };
  return { status: "done", detail: "" };
}

/** Whether a call that ended in error was cut short (the person stopped it) rather than failing. */
export const wasStopped = (text: string) => STOPPED.test(text);
