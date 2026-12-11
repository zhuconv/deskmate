// What an agent's ACP session/update notifications make of a conversation: the rows the transcript shows.
// Pure: the task feeds it updates and reads `items` back.
import type { Item, Live, StepStatus } from "../api";
import { cuaFromShell, cuaOutcome, thoughtTitle, Names, oneLine, stepItem, wasStopped } from "../labels";

export interface Conversation {
  items: Item[];
  /** The answer being written while it is the last row, and the agent's id for its message. */
  reply: number | null;
  replyId: string | null;
  /** The thought being written, and when its first words came (ms). */
  thought: number | null;
  thoughtStart: number;
  /** Tool calls by their ACP id. */
  calls: Map<string, number>;
  names: Names;
  /** Since when (s) the agent has shown nothing new: the turn began, or a step ended. */
  quietSince: number;
  /** The window its latest cua-driver call acted on. */
  window: AgentWindow | null;
  /** Every window its cua-driver calls named since they were last given back: the driver may have enlarged them. */
  borrowed: AgentWindow[];
  /** The cua-driver session labels its agent named in its calls: the driver lists those sessions too. */
  driverSessions: string[];
  home: string;
}

/** A window an agent works in, as cua-driver names it. */
export interface AgentWindow {
  pid: number;
  windowId: number;
}

export function newConversation(home: string): Conversation {
  return { items: [], reply: null, replyId: null, thought: null, thoughtStart: 0, calls: new Map(), names: new Names(), quietSince: 0, window: null, borrowed: [], driverSessions: [], home };
}

type Json = Record<string, unknown>;
const asObject = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

function textOf(content: unknown): string {
  const c = asObject(content);
  return c.type === "text" && typeof c.text === "string" ? c.text : "";
}

/** The window a cua-driver call acts on: its own `pid` and `window_id`, else the last step of a batch that names
 * both, else a script's `pid = …, window_id = …`. Calls that name no window (listing apps, a display) say null. */
export function windowOf(name: string, args: unknown): AgentWindow | null {
  if (!name.includes("cua-driver")) return null;
  const pick = (o: Json): AgentWindow | null =>
    Number.isInteger(o.pid) && Number.isInteger(o.window_id) ? { pid: o.pid as number, windowId: o.window_id as number } : null;
  const a = asObject(args);
  const own = pick(a);
  if (own) return own;
  const steps = Array.isArray(a.steps) ? a.steps : [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = asObject(steps[i]);
    const found = pick(asObject(step.args)) ?? pick(step);
    if (found) return found;
  }
  if (typeof a.script === "string") {
    const pid = /\bpid\s*[:=]\s*(\d+)/.exec(a.script);
    const wid = /\bwindow_id\s*[:=]\s*(\d+)/.exec(a.script);
    if (pid && wid) return { pid: Number(pid[1]), windowId: Number(wid[1]) };
  }
  return null;
}

function noteWindow(c: Conversation, name: string, args: unknown) {
  const w = windowOf(name, args);
  if (w && (w.pid !== c.window?.pid || w.windowId !== c.window?.windowId)) c.window = w;
  // A hot update keeps the conversations made before it, which have no borrowed list.
  const borrowed = (c.borrowed ??= []);
  if (w && !borrowed.some((b) => b.pid === w.pid && b.windowId === w.windowId)) borrowed.push(w);
  const label = name.includes("cua-driver") ? asObject(args).session : null;
  // A hot update keeps the conversations made before it, which have no driverSessions.
  const seen = (c.driverSessions ??= []);
  if (typeof label === "string" && label && !seen.includes(label)) seen.push(label);
}

/** The question the person sent: a row of its own, and the start of a wait. */
export function addUser(c: Conversation, text: string, nowMs: number) {
  endThought(c, nowMs);
  c.reply = null;
  c.items.push({ role: "user", text, time: nowMs / 1000 });
  c.quietSince = nowMs / 1000;
}

/** A shell command that makes several cua-driver calls reads as its first, with the count. */
function severalSteps(what: string | undefined, calls: number | undefined): string {
  return calls && calls > 1 ? `${what ?? ""} (+${calls - 1} more)` : what ?? "";
}

/** The question reached the agent: the wait for its first words starts here, not when the agent was still starting. */
export function promptSent(c: Conversation, nowMs: number) {
  if (c.thought === null) c.quietSince = nowMs / 1000;
}

/** A line under the conversation, as the server's notes are. */
export function addNote(c: Conversation, text: string, nowMs: number) {
  c.items.push({ role: "note", text, time: nowMs / 1000 });
}

function endThought(c: Conversation, nowMs: number) {
  if (c.thought === null) return;
  const index = c.thought;
  c.thought = null;
  c.items[index] = { ...c.items[index], ms: Math.max(0, nowMs - c.thoughtStart), open: false };
  c.quietSince = nowMs / 1000;
}

/** The tool a call names, and its arguments: cua-driver's under the name every agent's transcript uses.
 * `named` says the name is the tool's own, not just the call's title. */
/** The tool a call names, and its arguments; a shell command that runs `cua-driver call` reads as that call
 * (`calls` counts the cua-driver calls in it). */
function toolOf(update: Json): { name: string; args: unknown; named: boolean; calls?: number } {
  const command = shellCommand(update.rawInput);
  const cli = command ? cuaFromShell(command) : null;
  if (cli) return { name: `mcp__cua-driver__${cli.tool}`, args: cli.args, named: true, calls: cli.calls };
  return namedTool(update);
}

/** The command line of a shell call: Claude's Bash, Codex's exec (a string or argv), agy's run_command. */
function shellCommand(raw: unknown): string {
  const input = asObject(raw);
  const command = input.command ?? input.cmd ?? input.CommandLine;
  if (typeof command === "string") return command;
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) return command.join(" ");
  return "";
}

function namedTool(update: Json): { name: string; args: unknown; named: boolean } {
  const meta = asObject(asObject(update._meta).claudeCode);
  if (typeof meta.toolName === "string") return { name: meta.toolName, args: update.rawInput, named: true };
  const raw = asObject(update.rawInput);
  // codex-acp ({server, tool, arguments}) and agy ({ServerName, ToolName, Arguments}) name MCP calls apart.
  const server = unquote(raw.server ?? raw.ServerName);
  const tool = unquote(raw.tool ?? raw.ToolName);
  if (server && tool) {
    const args = raw.arguments ?? raw.Arguments;
    return { name: `mcp__${server}__${tool}`, args: typeof args === "string" ? parse(args) : args, named: true };
  }
  const title = typeof update.title === "string" ? update.title : "";
  // A title that is the tool's own name: Claude Code's mcp__server__tool, or codex-acp's mcp.server.tool.
  if (/^mcp__[\w-]+__\w+$/.test(title)) return { name: title, args: update.rawInput, named: true };
  const dotted = /^mcp\.([\w-]+)\.(\w+)$/.exec(title);
  if (dotted) return { name: `mcp__${dotted[1]}__${dotted[2]}`, args: update.rawInput, named: true };
  return { name: title || String(update.kind ?? "tool"), args: update.rawInput, named: false };
}

function unquote(v: unknown): string {
  if (typeof v !== "string") return "";
  const parsed = parse(v);
  return typeof parsed === "string" ? parsed : v;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The texts of a call's result: claude-agent-acp's content blocks (an error's fenced), or the raw MCP result. */
function resultTexts(update: Json): string[] {
  const texts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const block of update.content) {
      const text = textOf(asObject(block).content);
      if (text) texts.push(text.replace(/^```\w*\n([\s\S]*?)\n```$/, "$1"));
    }
  }
  if (texts.length) return texts;
  const raw = update.rawOutput;
  if (typeof raw === "string") return raw ? [raw] : [];
  const blocks = asObject(raw).content;
  if (Array.isArray(blocks)) return blocks.map((b) => textOf(b)).filter(Boolean);
  return [];
}

function finish(c: Conversation, index: number, update: Json, status: string, nowMs: number) {
  const item = c.items[index];
  const texts = resultTexts(update);
  for (const t of texts) c.names.learn(t);
  const raw = asObject(update.rawOutput);
  const failed = status === "failed" || raw.isError === true;
  const stopped = typeof asObject(asObject(update._meta).claudeCode).nonExecutionKind === "string";
  let outcome: { status: StepStatus; detail: string };
  if (item.cua) {
    outcome = cuaOutcome(texts, failed);
  } else {
    const first = oneLine((texts.join("\n").trim().split("\n")[0]) ?? "", 160);
    outcome = failed ? { status: wasStopped(texts.join("\n")) ? "stopped" : "failed", detail: first } : { status: "done", detail: "" };
  }
  if (stopped && outcome.status !== "done") outcome.status = "stopped";
  const started = (item.time ?? nowMs / 1000) * 1000;
  c.items[index] = { ...item, status: outcome.status, detail: outcome.detail || undefined, ms: Math.max(0, nowMs - started) };
  c.quietSince = nowMs / 1000;
}

/** Applies one session/update; returns whether the rows changed. */
export function applyUpdate(c: Conversation, raw: unknown, nowMs: number): boolean {
  const update = asObject(raw);
  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const text = textOf(update.content);
      if (!text) return false;
      endThought(c, nowMs);
      const id = typeof update.messageId === "string" ? update.messageId : null;
      const last = c.items.length - 1;
      if (c.reply === last && last >= 0 && (!id || !c.replyId || id === c.replyId)) {
        c.items[last] = { ...c.items[last], text: (c.items[last].text ?? "") + text };
      } else {
        c.items.push({ role: "assistant", text, time: nowMs / 1000, ...(id ? { id } : {}) });
        c.reply = c.items.length - 1;
        c.replyId = id;
      }
      c.quietSince = nowMs / 1000;
      return true;
    }
    case "agent_thought_chunk": {
      const text = textOf(update.content);
      // A bare paragraph break goes on an open thought but starts none.
      if (!text || (c.thought === null && !text.trim())) return false;
      if (c.thought === null || c.thought !== c.items.length - 1) {
        endThought(c, nowMs);
        c.reply = null;
        // Thinking began when the agent went quiet: summaries (Claude's) come whole once it has thought.
        const start = c.quietSince > 0 ? Math.min(nowMs, c.quietSince * 1000) : nowMs;
        c.items.push({ role: "thinking", text: "", time: start / 1000, ms: 0, open: true });
        c.thought = c.items.length - 1;
        c.thoughtStart = start;
      }
      const item = c.items[c.thought];
      const all = (item.text ?? "") + text;
      c.items[c.thought] = { ...item, text: all, title: thoughtTitle(all), ms: nowMs - c.thoughtStart };
      return true;
    }
    case "tool_call": {
      const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
      if (id && c.calls.has(id)) return applyUpdate(c, { ...update, sessionUpdate: "tool_call_update" }, nowMs);
      endThought(c, nowMs);
      c.reply = null;
      const { name, args, calls } = toolOf(update);
      noteWindow(c, name, args);
      const step = stepItem(name, args, nowMs / 1000, c.names, c.home);
      const item: Item = { ...step, what: severalSteps(step.what, calls), id, tool: name, status: "running" };
      c.items.push(item);
      if (id) c.calls.set(id, c.items.length - 1);
      const status = String(update.status ?? "");
      if (status === "completed" || status === "failed") finish(c, c.items.length - 1, update, status, nowMs);
      return true;
    }
    case "tool_call_update": {
      const index = typeof update.toolCallId === "string" ? c.calls.get(update.toolCallId) : undefined;
      if (index === undefined) return false;
      if (Object.keys(asObject(update.rawInput)).length) {
        // The arguments came after the call opened (claude-agent-acp streams them): read the step again,
        // under the name the call opened with unless this update names the tool itself.
        const item = c.items[index];
        const told = toolOf(update);
        const name = told.named ? told.name : item.tool ?? told.name;
        noteWindow(c, name, told.args);
        const fresh = stepItem(name, told.args, item.time ?? nowMs / 1000, c.names, c.home);
        const what = severalSteps(fresh.what, told.calls);
        c.items[index] = { ...item, what, tip: fresh.tip, name: fresh.name, cua: fresh.cua, tool: name };
      }
      const status = String(update.status ?? "");
      if (status === "completed" || status === "failed") finish(c, index, update, status, nowMs);
      return true;
    }
    case "user_message_chunk": {
      // A session that is loaded again replays the person's messages too.
      const text = textOf(update.content);
      if (!text) return false;
      const last = c.items[c.items.length - 1];
      if (last?.role === "user" && c.reply === null && c.thought === null) {
        c.items[c.items.length - 1] = { ...last, text: (last.text ?? "") + text };
      } else {
        addUser(c, text, nowMs);
      }
      return true;
    }
    default:
      return false;
  }
}

/** A call the agent asks about, in the words of its row, or of its own arguments when no row opened yet. */
export function describeCall(c: Conversation, toolCall: unknown): string {
  const call = asObject(toolCall);
  const row = c.items.find((i) => i.role === "tool" && i.id === call.toolCallId);
  if (row?.what) return row.what;
  const { name, args } = toolOf(call);
  return stepItem(name, args, 0, c.names, c.home).what || (typeof call.title === "string" ? call.title : "") || "an action";
}

const STOP_WORDS: Record<string, string> = {
  cancelled: "Stopped",
  max_tokens: "The answer got too long and was cut off",
  max_turn_requests: "The agent hit the step limit for this turn",
  refusal: "The agent declined to go on with this task",
};

/** The turn is over (session/prompt answered, or the agent went away): nothing stays open or running. */
export function endTurn(c: Conversation, nowMs: number, stopReason: string | null) {
  endThought(c, nowMs);
  c.reply = null;
  c.items.forEach((item, index) => {
    if (item.role === "tool" && item.status === "running") {
      const started = (item.time ?? nowMs / 1000) * 1000;
      c.items[index] = { ...item, status: "stopped", ms: Math.max(0, nowMs - started) };
    }
  });
  const words = stopReason ? STOP_WORDS[stopReason] : undefined;
  if (words) addNote(c, words, nowMs);
}

/** What the agent is doing now, while a turn is open. */
export function liveOf(c: Conversation, working: boolean): Live | null {
  if (!working) return null;
  if (c.thought !== null) return { phase: "think", since: c.thoughtStart / 1000 };
  for (let i = c.items.length - 1; i >= 0; i--) {
    const item = c.items[i];
    if (item.role === "tool" && item.status === "running") return { phase: "tool", since: item.time, label: item.what ?? item.name };
    if (item.role === "user") break;
  }
  if (c.reply !== null && c.reply === c.items.length - 1) return { phase: "write", since: c.items[c.reply].time };
  return { phase: "think", since: c.quietSince };
}
