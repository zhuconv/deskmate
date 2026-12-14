// The backend the app's tests stand in for (the long polls of /api/state, /api/chat and /api/front, Watch's
// /api/window and /api/front), and the scripted agent the task tests run (dev/fake_acp_agent.mjs):
//   DESKMATE_FAKE_AGENT=$PWD/dev/fake_acp_agent.mjs nsh test
import { open, test } from "nsh/test";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
export const withAgent = env.DESKMATE_FAKE_AGENT ? test : test.skip;

export const BASE = "http://127.0.0.1:47811/testtoken/";
export const NOW = 1_800_000_000;
// The window the fake agent looks at (pid 4242, window 7).
export const WINDOW = { pid: 4242, window_id: 7, app: "Expenses", title: "", bounds: { x: 100, y: 80, width: 800, height: 500 }, on_screen: true };

/** Our driver's word on the agent's window, as the backend reports it: the person used it while the agent
 * worked (`asking`), or holds it (`holder`, after Take over). Tests set `asking`; the app's control calls change both. */
export const driver = { asking: false, holder: null as string | null, agents: [] as { ns: string; tag: string; pid: number; window_id: number; idle_ms: number }[],
  /** The agent handed its window to the person (`hand_off`): why, and what it asks. */
  handedOff: null as { reason: string; message: string } | null,
  /** Why Watch's raise fails, as the backend says it (null: it works). */
  refusesFront: null as string | null };

function heldNow() {
  const at = { ns: "deskmate-driver", pid: WINDOW.pid, window_id: WINDOW.window_id };
  if (driver.holder) return [{ ...at, state: driver.holder }];
  if (driver.handedOff) return [{ ...at, state: "handed_off", ...driver.handedOff }];
  return driver.asking ? [{ ...at, state: "asking", asks_until_ms: Date.now() + 8000 }] : [];
}

export function setUp(storage: Record<string, string> = {}) {
  driver.asking = false;
  driver.holder = null;
  driver.handedOff = null;
  driver.agents = [];
  driver.refusesFront = null;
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
      [`GET ${BASE}api/state*`]: () => ({ body: { now: NOW, agents: [], selected: null, view: null, cursor: null, control: null, held: heldNow() } }),
      [`GET ${BASE}api/held`]: () => ({ body: { now: NOW, held: heldNow(), agents: driver.agents } }),
      [`POST ${BASE}api/control`]: (request) => {
        const action = JSON.parse(request.body ?? "{}").action;
        driver.asking = false;
        driver.holder = action === "take" ? "person" : null;
        // Any answer hands the window back.
        driver.handedOff = null;
        return { body: { ok: true, error: null } };
      },
      [`GET ${BASE}api/chat*`]: { body: { agent: null, items: [], next: 0, live: null, live_sig: "", now: NOW }, delay: 8000 },
      [`GET ${BASE}api/window*`]: { body: { window: WINDOW, error: null } },
      // Held while nothing changed, as the backend holds it; the app ignores a held answer that Watch overtook.
      [`GET ${BASE}api/front*`]: (request) => {
        const after = Number(/after=(-?\d+)/.exec(request.url)?.[1] ?? -1);
        return after === front.seq ? { body: { ...front }, delay: 8000 } : { body: { ...front } };
      },
      [`POST ${BASE}api/front`]: () => {
        if (driver.refusesFront) return { body: { ok: false, error: driver.refusesFront, window: WINDOW } };
        Object.assign(front, { seq: front.seq + 1, pid: WINDOW.pid, window_id: WINDOW.window_id, bounds: WINDOW.bounds });
        return { body: { ok: true, error: null, window: WINDOW } };
      },
      [`POST ${BASE}api/watch`]: { body: { ok: true, daemons: [] } },
      // The agent's turn ended: the driver puts back the windows it enlarged for the agent.
      [`POST ${BASE}api/return-window`]: { body: { returned: ["restored"] } },
      // ... and, by the task's tag, every other window it enlarged for the agent's scripts.
      [`POST ${BASE}api/agent-done`]: { body: { ok: true, returned: [] } },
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
/** The tags of the tasks whose agent's turn ended, as the app told the driver, in order. */
export const agentDones = (app: Requests) => app.requests().filter((r) => r.url.endsWith("api/agent-done"))
  .map((r) => (JSON.parse(r.body ?? "{}") as { tag: string }).tag);
/** What the app asked of the driver's control (take, continue, release), in order. */
export const controls = (app: Requests) => app.requests().filter((r) => r.url.endsWith("api/control"))
  .map((r) => JSON.parse(r.body ?? "{}") as { ns?: string; pid: number; window_id: number; action: string });
