// The app's state. Signals stay private; screens read and change them through these functions.
import { batch, computed, signal } from "nsh";
import * as api from "./api";
import { closeTasks, findTask, startTask, taskList, type Task } from "./tasks";
import type { AgentKind } from "./acp/agents";
import type { AgentWindow } from "./acp/updates";
import { endWatch, type AgentAt } from "./watch";
import { toolStatus } from "./format";

/** What the main column shows: a task the app started, a session the server reads (null: its pick), or a new task. */
export type Selection = { kind: "server"; id: string | null } | { kind: "task"; id: string } | { kind: "new" };

/** Where a row of a turn's work sits in its box: inside it, or its last row, which closes the box. */
export type Box = "mid" | "last";
export type Row =
  | { key: string; kind: "user" | "assistant" | "note" | "thinking" | "tool"; item: api.Item; box?: Box }
  | { key: string; kind: "group"; items: api.Item[]; box?: Box }
  | { key: string; kind: "live"; since: number; label?: string | null; box?: Box }
  | Activity;
/** The head of a turn's work: its thoughts and steps fold under it, open while the agent works. */
export type Activity = { key: string; kind: "activity"; steps: number; ms: number; live: boolean; failed: number; open: boolean };

const agents = signal<api.Agent[]>([]);
const selection = signal<Selection>({ kind: "server", id: null });
const archived = signal<Record<string, boolean>>({});
/** The server's session the person picked; null lets the server pick the busiest. */
const pinned = () => {
  const s = selection();
  return s.kind === "server" ? s.id : null;
};
const shown = signal<string | null>(null);
const items = signal<api.Item[]>([]);
const live = signal<api.Live | null>(null);
const note = signal<string | null>(null);
const problem = signal<string | null>(null);
const control = signal<api.Control | null>(null);
const skew = signal(0);
const open = signal<Record<string, boolean>>({});
const clock = signal(Date.now() / 1000);

/** Archiving only moves a task in the sidebar. Both lists keep their order and the agent keeps its session. */
export const isArchived = (task: Task) => !!archived()[task.id];
export const activeTasks = computed(() => taskList().filter((t) => !isArchived(t)));
export const archivedTasks = computed(() => taskList().filter(isArchived));

/** After Take over the turn has stopped, but the agent still waits for the person to hand the window back. */
export function canArchive(task: Task) {
  const state = task.state();
  return state === "failed" || state === "ended" || (state === "idle" && !task.held());
}

/** The backend's sessions, less the tasks this app started: the backend sees their agents use the driver too
 * and lists them as `<agent>-<session id>`, which would show each task a second time under Terminal sessions. */
export const agentList = computed(() => {
  const own = new Set(taskList().map((t) => `${t.kind}-${t.agentSession()}`));
  // The driver lists the session a task's agent named too ("Agent · <label>"): that is the task again.
  // A hot update keeps the tasks made before it, which have no driverSessions.
  const ownDriver = new Set(taskList().flatMap((t) => (t.driverSessions?.() ?? [])
    .map((label) => `Agent · ${label}`)));
  return agents().filter((a) => !own.has(a.id) && !(a.id.startsWith("feed-") && ownDriver.has(a.label)));
});
export const currentSelection = () => selection();
/** The task on show, when it is one the app started. */
export const shownTask = computed<Task | null>(() => {
  const s = selection();
  return s.kind === "task" ? findTask(s.id) : null;
});
export const choosingNew = () => selection().kind === "new";
/** The server's session on show, when that's what is shown. */
export const shownAgent = () => (selection().kind === "server" ? shown() : null);
export const currentAgent = () => (selection().kind === "server" ? agents().find((a) => a.id === shown()) ?? null : null);
const activeItems = () => {
  const task = shownTask();
  return task ? task.items() : choosingNew() ? [] : items();
};
export const liveState = () => {
  const task = shownTask();
  return task ? task.live() : choosingNew() ? null : live();
};
export const chatNote = () => note();
export const backendProblem = () => problem();
export const currentControl = () => control();
/** Local clock minus the backend's, in seconds. */
export const clockSkew = () => skew();
/** Seconds on this Mac's clock, ticking four times a second. */
export const localNow = () => clock();
/** Seconds on the backend's clock, ticking four times a second. */
export const serverNow = () => clock() - skew();
/** The clock the shown rows' times are on: the server's for its sessions, this Mac's for tasks. */
export const rowNow = () => (selection().kind === "server" ? serverNow() : clock());
export const isOpen = (key: string) => !!open()[key];
export const toggleOpen = (key: string) => open.update((o) => ({ ...o, [key]: !o[key] }));
/** A turn's work opens by itself while the agent works and folds when the turn ends, unless the person chose. */
export const toggleActivity = (key: string, wasOpen: boolean) => open.update((o) => ({ ...o, [key]: !wasOpen }));

/** The task or session on show, as Watch names it: "task:<id>" or "server:<id>". */
export const shownKey = (): string | null => {
  const s = selection();
  if (s.kind === "task") return `task:${s.id}`;
  const id = shown();
  return s.kind === "server" && id ? `server:${id}` : null;
};

/** The window the agent of `key` works in now. */
export function windowOfKey(key: string): AgentWindow | null {
  const [kind, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
  if (kind === "task") return findTask(id)?.window() ?? null;
  const w = agents().find((a) => a.id === id)?.window;
  return w ? { pid: w.pid, windowId: w.window_id } : null;
}

/** The person holds the window of the server's session on show (through our driver). */
export const serverHeld = () => control()?.held?.state === "person";

/** The windows agents work in, for the watch bar: the tasks this app started, then the backend's sessions. An
 * agent uses its window while it works there or waits for the person who holds it. */
export function agentWindows(): AgentAt[] {
  const out: AgentAt[] = [];
  for (const t of taskList()) {
    const w = t.window();
    const state = t.state();
    if (w) out.push({ key: `task:${t.id}`, ...w,
      working: t.held() || state === "starting" || state === "working" || state === "asking" });
  }
  const now = serverNow();
  for (const a of agentList()) {
    if (!a.window || a.ended) continue;
    const onShow = shownAgent() === a.id;
    out.push({ key: `server:${a.id}`, pid: a.window.pid, windowId: a.window.window_id,
      working: onShow ? !!liveState() || serverHeld() : !!a.busy && now - a.busy < 60 });
  }
  return out;
}

export function pickAgent(id: string) {
  if (pinned() === id && shown() === id) return;
  selection.set({ kind: "server", id });
  restartChat();
}

export function pickTask(id: string) {
  selection.set({ kind: "task", id });
  stopChat();
}

export function pickNew() {
  selection.set({ kind: "new" });
  stopChat();
}

/** The agent may have started another turn since the menu opened. */
export function setArchived(task: Task, archive: boolean) {
  if (archive && !canArchive(task)) return;
  batch(() => {
    archived.update((byId) => ({ ...byId, [task.id]: archive }));
    if (archive && shownTask() === task) pickNew();
  });
}

/** Starts a task with this agent and shows it. */
export function newTask(kind: AgentKind, text: string) {
  const task = startTask(kind, text);
  selection.set({ kind: "task", id: task.id });
  stopChat();
}

// Reads (looking at a window, listing windows, reading files) fold into one row; actions stay one per row.
const LOOKS = new Set([
  "get_window_state", "list_windows", "list_apps", "get_accessibility_tree", "get_desktop_state", "get_browser_state",
  "get_screen_size", "get_cursor_position", "check_permissions", "get_agent_cursor_state", "zoom", "get_session",
  "Read", "Grep", "Glob", "LS", "ToolSearch", "WebSearch", "WebFetch", "view_file", "list_dir", "grep_search", "find_by_name",
]);

function buildRows(list: readonly api.Item[], now: api.Live | null, chosen: Record<string, boolean>): Row[] {
  return foldActivities(flatRows(list, now), chosen, now !== null);
}

/** Each turn's thoughts and steps go under one head row; the rows show only while it is open. `busy`: the agent is in
 * a turn (working, or waiting for the person's approval), so the work at the end is still going on. */
function foldActivities(flat: Row[], chosen: Record<string, boolean>, busy: boolean): Row[] {
  const out: Row[] = [];
  let work: Row[] = [];
  const close = (last = false) => {
    if (!work.length) return;
    const tools = work.flatMap((r) => (r.kind === "tool" ? [r.item] : r.kind === "group" ? r.items : []));
    const thoughts = work.flatMap((r) => (r.kind === "thinking" ? [r.item] : []));
    const live = (last && busy) || work.some((r) => r.kind === "live") || thoughts.some((t) => t.open)
      || tools.some((t) => toolStatus(t.status) === "running");
    const key = `a${work[0].key}`;
    const open = chosen[key] ?? live;
    out.push({ key, kind: "activity", steps: tools.length, ms: [...tools, ...thoughts].reduce((a, t) => a + (t.ms ?? 0), 0), live,
      failed: tools.filter((t) => toolStatus(t.status) === "error").length, open });
    if (open) work.forEach((r, i) => out.push({ ...r, box: i === work.length - 1 ? "last" : "mid" } as Row));
    work = [];
  };
  for (const r of flat) {
    if (r.kind === "thinking" || r.kind === "tool" || r.kind === "group" || r.kind === "live") work.push(r);
    else {
      close();
      out.push(r);
    }
  }
  close(true);
  return out;
}

function flatRows(list: readonly api.Item[], now: api.Live | null): Row[] {
  const rows: Row[] = [];
  let run: { start: number; items: api.Item[] } | null = null;
  const flush = () => {
    if (!run) return;
    if (run.items.length >= 2) rows.push({ key: `g${run.start}`, kind: "group", items: run.items });
    else rows.push({ key: `i${run.start}`, kind: "tool", item: run.items[0] });
    run = null;
  };
  list.forEach((item, index) => {
    if (item.role === "_update") return;
    if (item.role === "tool" && LOOKS.has(item.name ?? "")) {
      if (!run) run = { start: index, items: [] };
      run.items.push(item);
      return;
    }
    flush();
    rows.push({ key: `i${index}`, kind: item.role as "user", item });
  });
  flush();
  // A wait with nothing to show yet; a thought being written shows as its own row.
  const last = list[list.length - 1];
  if (now?.phase === "think" && !(last?.role === "thinking" && last.open)) {
    rows.push({ key: "live", kind: "live", since: now.since ?? Date.now() / 1000, label: now.label });
  }
  return rows;
}

export const rows = computed(() => buildRows(activeItems(), liveState(), open()));

// ---- the conversation: one request held open at a time ----
// Followed only while a terminal session is on show: a task has its own, and the new task page shows none.
let chatRun = 0;
let chatAbort: AbortController | null = null;

function stopChat() {
  chatRun += 1;
  chatAbort?.abort();
}

function restartChat() {
  chatRun += 1;
  chatAbort?.abort();
  batch(() => {
    items.set([]);
    live.set(null);
    note.set(null);
    open.set({});
  });
  void followChat(chatRun);
}

async function followChat(run: number) {
  let since = 0;
  let sig = "";
  let agent: string | null = null;
  // The first ask, and the first after the backend moved to another session, is answered at once; later ones say
  // what the page shows, and the backend holds them until something changes.
  let fresh = true;
  let list: api.Item[] = [];
  const at = new Map<string, number>();
  while (run === chatRun) {
    const abort = new AbortController();
    chatAbort = abort;
    const asked = Date.now();
    try {
      const chat = await api.fetchChat(pinned(), since, sig, fresh ? undefined : agent ?? "", abort.signal);
      if (run !== chatRun) return;
      const news = chat.agent !== agent || chat.items.length > 0 || chat.next !== since || chat.live_sig !== sig;
      if (chat.agent !== agent) {
        // The backend shows another agent (the person picked one, or the busiest one changed).
        const first = since === 0;
        agent = chat.agent;
        list = [];
        at.clear();
        if (!first) {
          since = 0;
          sig = "";
          fresh = true;
          continue;
        }
      }
      fresh = false;
      for (const item of chat.items) {
        if (item.role === "_update") {
          const index = item.id ? at.get(item.id) : undefined;
          if (index !== undefined) {
            const { role: _role, ...change } = item;
            list[index] = { ...list[index], ...change };
          }
        } else {
          if (item.id) at.set(item.id, list.length);
          list.push(item);
        }
      }
      batch(() => {
        problem.set(null);
        shown.set(chat.agent);
        items.set(list.slice());
        live.set(chat.live);
        note.set(chat.note ?? null);
        skew.set(Date.now() / 1000 - chat.now);
      });
      since = chat.next;
      sig = chat.live_sig;
      // A backend from before `shown` answers at once with nothing new: ask again in a second, not hundreds of times.
      const early = 1000 - (Date.now() - asked);
      if (!news && early > 0) await new Promise((done) => setTimeout(done, early));
    } catch (error) {
      if (run !== chatRun) return;
      problem.set(api.describe(error));
      await new Promise((done) => setTimeout(done, 1000));
    }
  }
}

// ---- the agent list and who holds the window ----
let stateBusy = false;
// The window opens on the busiest terminal session. With none in the backend's list, it opens on a new task instead of
// an empty page: decided once, on the first answer, so a session that starts later doesn't pull the person away.
let opened = false;

async function pollState() {
  if (stateBusy) return;
  stateBusy = true;
  try {
    const state = await api.fetchState(pinned());
    batch(() => {
      problem.set(null);
      agents.set(state.agents);
      control.set(state.control);
      holds.set(state.held ?? []);
      skew.set(Date.now() / 1000 - state.now);
    });
    if (!opened) {
      opened = true;
      const s = selection();
      if (!state.agents.length && s.kind === "server" && s.id === null) pickNew();
    }
  } catch (error) {
    if (api.isDown(error)) api.startBackend();
    problem.set(api.describe(error));
  }
  stateBusy = false;
}

const ACTION_WORDS: Record<api.ControlAction, string> = {
  take: "take over", continue: "let it continue", release: "hand back",
  allow_foreground: "answer the agent", deny_foreground: "answer the agent",
};

export async function takeOver(action: api.ControlAction) {
  const target = control();
  if (!target) return;
  try {
    const result = await api.sendControl(target, action);
    if (!result.ok) problem.set(result.error ? `Couldn't ${ACTION_WORDS[action]}: ${result.error}` : null);
    void pollState();
  } catch (error) {
    problem.set(api.describe(error));
  }
}

// ---- the person's use of an agent's window ----
const holds = signal<api.Held[]>([]);
let holdsBusy = false;

/** What our driver says of window (pid, windowId): the person is being asked whether they take it over
 * (`asking`), holds it, or was handed it. */
export function heldOn(pid: number, windowId: number): api.Held | null {
  return holds().find((h) => h.pid === pid && h.window_id === windowId) ?? null;
}

/** Seconds until an open question lets the agent go on by itself. */
export function asksFor(h: api.Held | null): number {
  return h?.asks_until_ms ? Math.max(0, Math.ceil((h.asks_until_ms - clock() * 1000) / 1000)) : 0;
}

async function pollHolds() {
  if (holdsBusy) return;
  holdsBusy = true;
  try {
    const { held, agents } = await api.fetchHeld();
    batch(() => {
      holds.set(held);
      // Tasks from before a hot update have no driverSaw.
      for (const t of taskList()) t.driverSaw?.(agents ?? []);
    });
  } catch {
    // The state poll reports the backend's problems.
  }
  holdsBusy = false;
}

/** Acts on a window our driver holds or asks about: the person's answer to "Are you taking over?" (yes is
 * `take`, `continue` lets the agent go on now), or their hand-back (`release`). An app task takes over and hands back
 * with its own Take over and Resume agent, which do this too. */
export async function actOnHeld(h: api.Held, action: api.ControlAction) {
  try {
    const result = await api.sendControl(h, action);
    if (!result.ok) problem.set(result.error ? `Couldn't ${ACTION_WORDS[action]}: ${result.error}` : null);
  } catch (error) {
    problem.set(api.describe(error));
  }
  void pollHolds();
}

/** Starts following the backend; returns a function that stops it. */
export function startFollowing(): () => void {
  restartChat();
  void pollState();
  const state = setInterval(() => void pollState(), 1500);
  // While an agent works, its window's question shows within half a second of the person's press, and a task
  // whose agent works through scripts learns its window from the driver.
  const quick = setInterval(() => {
    const working = taskList().some((t) => t.state() === "starting" || t.state() === "working");
    if (working || agentWindows().some((w) => w.working)) void pollHolds();
  }, 500);
  const tick = setInterval(() => clock.set(Date.now() / 1000), 250);
  return () => {
    clearInterval(state);
    clearInterval(quick);
    clearInterval(tick);
    chatRun += 1;
    chatAbort?.abort();
    endWatch();
    closeTasks();
  };
}
