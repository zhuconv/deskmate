// The backend: Deskmate's background service (backend/, a Rust program), on 127.0.0.1 under a random token that only
// this user can read. The app ships it and starts it when nothing answers.
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { homedir } from "os";
import { run, spawn, type ChildProcess } from "process";
import shippedBackend from "../backend/target/release/deskmate-backend?url";

export interface Agent {
  id: string;
  label: string;
  color: string;
  agent?: string | null;
  busy?: number | null;
  tapped?: boolean;
  ended?: number | boolean | null;
  /** The window its latest driver call acted on. */
  window?: { pid: number; window_id: number } | null;
}

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A window as the driver lists it. */
export interface WindowInfo {
  pid: number;
  window_id: number;
  /** The app's name, and the window's title ("" when it has none). */
  app: string;
  title: string;
  bounds?: Bounds | null;
  on_screen?: boolean;
}

export interface Control {
  ns: string;
  pid: number;
  window_id: number;
  held?: { state: string } | null;
  error?: string | null;
}

/** A window the person holds, or is being asked about after using it (our driver's control state). */
export interface Held {
  ns: string;
  pid: number;
  window_id: number;
  /** `asking`: the person used the window while its agent worked, so the agent's next action waits for their
   * answer until `asks_until_ms` (each further press of theirs starts the wait over). `person`: they took it over.
   * `handed_off`: the agent handed it to them. `released`: handed back, until the agent claims it. */
  state: "asking" | "person" | "handed_off" | "released";
  asks_until_ms?: number;
  since_ms?: number;
  /** A hand-off's message: what the agent asks the person to do. */
  message?: string;
  /** Why the agent handed the window off: `foreground` asks to work in front of its app (the person allows it or
   * not); `sign_in`, `human_check`, `irreversible` and `other` ask the person to do a step. */
  reason?: string;
}

export interface State {
  now: number;
  agents: Agent[];
  selected: string | null;
  control: Control | null;
  held?: Held[];
  error?: string | null;
  session?: string | null;
}

export type StepStatus = "running" | "done" | "unconfirmed" | "noop" | "failed" | "stopped";

export interface Item {
  role: "user" | "assistant" | "thinking" | "tool" | "note" | "_update";
  id?: string;
  text?: string;
  title?: string;
  time?: number | null;
  ms?: number | null;
  cua?: boolean;
  name?: string;
  what?: string;
  tip?: string;
  status?: StepStatus;
  detail?: string;
  /** A thought still being written (tasks the app started). */
  open?: boolean;
  /** The tool's full name as the agent called it (tasks the app started). */
  tool?: string;
}

export interface Live {
  phase: "think" | "tool" | "write";
  since?: number | null;
  label?: string | null;
}

export interface Chat {
  agent: string | null;
  items: Item[];
  next: number;
  skipped?: number;
  note?: string | null;
  live: Live | null;
  live_sig: string;
  now: number;
}

let base: Promise<string> | null = null;

function root(): Promise<string> {
  if (!base) {
    const made = (async () => {
      const token = (await readFile(`${homedir()}/Library/Caches/deskmate/token`, "utf8")).trim();
      const port = Number(process.env.DESKMATE_PORT) || 47811;
      return `http://127.0.0.1:${port}/${token}/`;
    })();
    made.catch(() => {
      if (base === made) base = null;
    });
    base = made;
  }
  return base;
}

async function get(path: string, signal?: AbortSignal): Promise<Response> {
  const response = await fetch((await root()) + path, { signal });
  if (!response.ok) throw new Error(`The backend answered HTTP ${response.status}`);
  return response;
}

export async function fetchState(agent: string | null, signal?: AbortSignal): Promise<State> {
  return (await get("api/state" + (agent ? "?agent=" + encodeURIComponent(agent) : ""), signal)).json() as Promise<State>;
}

/** Held by the backend until something new happens (up to 8 s), unless it's the first ask: `shown` is the session
 * the page shows ("" for none), which every later ask sends, so the backend holds it even with no session to show
 * and ends it when the session it would show changes. A backend from before `shown` holds an ask only when `since`
 * is past the start and the session it shows is `agent`. */
export async function fetchChat(agent: string | null, since: number, live: string, shown: string | null | undefined,
  signal?: AbortSignal): Promise<Chat> {
  const query = `api/chat?since=${since}&wait=1&live=${encodeURIComponent(live)}` +
    (agent ? "&agent=" + encodeURIComponent(agent) : "") +
    (shown === undefined ? "" : "&shown=" + encodeURIComponent(shown ?? ""));
  return (await get(query, signal)).json() as Promise<Chat>;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch((await root()) + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`The backend answered HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

/** The person takes the window over, lets a paused agent go on, or hands the window back. */
export type ControlAction = "take" | "continue" | "release" | "allow_foreground" | "deny_foreground";

/** The window to act on; without `ns`, on every daemon of our driver (an app task's window). */
export interface ControlTarget {
  ns?: string | null;
  pid: number;
  window_id: number;
}

export function sendControl(target: ControlTarget, action: ControlAction): Promise<{ ok: boolean; error?: string | null }> {
  return post("api/control", { ...(target.ns ? { ns: target.ns } : {}), pid: target.pid, window_id: target.window_id, action });
}

/** The windows held or asked about now, for the watch bar while an agent works. */
/** Where the agent of an app task works now, as our driver saw its calls: each task's agent carries the
 * task's tag on its driver connection, so this holds whatever tools it calls (a script names no window). */
export interface DriverAgent {
  ns: string;
  tag: string;
  pid: number;
  window_id: number;
  /** Milliseconds since its last call there. */
  idle_ms: number;
}

export async function fetchHeld(signal?: AbortSignal): Promise<{ now: number; held: Held[]; agents?: DriverAgent[] }> {
  return (await get("api/held", signal)).json() as Promise<{ now: number; held: Held[]; agents?: DriverAgent[] }>;
}

/** Watch: the window comes to the front of the person's screen, as if they had clicked it. */
export function bringToFront(pid: number, windowId: number): Promise<{ ok: boolean; error?: string | null; window?: WindowInfo | null }> {
  return post("api/front", { pid, window_id: windowId });
}

/** Keeps the agent cursors above a window in sight for `seconds` while the person watches it (0 ends it).
 * Only our driver's daemon does this; on others the cursor fades between actions as usual. */
export function watchWindow(pid: number, windowId: number, seconds: number): Promise<{ ok: boolean; daemons?: string[]; error?: string }> {
  return post("api/watch", { pid, window_id: windowId, seconds });
}

/** The agent's turn is over: our driver puts the window back where it was if it enlarged it for the agent
 * (`returned` says what happened; null when it hadn't). With `onlyIfMoved`, the person hands the window back
 * after Take over instead: it stays enlarged unless they moved or resized it, and then the agent's next look
 * enlarges it again from where they left it. */
/** A task's agent is done for now: our driver stops counting its windows as an agent's (the person's input
 * there pauses nothing) and puts back every window it enlarged for that agent, scripts' included. */
export function agentDone(tag: string): Promise<{ ok: boolean; returned?: unknown[]; error?: string }> {
  return post("api/agent-done", { tag });
}

export function returnWindow(pid: number, windowId: number, onlyIfMoved = false):
  Promise<{ ok: boolean; returned?: (string | null)[]; error?: string }> {
  return post("api/return-window", onlyIfMoved ? { pid, window_id: windowId, only_if_moved: true } : { pid, window_id: windowId });
}

/** The window in front of the person; `seq` counts its changes. */
export interface FrontWindow {
  seq: number;
  pid: number | null;
  window_id: number | null;
  bounds: Bounds | null;
}

/** The window in front of the person: at once when it differs from `after` (a `seq`; -1 for now), else held by
 * the backend until it changes, for up to 8 s. */
export async function frontWindow(after: number, signal?: AbortSignal): Promise<FrontWindow> {
  return (await get(`api/front?after=${after}&wait=8`, signal)).json() as Promise<FrontWindow>;
}

/** One window's app, title and frame; `window` is null once it closed. */
export async function windowInfo(pid: number, windowId: number, signal?: AbortSignal): Promise<{ window: WindowInfo | null; error?: string | null }> {
  return (await get(`api/window?pid=${pid}&window_id=${windowId}`, signal)).json() as Promise<{ window: WindowInfo | null; error?: string | null }>;
}

/** What to tell the person when the backend can't be reached. */
export function describe(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  if (code === "ERR_ACCESS_DENIED") return "This app isn't allowed to reach the backend";
  if (isDown(error)) {
    return startFailed ? `The backend didn't start (${startFailed}). Its log: ~/${SERVER_LOG}` : "Starting the backend…";
  }
  const message = error instanceof Error ? error.message : String(error);
  return `Can't reach the backend: ${message}`;
}

/** Nothing answers on the backend's port, or it never ran (it makes the token when it first starts). */
export function isDown(error: unknown): boolean {
  if ((error as { code?: string } | null)?.code === "ENOENT") return true;
  return /refused|connect/i.test(error instanceof Error ? error.message : String(error));
}

// ---- starting the backend ----
// The app starts it when nothing answers; NSH ends it with the app (else it quits after 15 minutes without the
// app). Tests and the fake backend (DESKMATE_PORT) bring their own.
const SERVER_LOG = "Library/Logs/Deskmate/backend.log";
let server: ChildProcess | null = null;
let starting = false;
let startedAt = 0;
let startFailed: string | null = null;

/** The backend the app ships, written out where the app may write and made executable; again at each start, so an
 * updated app runs its own. It goes in under another name first: one still running keeps its own file. */
async function backendProgram(home: string): Promise<string> {
  const dir = `${home}/Library/Application Support/io.github.zhuconv.deskmate/backend`;
  await mkdir(dir, { recursive: true });
  const response = await fetch(shippedBackend);
  if (!response.ok) throw new Error("the app's copy of its backend is missing");
  const program = `${dir}/deskmate-backend`;
  await writeFile(`${program}.new`, new Uint8Array(await response.arrayBuffer()));
  // NSH's fs has no chmod: the system's does it.
  const chmod = await run("/bin/chmod", ["755", `${program}.new`], { timeoutMs: 10_000 });
  if (chmod.code !== 0) throw new Error(`chmod failed (${chmod.stderr.trim() || `status ${chmod.code}`})`);
  await rename(`${program}.new`, program);
  return program;
}

export function startBackend(): void {
  if (process.env.DESKMATE_PORT || server || starting || Date.now() - startedAt < 10_000) return;
  startedAt = Date.now();
  startFailed = null;
  starting = true;
  const home = homedir();
  void backendProgram(home)
    .then((program) => {
      // A program in the person's home folder starts through env (see fromHome in acp/agents.ts).
      const child = spawn("/usr/bin/env", [program, "--log", `${home}/${SERVER_LOG}`]);
      server = child;
      child.on("exit", (result) => {
        if (server === child) server = null;
        // 0: it quit after its idle time, and starts again when the app next finds it gone.
        if (result.code) startFailed = `it exited with status ${result.code}`;
      });
    })
    .catch((error) => {
      startFailed = error instanceof Error ? error.message : String(error);
    })
    .finally(() => {
      starting = false;
    });
}
