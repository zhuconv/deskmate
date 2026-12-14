// Headless: the app against canned backend answers.
import { expect, open, test, type StubRequest, type StubResponse } from "nsh/test";
import manifest from "./nsh.json";

const BASE = "http://127.0.0.1:47811/testtoken/";
const NOW = 1_800_000_000;

const agents = [
  { id: "claude-1", label: "Fill in expense report", color: "#7c5cff", agent: "claude", busy: NOW - 2, tapped: false, ended: null,
    window: { pid: 1, window_id: 2 } },
  { id: "codex-2", label: "Tidy up Downloads", color: "#16a34a", agent: "codex", busy: NOW - 900, tapped: false, ended: null },
];
const WINDOW = { pid: 1, window_id: 2, app: "Expenses", title: "Expense report", bounds: { x: 100, y: 80, width: 800, height: 500 }, on_screen: true };

// Who holds the window: the person's Take over makes it theirs until they hand it back.
let held: string | null = null;
// The patched driver's question after the person used the agent's window: until when it waits for their answer.
let askingUntil: number | null = null;

function heldList() {
  if (held) return [{ ns: "cua-driver-local", pid: 1, window_id: 2, state: held, since_ms: NOW * 1000 }];
  if (askingUntil) return [{ ns: "cua-driver-local", pid: 1, window_id: 2, state: "asking", asks_until_ms: askingUntil, since_ms: NOW * 1000 }];
  return [];
}

const items = [
  { role: "user", text: "Fill in the train ticket expense form, don't submit yet", time: NOW - 60 },
  { role: "thinking", id: "t1", title: "Look at the expense form first", text: "Fill date, category and amount in that order.", ms: 4200, time: NOW - 58 },
  { role: "tool", cua: true, name: "list_windows", what: "List windows of Expenses", id: "t2", status: "done", ms: 300, time: NOW - 54 },
  { role: "tool", cua: true, name: "get_window_state", what: "Look at window Expenses", id: "t3", status: "done", ms: 500, time: NOW - 53 },
  { role: "tool", cua: true, name: "click", what: "Click “Date”", id: "t4", status: "running", time: NOW - 50 },
  { role: "_update", id: "t4", status: "unconfirmed", ms: 800, detail: "The window did not report a change." },
  { role: "assistant", text: "Filled in, **not submitted yet**.", time: NOW - 10 },
];

function state() {
  return {
    now: NOW, agents, selected: "claude-1",
    view: { pid: 1, window_id: 2, seq: 5, time: NOW, age: 0, bounds: { x: 0, y: 0, width: 800, height: 500 } },
    cursor: { fx: 0.5, fy: 0.5, visible: true, color: "#7c5cff", clicks: [] },
    control: { ns: "cua-driver", pid: 1, window_id: 2, held: held ? { state: held } : askingUntil ? { state: "asking" } : null, error: null },
    held: heldList(),
  };
}

function control(request: StubRequest) {
  const action = JSON.parse(request.body ?? "{}").action;
  held = action === "take" ? "person" : null;
  askingUntil = null;
  return { body: { ok: true, error: null } };
}

function chat(request: StubRequest) {
  const since = Number(new URL(request.url).searchParams.get("since"));
  const reply = { agent: "claude-1", next: items.length, live: { phase: "tool", since: NOW - 1, label: "Click “Date”" }, live_sig: "x", now: NOW };
  // Later asks are held open, as the backend holds them until something new happens.
  return since === 0 ? { body: { ...reply, items } } : { body: { ...reply, items: [] }, delay: 8000 };
}

function setUp(chatStub: (request: StubRequest) => StubResponse = chat) {
  return open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    modules: { "fs/promises": { readFile: "testtoken\n" }, os: { homedir: "/Users/test" } },
    network: {
      [`GET ${BASE}api/state*`]: () => ({ body: state() }),
      [`GET ${BASE}api/held`]: () => ({ body: { now: NOW, held: heldList() } }),
      [`GET ${BASE}api/chat*`]: chatStub,
      [`GET ${BASE}api/window*`]: { body: { window: WINDOW, error: null } },
      [`GET ${BASE}api/front`]: { body: { pid: 1 } },
      [`POST ${BASE}api/front`]: { body: { ok: true, error: null, window: WINDOW } },
      [`POST ${BASE}api/control`]: control,
      [`POST ${BASE}api/watch`]: { body: { ok: true, daemons: ["cua-driver-local"] } },
    },
  });
}

test("shows the agents and the conversation, a finished turn's work folded to one line, updates applied", async () => {
  const app = await setUp();
  await app.waitFor("text:Fill in the train ticket expense form, don't submit yet");
  const texts = app.texts();
  expect(texts).toContain("Fill in expense report");
  expect(texts).toContain("Tidy up Downloads");
  // The turn ended: its thought and steps fold under one line that counts them. The step the driver couldn't confirm
  // is the agent's to settle, not flagged to the person.
  expect(texts).toContain("Worked for 6s");
  expect(texts).toContain("· 3 steps");
  expect(texts).not.toContain("· 1 unconfirmed");
  expect(texts).not.toContain("Looked at 2 things");
  expect(texts.some((t) => t.includes("not submitted yet"))).toBe(true);
  await app.press("text:Worked for 6s");
  await app.waitFor("text:Looked at 2 things");
  expect(app.texts()).toContain("Click “Date”");
  expect(app.texts()).not.toContain("Unconfirmed");
  expect(app.texts()).toContain("Thought for 4s");
  await app.press("text:Thought for 4s");
  await app.waitFor("text:Fill date, category and amount in that order.");
  await app.press("text:Looked at 2 things");
  await app.waitFor("text:List windows of Expenses");
  // The driver's hint was for the agent: the step has nothing more to open.
  expect(app.texts().some((t) => t.includes("The window did not report a change."))).toBe(false);
});

test("step timings stay beside actions and thoughts have a quieter summary in both themes", async () => {
  const app = await setUp();
  await app.waitFor("text:Worked for 6s");
  await app.press("text:Worked for 6s");
  await app.waitFor("text:Click “Date”");
  for (const theme of ["light", "dark"] as const) {
    await app.setColorScheme(theme);
    const action = app.layout("text:Click “Date”")!;
    const timing = app.layout("text:0.8s")!;
    const gap = timing.x - (action.x + action.width);
    expect(gap >= 0 && gap < timing.width).toBe(true);
    const thought = app.spanStyle("text:Thought for 4s");
    const summary = app.spanStyle("text:Look at the expense form first");
    expect(thought.fontSize < app.spanStyle("text:Click “Date”").fontSize).toBe(true);
    expect(thought.fontWeight > summary.fontWeight && thought.color !== summary.color).toBe(true);
  }
});

test("terminal sessions show a compact footer and preserve a new task draft", async () => {
  const app = await setUp();
  await app.waitFor("text:Started in a terminal · view only");
  expect(app.shows("id:composer")).toBe(false);
  expect(app.shows("label:Send")).toBe(false);
  await app.press("id:more");
  await app.press("id:menu-new-task");
  // The welcome, the composer and the suggestions under it stand together mid-canvas.
  const heading = app.layout("text:What should an agent do?")!;
  const send = app.layout("label:Send")!;
  const chip = app.layout("text:Check whether Bluetooth is on")!;
  const canvas = app.layout("id:canvas")!;
  expect(heading.y < send.y && send.y < chip.y).toBe(true);
  const groupCenter = (heading.y + Math.max(send.y + send.height, chip.y + chip.height)) / 2;
  expect(Math.abs(groupCenter - (canvas.y + canvas.height / 2)) < heading.height * 2).toBe(true);
  // A suggestion fills the composer, which the person then edits.
  await app.press("text:Check whether Bluetooth is on");
  expect(app.value("id:composer")).toBe("Check whether Bluetooth is on");
  await app.type("id:composer", " and Wi-Fi");
  await app.press("text:Fill in expense report");
  await app.waitFor("text:Started in a terminal · view only");
  expect(app.shows("id:model-pick")).toBe(false);
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.waitFor("id:composer");
  expect(app.value("id:composer")).toBe("Check whether Bluetooth is on and Wi-Fi");
  expect(app.enabled("label:Send")).toBe(true);
});

test("watches the agent's window, takes it over and hands it back", async () => {
  held = null;
  const app = await setUp();
  await app.waitFor("id:live-card >> text:Watch");
  expect(app.texts()).toContain("Working");
  await app.press("id:live-card >> text:Watch");
  await app.waitFor("text:Watching Fill in expense report");
  const front = app.requests().find((r) => r.method === "POST" && r.url.endsWith("api/front"));
  expect(JSON.parse(front?.body ?? "{}")).toEqual({ pid: 1, window_id: 2 });
  // The bar over the agent's window holds the same controls as the card.
  expect(app.texts().filter((t) => t === "Take over").length).toBe(2);
  await app.press("id:live-card >> text:Take over");
  await app.waitFor("id:live-card >> text:Resume agent", { timeout: 5000 });
  expect(app.texts()).toContain("You have control");
  expect(app.texts()).toContain("You have control of Expenses · “Expense report”. Claude waits until you press Resume agent.");
  expect(app.texts()).toContain("You have control. Claude waits.");
  await app.press("id:live-card >> text:Resume agent");
  await app.waitFor("id:live-card >> text:Take over", { timeout: 5000 });
  const actions = app.requests().filter((r) => r.url.endsWith("api/control")).map((r) => JSON.parse(r.body ?? "{}").action);
  expect(actions).toEqual(["take", "release"]);
  await app.press("text:Back");
  await app.waitUntil(() => !app.texts().includes("Watching Fill in expense report"));
  // While it lasted, the watch kept the agent's cursor in sight; Back let it go.
  const leases = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("api/watch")).map((r) => JSON.parse(r.body ?? "{}"));
  expect(leases[0]).toEqual({ pid: 1, window_id: 2, seconds: 3 });
  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("api/watch") && JSON.parse(r.body ?? "{}").seconds === 0));
});

test("asks the person who used the agent's window whether they take over, and lets the agent go on", async () => {
  held = null;
  askingUntil = Date.now() + 9000;
  const app = await setUp();
  await app.waitFor("id:ask-continue", { timeout: 5000 });
  expect(app.texts()).toContain("Paused");
  expect(app.texts().some((t) => t.startsWith("Claude paused: you used Expenses · “Expense report”. It goes on in "))).toBe(true);
  // The bar over the window asks the same.
  await app.press("id:live-card >> text:Watch");
  await app.waitFor("text:Claude paused: you used its window");
  expect(app.texts().some((t) => /^It goes on in \d+ s unless you take over$/.test(t))).toBe(true);
  await app.press("id:ask-continue");
  await app.waitFor("text:Working", { timeout: 5000 });
  const sent = app.requests().filter((r) => r.url.endsWith("api/control")).map((r) => JSON.parse(r.body ?? "{}"));
  expect(sent).toEqual([{ ns: "cua-driver-local", pid: 1, window_id: 2, action: "continue" }]);
  await app.waitUntil(() => !app.texts().includes("Claude paused: you used its window"));
});

test("taking over from the question holds the window until the person hands it back", async () => {
  held = null;
  askingUntil = Date.now() + 9000;
  const app = await setUp();
  await app.waitFor("id:ask-take-over", { timeout: 5000 });
  await app.press("id:ask-take-over");
  await app.waitFor("id:live-card >> text:Resume agent", { timeout: 5000 });
  await app.press("id:live-card >> text:Resume agent");
  await app.waitFor("id:live-card >> text:Take over", { timeout: 5000 });
  const sent = app.requests().filter((r) => r.url.endsWith("api/control")).map((r) => JSON.parse(r.body ?? "{}"));
  expect(sent.map((b) => b.action)).toEqual(["take", "release"]);
  expect(sent[0].ns).toBe("cua-driver-local");
});

test("with no terminal session to follow, it opens on a new task and stops asking for a conversation", async () => {
  // As the backend did with no session: every ask answered at once, held or not.
  let asks = 0;
  const app = await open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    modules: { "fs/promises": { readFile: "testtoken\n" }, os: { homedir: "/Users/test" } },
    network: {
      [`GET ${BASE}api/state*`]: () => ({ body: { ...state(), agents: [], selected: null, view: null, cursor: null, control: null, held: [] } }),
      [`GET ${BASE}api/held`]: () => ({ body: { now: NOW, held: [] } }),
      [`GET ${BASE}api/chat*`]: () => {
        asks += 1;
        return { body: { agent: null, next: 0, items: [], live: null, live_sig: "", now: NOW } };
      },
    },
  });
  await app.waitFor("text:What should an agent do?", { timeout: 5000 });
  await app.waitFor("text:New task", { timeout: 1000 });
  // The new task page shows no conversation of the backend's: asking on would only spin.
  const before = asks;
  await app.wait(2500);
  expect(asks - before <= 1).toBe(true);
});

test("follows the busiest session with held asks, and asks a backend that never holds once a second", async () => {
  // A backend from before `shown` answers an ask with no session pinned at once: the app must not loop on it.
  const asks: URL[] = [];
  const app = await setUp((request) => {
    const url = new URL(request.url);
    asks.push(url);
    const since = Number(url.searchParams.get("since"));
    return { body: { agent: "claude-1", next: items.length, items: since === 0 ? items : [], live: null, live_sig: "", now: NOW } };
  });
  await app.waitFor("text:Fill in the train ticket expense form, don't submit yet");
  const before = asks.length;
  await app.wait(3000);
  expect(asks.length - before <= 4).toBe(true);
  // After the first, each ask names the session on show, so a current backend holds it until something changes.
  expect(asks.slice(1).every((u) => u.searchParams.get("shown") === "claude-1")).toBe(true);
  expect(asks[0].searchParams.has("shown")).toBe(false);
});

test("the sidebar hides and shows from its toggle, which stays in reach", async () => {
  const app = await setUp();
  await app.waitFor("text:Terminal sessions", { timeout: 5000 });
  await app.press("id:toggle-sidebar");
  await app.waitUntil(() => !app.texts().includes("Terminal sessions"), { timeout: 2000 });
  // Hidden, its toggle and the ⋯ menu sit in the canvas's header.
  await app.waitFor("id:more", { timeout: 1000 });
  await app.press("id:toggle-sidebar");
  await app.waitFor("text:Terminal sessions", { timeout: 2000 });
});

test("This Mac and the version are in Settings, from the ⋯ menu, not in the window", async () => {
  const app = await setUp();
  await app.waitFor("text:Terminal sessions", { timeout: 5000 });
  expect(app.texts()).not.toContain("This Mac");
  await app.press("id:more");
  await app.press("id:menu-settings");
  await app.waitFor("text:This Mac", { timeout: 2000 });
  await app.waitFor(`text:Deskmate ${manifest.version}`, { timeout: 1000 });
});

/** The app with nothing answering on the backend's port: what it writes, runs, renames and starts. */
async function startsBackend() {
  const written = new Map<string, { size: number; start: number[] }>();
  const ran: unknown[][] = [];
  const renamed: unknown[][] = [];
  const spawned: unknown[][] = [];
  const app = await open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    modules: {
      "fs/promises": {
        readFile: "testtoken\n",
        mkdir: null,
        // A stand-in gets the bytes as an object keyed by their index.
        writeFile: (path: string, data: Record<string, number>) => {
          written.set(path, { size: Object.keys(data).length, start: [data[0], data[1], data[2], data[3]] });
        },
        rename: (...args: unknown[]) => { renamed.push(args); },
      },
      os: { homedir: "/Users/test" },
      process: {
        run: (...args: unknown[]) => {
          ran.push(args);
          return { code: 0, stdout: "", stderr: "" };
        },
        spawn: (...args: unknown[]) => { spawned.push(args); },
      },
    },
    network: { [`GET ${BASE}*`]: { error: "connection refused" } },
  });
  await app.waitUntil(() => spawned.length > 0, { timeout: 5000 });
  return { written, ran, renamed, spawned };
}

const LOG = "/Users/test/Library/Logs/Deskmate/backend.log";

test("with nothing answering, it writes out the backend it ships, makes it executable and starts it", async () => {
  const { written, ran, renamed, spawned } = await startsBackend();
  const program = "/Users/test/Library/Application Support/io.github.zhuconv.deskmate/backend/deskmate-backend";
  // The whole program, under another name first, so a backend still running keeps its file.
  const out = written.get(`${program}.new`);
  expect((out?.size ?? 0) > 100_000).toBe(true);
  expect(out?.start).toEqual([0xcf, 0xfa, 0xed, 0xfe]); // a 64-bit Mac program
  expect(ran.some((args) => args[0] === "/bin/chmod" && JSON.stringify(args[1]) === JSON.stringify(["755", `${program}.new`])))
    .toBe(true);
  expect(renamed).toEqual([[`${program}.new`, program]]);
  expect(spawned[0]).toEqual(["/usr/bin/env", [program, "--log", LOG]]);
});
