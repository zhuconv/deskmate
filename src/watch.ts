// Watch: the agent's own window, in front of the person's screen, as zenius shows a task's tab. Whenever the window
// in front is one an agent works in, however it got there (Watch, the Dock, Cmd-Tab, a click), the watch bar floats
// under it with Take over / Resume agent and Back, and the agent's cursor stays in sight. The bar goes the moment
// the person brings another window forward. The backend reports the front window as soon as it changes.
import { effect, signal } from "nsh";
import { isAvailable, Window } from "nsh/desktop";
import { run } from "process";
import { fromHome, nodePath } from "./acp/agents";
import * as api from "./api";
import type { AgentWindow } from "./acp/updates";

export interface Watching extends AgentWindow {
  /** The task or session watched: "task:<id>" or "server:<id>". */
  key: string;
  /** Where the window is (screen points), as the backend last saw it. */
  bounds: api.Bounds | null;
}

/** A window an agent works in, for the watch bar: its task or session, and whether the agent uses it now
 * (works there, or waits while the person holds it). */
export interface AgentAt extends AgentWindow {
  key: string;
  working: boolean;
}

interface Front extends AgentWindow {
  bounds: api.Bounds | null;
}

const front = signal<Front | null>(null);
/** The task or session whose window the person brought forward with Watch: its bar shows even when the agent
 * has stopped, until they leave the window. */
const asked = signal<{ key: string; at: number } | null>(null);
const problem = signal<{ key: string; text: string } | null>(null);
const pending = signal<string | null>(null);
let agents: () => AgentAt[] = () => [];
/** The backend's count of front-window changes, as last read. */
let frontSeq = -1;
/** Set when Watch or Back changed the front window ahead of the backend: answers still at this count describe the
 * window from before, so they're ignored until the backend sees the change, for 2 s at most. */
let ahead: { seq: number; until: number } | null = null;
/** Deskmate's own process: no bar over its windows, even when an agent works in one. */
const ownPid = signal<number | null>(null);
/** How long one renewal keeps the agent's cursor in sight; renewed every second while the bar shows. */
const CURSOR_LEASE = 3;

const same = (a: AgentWindow | null | undefined, b: AgentWindow | null | undefined) =>
  !!a && !!b && a.pid === b.pid && a.windowId === b.windowId;

function watchingNow(): Watching | null {
  const f = front();
  if (!f || f.pid === ownPid()) return null;
  const want = asked()?.key;
  const here = agents().filter((a) => same(a, f));
  const hit = here.find((a) => a.key === want) ?? here.find((a) => a.working);
  return hit ? { key: hit.key, pid: hit.pid, windowId: hit.windowId, bounds: f.bounds } : null;
}

export const currentWatch = () => watchingNow();
/** Why the last Watch of `key` failed, if it did. */
export const watchProblem = (key: string) => (problem()?.key === key ? problem()!.text : null);
/** A Watch of `key` is on its way. */
export const watchPending = (key: string) => pending() === key;
export const isWatching = (key: string) => currentWatch()?.key === key;

/** Watch: `key`'s window comes to the front; the bar follows from the front window, like any other way there. */
export async function watch(key: string, follow: () => AgentWindow | null) {
  const target = follow();
  if (!target || pending()) return;
  pending.set(key);
  try {
    const r = await api.bringToFront(target.pid, target.windowId);
    if (!r.ok) {
      // The backend says what went wrong in a sentence: what the person can do about it (a hidden window: its app).
      problem.set({ key, text: r.error || "Couldn't bring the window to the front." });
      return;
    }
    problem.set(null);
    asked.set({ key, at: Date.now() });
    // The backend sees the raise within a moment; showing the bar now saves that moment.
    ahead = { seq: frontSeq, until: Date.now() + 2000 };
    front.set({ pid: target.pid, windowId: target.windowId, bounds: r.window?.bounds ?? front()?.bounds ?? null });
  } catch (error) {
    problem.set({ key, text: api.describe(error) });
  } finally {
    pending.set(null);
  }
}

/** Follows the window in front of the person, keeps the agent's cursor in sight while its window is there, and
 * brings forward the agent's next window when it moves on while watched. `list` gives the windows agents work in.
 * Call while rendering (it makes effects); returns a function that stops it. */
export function followFront(list: () => AgentAt[]): () => void {
  agents = list;
  // A child's parent is this process, the one that owns Deskmate's windows. Node, which runs the agents, is a
  // program the app may already start (through env, which execs it, so its parent is still the app); a shell is not.
  const ppid = fromHome(nodePath(), ["-e", "process.stdout.write(String(process.ppid))"]);
  run(ppid.command, ppid.args, { timeoutMs: 5000 })
    .then((out) => ownPid.set(Number.parseInt(out.stdout, 10) || null))
    .catch(() => undefined);
  let stopped = false;
  let abort: AbortController | null = null;
  void (async () => {
    while (!stopped) {
      abort = new AbortController();
      try {
        const r = await api.frontWindow(frontSeq, abort.signal);
        frontSeq = r.seq;
        if (ahead && r.seq === ahead.seq && Date.now() < ahead.until) continue;
        ahead = null;
        const now: Front | null = r.pid == null || r.window_id == null ? null
          : { pid: r.pid, windowId: r.window_id, bounds: r.bounds };
        front.set(now);
        // Watch's own window counts until the person leaves it; a front read from before the raise doesn't.
        const a = asked();
        if (a && Date.now() - a.at > 1500) {
          const target = agents().find((x) => x.key === a.key);
          if (!target || !same(target, now)) asked.set(null);
        }
      } catch {
        if (stopped) return;
        await new Promise((resolve) => setTimeout(resolve, 1000)); // the backend is away for a moment
      }
    }
  })();

  // The agent's cursor stays above the window while the bar shows, instead of fading between actions.
  let leased: AgentWindow | null = null;
  let renew: ReturnType<typeof setInterval> | null = null;
  effect(() => {
    const w = currentWatch();
    if (same(w, leased)) return;
    if (renew) clearInterval(renew);
    renew = null;
    if (leased) keepCursor(leased, 0);
    leased = w ? { pid: w.pid, windowId: w.windowId } : null;
    if (leased) {
      const held = leased;
      keepCursor(held, CURSOR_LEASE);
      renew = setInterval(() => keepCursor(held, CURSOR_LEASE), 1000);
    }
  });

  // The agent moved to another window while the person watched the last one: that one comes forward.
  let followed: Watching | null = null;
  effect(() => {
    const w = currentWatch();
    if (w) {
      followed = w;
      return;
    }
    const was = followed;
    const f = front();
    if (!was || !same(f, was)) {
      followed = null; // the person went elsewhere
      return;
    }
    const next = agents().find((a) => a.key === was.key);
    if (next && next.working && !same(next, was)) {
      followed = null;
      void watch(was.key, () => next);
    }
  });

  return () => {
    stopped = true;
    abort?.abort();
    if (renew) clearInterval(renew);
    if (leased) keepCursor(leased, 0);
    leased = null;
  };
}

/** Best effort: an older driver ignores it. */
function keepCursor(target: AgentWindow, seconds: number) {
  api.watchWindow(target.pid, target.windowId, seconds).catch(() => undefined);
}

/** Forgets a Watch: the bar stays only while an agent works in the window in front. */
export function endWatch() {
  asked.set(null);
}

/** Back: the person returns to Deskmate's main window, and the bar goes with the agent's window. */
export function back() {
  endWatch();
  // Deskmate's own window comes forward: no agent works there, so the bar goes now, not when the backend sees it.
  ahead = { seq: frontSeq, until: Date.now() + 2000 };
  front.set(null);
  if (isAvailable) Window.get("main")?.focus();
}
