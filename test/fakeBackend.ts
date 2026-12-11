// The backend the app's tests stand in for (the long polls of /api/state, /api/chat and /api/front, Watch's
// /api/window and /api/front), and the scripted agent the task tests run (dev/fake_acp_agent.mjs):
//   AGENT_WATCH_FAKE_AGENT=$PWD/dev/fake_acp_agent.mjs nsh test
import { open, test } from "nsh/test";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
export const withAgent = env.AGENT_WATCH_FAKE_AGENT ? test : test.skip;

export const BASE = "http://127.0.0.1:47811/testtoken/";
export const NOW = 1_800_000_000;
// The window the fake agent looks at (pid 4242, window 7).
export const WINDOW = { pid: 4242, window_id: 7, app: "Expenses", title: "", bounds: { x: 100, y: 80, width: 800, height: 500 }, on_screen: true };

export function setUp(storage: Record<string, string> = {}) {
  // The window in front, as the backend's long-poll gives it: another app's, until Watch raises the expense form.
  const front = { seq: 1, pid: 1, window_id: 1, bounds: null as unknown };
  return open("../App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    storage,
    // The server's token only: the agents' paths come from the real home folder.
    modules: { "fs/promises": { readFile: "testtoken\n" } },
    network: {
      [`GET ${BASE}api/state*`]: () => ({ body: { now: NOW, agents: [], selected: null, view: null, cursor: null, control: null } }),
      [`GET ${BASE}api/chat*`]: { body: { agent: null, items: [], next: 0, live: null, live_sig: "", now: NOW }, delay: 8000 },
      [`GET ${BASE}api/window*`]: { body: { window: WINDOW, error: null } },
      // Held while nothing changed, as the backend holds it; the app ignores a held answer that Watch overtook.
      [`GET ${BASE}api/front*`]: (request) => {
        const after = Number(/after=(-?\d+)/.exec(request.url)?.[1] ?? -1);
        return after === front.seq ? { body: { ...front }, delay: 8000 } : { body: { ...front } };
      },
      [`POST ${BASE}api/front`]: () => {
        Object.assign(front, { seq: front.seq + 1, pid: WINDOW.pid, window_id: WINDOW.window_id, bounds: WINDOW.bounds });
        return { body: { ok: true, error: null, window: WINDOW } };
      },
      [`POST ${BASE}api/watch`]: { body: { ok: true, daemons: [] } },
      // The agent's turn ended: the driver puts back the windows it enlarged for the agent.
      [`POST ${BASE}api/return-window`]: { body: { returned: ["restored"] } },
    },
  });
}

export const has = (texts: string[], part: string) => texts.some((t) => t.includes(part));

type Requests = { requests(): { url: string; body?: string | null }[] };
const windowCalls = (app: Requests) => app.requests().filter((r) => r.url.endsWith("api/return-window"))
  .map((r) => JSON.parse(r.body ?? "{}") as { pid: number; window_id: number; only_if_moved?: boolean });
/** The windows the app gave back to the driver so far (the agent's turn ended), in order. */
export const givenBack = (app: Requests) => windowCalls(app).filter((b) => !b.only_if_moved);
/** The windows the person handed back after Take over (enlarged again if they moved them), in order. */
export const handedBack = (app: Requests) => windowCalls(app).filter((b) => b.only_if_moved === true);
