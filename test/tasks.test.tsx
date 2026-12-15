// A task the app starts, against dev/fake_acp_agent.mjs (a scripted ACP agent):
//   DESKMATE_FAKE_AGENT=$PWD/dev/fake_acp_agent.mjs nsh test test/tasks.test.tsx
import { expect, open } from "nsh/test";
import { agentDones, BASE, controls, driver, givenBack, handedBack, has, NOW, setUp, WINDOW, withAgent } from "./fakeBackend";

/** The agent works in the expense form: the toolbar names its window and says it works. */
async function workingIn(app: { waitFor(selector: string, options?: { timeout?: number }): Promise<void> }, timeout = 15000) {
  await app.waitFor("text:Test agent · in Expenses", { timeout });
  await app.waitFor("label:Working", { timeout });
}

/** Opens the last turn's work, folded to one line ("Worked for 3s") once the turn ends. */
async function openWork(app: { texts(): string[]; press(selector: string): Promise<void> }) {
  const head = app.texts().filter((t) => /^(Worked|Thought) for /.test(t)).pop();
  expect(head !== undefined).toBe(true);
  await app.press(`text:${head}`);
}

withAgent("sends a task, shows its thinking and steps, asks before a click, then the answer", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Fill in the date on the expense form");
  await app.submit("id:composer");
  await app.waitFor("text:Test agent asks to click text field “Date”", { timeout: 15000 });
  const asking = app.texts();
  expect(has(asking, "Fill in the date on the expense form")).toBe(true);
  expect(has(asking, "Look at window")).toBe(true);
  expect(has(asking, "Test agent · in Expenses")).toBe(true);
  await app.waitFor("label:Needs approval");
  // The turn goes on while it waits for the person: its work stays open, not "Worked for".
  expect(has(asking, "Worked for")).toBe(false);
  await app.press("text:Allow");
  await app.waitUntil(() => has(app.texts(), "not submitted yet"), { timeout: 15000 });
  // The turn ended: its work folds to one line, which opens it.
  await openWork(app);
  const done = app.texts();
  expect(has(done, "Click text field “Date”")).toBe(true);
  // The driver couldn't confirm the click: the agent's to settle, so the person sees no flag for it.
  expect(has(done, "Unconfirmed")).toBe(false);
  expect(has(done, "unconfirmed")).toBe(false);
  expect(has(done, "Thought for")).toBe(true);
  expect(has(done, "Needs your approval")).toBe(false);
  await app.waitFor("text:2026-12-08");
  const field = app.layout("text:Field")!;
  const value = app.layout("text:2026-12-08")!;
  expect(value.x + value.width - field.x < app.layout("id:transcript")!.width / 2).toBe(true);
  // The agent is done for now: the window it looked at goes back to the driver, which shrinks it to its old frame.
  await app.waitUntil(() => givenBack(app).length === 1, { timeout: 5000 });
  expect(givenBack(app)[0].pid).toBe(4242);
  expect(givenBack(app)[0].window_id).toBe(7);
  // The next turn borrows it again and gives it back again; mid-turn it stays with the agent.
  await app.type("id:composer", "Fill in the amount too");
  await app.submit("id:composer");
  await app.waitFor("text:Test agent asks to click text field “Date”", { timeout: 15000 });
  expect(givenBack(app).length).toBe(1);
  await app.press("text:Allow");
  await app.waitUntil(() => givenBack(app).length === 2, { timeout: 15000 });
  expect(handedBack(app).length).toBe(0);
});

withAgent("goes by its first message until the agent names the conversation, then by that name", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Fill in the date on the expense form, titled");
  await app.submit("id:composer");
  await app.waitFor("label:Tasks >> text:Fill in the date on the expense form, titled", { timeout: 5000 });
  await app.waitFor("label:Tasks >> text:Expense form date", { timeout: 15000 });
  expect(app.shows("label:Tasks >> text:Fill in the date on the expense form, titled")).toBe(false);
  // The message itself stays in the conversation.
  expect(app.shows("id:transcript >> text:Fill in the date on the expense form, titled")).toBe(true);
  await app.waitFor("text:Test agent asks to click text field “Date”", { timeout: 15000 });
  await app.press("text:Deny");
  await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 15000 });
});

withAgent("a drag across the toolbar's title selects it; a double click renames the task", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Fill in the date on the expense form, titled");
  await app.submit("id:composer");
  await app.waitFor("label:Tasks >> text:Expense form date", { timeout: 15000 });
  // The title takes presses going down only (onPressDown), which `press` does not find: a click is a drag that
  // stays put. A drag selects: no name field. A click alone renames nothing; a second one at once is a double click.
  const click = () => app.drag("id:task-title", { x: 0 }, { hold: 0 });
  await app.drag("id:task-title", { x: 60 });
  expect(app.shows("id:rename-task")).toBe(false);
  await app.wait(1000);
  await click();
  expect(app.shows("id:rename-task")).toBe(false);
  await click();
  await app.waitFor("id:rename-task");
  await app.type("id:rename-task", " (renamed)");
  await app.submit("id:rename-task");
  await app.waitUntil(() => app.texts().some((t) => t.endsWith("(renamed)")), { timeout: 5000 });
  expect(app.shows("id:rename-task")).toBe(false);
  await app.waitFor("text:Test agent asks to click text field “Date”", { timeout: 15000 });
  await app.press("text:Deny");
  await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 15000 });
});

withAgent("asks before a step that can't be undone, with the agent's own answers; Skip passes on it", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Send Alex the expense report");
  await app.submit("id:composer");
  await app.waitFor("id:approval >> text:Test agent asks: Send “The expense report is attached” to Alex in Messages?",
    { timeout: 15000 });
  expect(app.shows("label:Needs approval")).toBe(true);
  expect(app.shows("id:approval >> text:Send")).toBe(true);
  await app.press("id:approval >> text:Don't send");
  await app.waitFor("text:You answered Don't send.", { timeout: 15000 });
  expect(app.shows("id:approval")).toBe(false);
  await app.type("id:composer", "Send it after all");
  await app.submit("id:composer");
  await app.waitFor("id:approval >> text:Skip", { timeout: 15000 });
  await app.press("id:approval >> text:Skip");
  await app.waitFor("text:You skipped the question, so I sent nothing.", { timeout: 15000 });
});

withAgent("drops a question the agent takes back unanswered", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Ask me and withdraw");
  await app.submit("id:composer");
  await app.waitFor("id:approval >> text:Test agent asks: Tea or coffee?", { timeout: 15000 });
  await app.waitFor("text:Nobody answered, so I left it.", { timeout: 15000 });
  expect(app.shows("id:approval")).toBe(false);
  expect(app.shows("label:Needs approval")).toBe(false);
});

withAgent("queues a message while the agent works, and stops a turn", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Slowly fill in the expense form");
  await app.submit("id:composer");
  await app.waitFor("label:Stop", { timeout: 15000 });
  await app.type("id:composer", "Tell me when it's done");
  await app.submit("id:composer");
  await app.waitFor("text:Queued until this turn ends", { timeout: 5000 });
  await app.press("label:Stop");
  await app.waitUntil(() => has(app.texts(), "Stopped"), { timeout: 15000 });
  expect(has(app.texts(), "Queued until this turn ends")).toBe(false);
  expect(app.shows("label:Stop")).toBe(false);
});

withAgent("says so when the agent exits mid-turn", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "exit");
  await app.submit("id:composer");
  await app.waitUntil(() => has(app.texts(), "exited"), { timeout: 15000 });
  expect(has(app.texts(), "Failed")).toBe(true);
  expect(has(app.texts(), "asked to exit")).toBe(true);
});

withAgent("says what to do when the agent's window can't come forward, in the backend's words", async () => {
  const app = await setUp();
  const hidden = "Expenses's window is hidden. Click Expenses in the Dock to show it, then try again.";
  driver.refusesFront = hidden;
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Slowly fill in the expense form");
  await app.submit("id:composer");
  await workingIn(app);
  await app.press("id:live-card >> text:Watch");
  await app.waitFor(`text:${hidden}`, { timeout: 5000 });
  expect(has(app.texts(), "Couldn't bring the window forward")).toBe(false);
  await app.press("label:Stop");
  await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 15000 });
});

withAgent("takes the window over mid-turn, then a message hands it back", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Slowly fill in the expense form");
  await app.submit("id:composer");
  await workingIn(app);
  await app.press("id:live-card >> text:Watch");
  await app.waitFor("text:Watching Slowly fill in the expense form", { timeout: 5000 });
  await app.press("id:live-card >> text:Take over");
  await app.waitFor("id:live-card >> text:Resume agent", { timeout: 5000 });
  expect(has(app.texts(), "You took over. Test agent waits until you press Resume agent.")).toBe(true);
  expect(app.shows("label:You have control")).toBe(true);
  // The turn stops where it was, without a second "Stopped".
  await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 15000 });
  expect(has(app.texts(), "Stopped")).toBe(false);
  // The person holds the window now: it stays the size it is, for what they do in it.
  expect(givenBack(app).length).toBe(0);
  await app.rightClick("label:Tasks >> text:Slowly fill in the expense form");
  expect(app.menu()?.find((item) => item.label === "Archive")?.disabled).toBe(true);
  await app.closeMenu();
  await app.type("id:composer", "I filled in the date myself");
  await app.submit("id:composer");
  await app.waitFor("text:You handed the window back to Test agent.", { timeout: 5000 });
  expect(has(app.texts(), "I filled in the date myself")).toBe(true);
  // It works again: the fake agent asks before its click.
  await app.waitFor("text:Test agent asks to click text field “Date”", { timeout: 15000 });
  expect(givenBack(app).length).toBe(0);
  // Handing it back asked the driver to enlarge it again if the person moved or resized it.
  expect(handedBack(app).length).toBe(1);
  expect(handedBack(app)[0].window_id).toBe(7);
  // The driver held the window for the person meanwhile, so no call of the agent's acted on it.
  expect(controls(app)).toEqual([
    { pid: 4242, window_id: 7, action: "take" },
    { pid: 4242, window_id: 7, action: "release" },
  ]);
  await app.press("text:Deny");
  await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 15000 });
  // Back with the agent, whose turn ended: now the window goes back.
  await app.waitUntil(() => givenBack(app).length === 1, { timeout: 5000 });
  // Stopped: the card and the bar say so, and the card only offers the window.
  await app.waitFor("id:live-card >> text:Show window", { timeout: 5000 });
  expect(app.shows("label:Done")).toBe(true);
  expect(has(app.texts(), "Test agent isn't working now. This is the window it last used.")).toBe(true);
  await app.press("text:Back");
  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("api/watch") && JSON.parse(r.body ?? "{}").seconds === 0));
});

withAgent("lists the task once: not again under Terminal sessions, where the backend sees its agent too", async () => {
  const agent = (id: string, label: string) =>
    ({ id, label, color: "#34d399", agent: id.slice(0, id.indexOf("-")), busy: NOW - 5, tapped: false, ended: null, window: null });
  const app = await open("../App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    modules: { "fs/promises": { readFile: "testtoken\n" } },
    network: {
      // The fake agent's conversation is "fake-session"; the backend names it "<agent>-<session id>".
      [`GET ${BASE}api/state*`]: () => ({ body: { now: NOW, selected: null, view: null, cursor: null, control: null,
        agents: [agent("test-fake-session", "Test · the task again"), agent("claude-elsewhere", "Claude · Tidy up Downloads"),
          // The driver's own list has the session the fake agent named in its calls.
          agent("feed-deskmate-driver-7", "Agent · expense-form")] } }),
      [`GET ${BASE}api/chat*`]: { body: { agent: null, items: [], next: 0, live: null, live_sig: "", now: NOW }, delay: 8000 },
      [`GET ${BASE}api/window*`]: { body: { window: WINDOW, error: null } },
    },
  });
  await app.waitFor("text:Tidy up Downloads", { timeout: 5000 });
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Fill in the date on the expense form");
  await app.submit("id:composer");
  await app.waitFor("text:Test agent asks to click text field “Date”", { timeout: 15000 });
  const texts = app.texts();
  expect(has(texts, "Tidy up Downloads")).toBe(true);
  expect(has(texts, "the task again")).toBe(false);
  expect(has(texts, "Agent · expense-form")).toBe(false);
  await app.press("text:Deny");
  // Neither copy should come back when the task leaves the main list.
  await app.waitFor("label:Done", { timeout: 15000 });
  await app.rightClick("label:Tasks >> text:Fill in the date on the expense form");
  await app.chooseMenuItem("Archive");
  expect(has(app.texts(), "the task again")).toBe(false);
  expect(has(app.texts(), "Agent · expense-form")).toBe(false);
});

withAgent("shows the watch bar whenever the agent's window is in front, however it got there, and only then", async () => {
  // The person brings windows forward themselves (Dock, Cmd-Tab, a click): the test moves the front window.
  const front = { seq: 1, pid: 1, window_id: 1, bounds: null as unknown };
  const app = await open("../App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    modules: { "fs/promises": { readFile: "testtoken\n" } },
    network: {
      [`GET ${BASE}api/state*`]: () => ({ body: { now: NOW, agents: [], selected: null, view: null, cursor: null, control: null } }),
      [`GET ${BASE}api/chat*`]: { body: { agent: null, items: [], next: 0, live: null, live_sig: "", now: NOW }, delay: 8000 },
      [`GET ${BASE}api/window*`]: { body: { window: WINDOW, error: null } },
      [`GET ${BASE}api/front*`]: (request) => {
        const after = Number(/after=(-?\d+)/.exec(request.url)?.[1] ?? -1);
        return after === front.seq ? { body: { ...front }, delay: 500 } : { body: { ...front } };
      },
      [`POST ${BASE}api/watch`]: { body: { ok: true, daemons: [] } },
    },
  });
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Slowly fill in the expense form");
  await app.submit("id:composer");
  await workingIn(app);
  expect(has(app.texts(), "Watching Slowly fill in the expense form")).toBe(false);
  const leases = (seconds: number) =>
    app.requests().filter((r) => r.url.endsWith("api/watch") && JSON.parse(r.body ?? "{}").seconds === seconds).length;

  Object.assign(front, { seq: 2, pid: WINDOW.pid, window_id: WINDOW.window_id, bounds: WINDOW.bounds });
  await app.waitFor("text:Watching Slowly fill in the expense form", { timeout: 5000 });
  await app.waitUntil(() => leases(3) > 0, { timeout: 5000 });

  Object.assign(front, { seq: 3, pid: 1, window_id: 1, bounds: null });
  await app.waitUntil(() => !has(app.texts(), "Watching Slowly fill in the expense form"), { timeout: 5000 });
  await app.waitUntil(() => leases(0) > 0, { timeout: 5000 });
  await app.press("label:Stop");
});

withAgent("asks the person who used the agent's window, and lets the agent go on or takes over", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Slowly fill in the expense form");
  await app.submit("id:composer");
  await workingIn(app);
  // The person pressed in the agent's window: the driver pauses the agent and the app asks.
  driver.asking = true;
  await app.waitFor("id:ask-continue", { timeout: 5000 });
  expect(has(app.texts(), "Test agent paused: you used Expenses. It goes on in ")).toBe(true);
  await app.press("id:ask-continue");
  await workingIn(app, 5000);
  expect(controls(app)).toEqual([{ ns: "deskmate-driver", pid: 4242, window_id: 7, action: "continue" }]);
  // Again, and this time they take over: the turn stops and the driver holds the window for them.
  driver.asking = true;
  await app.waitFor("id:ask-take-over", { timeout: 5000 });
  await app.press("id:ask-take-over");
  await app.waitFor("id:live-card >> text:Resume agent", { timeout: 5000 });
  expect(has(app.texts(), "You took over. Test agent waits until you press Resume agent.")).toBe(true);
  expect(controls(app).slice(1)).toEqual([{ pid: 4242, window_id: 7, action: "take" }]);
});

withAgent("asks the person before the agent works in front of an app, and tells the agent their answer", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Slowly fill in the expense form");
  await app.submit("id:composer");
  await workingIn(app);
  // The driver refused the agent's click in front, so it handed the window off to ask.
  driver.handedOff = { reason: "foreground", message: "Bring Expenses to the front to read the total" };
  await app.waitFor("id:foreground-allow", { timeout: 5000 });
  expect(has(app.texts(), "Test agent asks to work in front of Expenses, which moves your pointer or brings the window "
    + "forward: “Bring Expenses to the front to read the total”")).toBe(true);
  await app.press("id:foreground-allow");
  await app.waitUntil(() => controls(app).some((c) => c.action === "allow_foreground"), { timeout: 5000 });
  expect(controls(app)).toEqual([{ ns: "deskmate-driver", pid: 4242, window_id: 7, action: "allow_foreground" }]);
  await app.waitFor("text:You let Test agent work in front of the window this turn.", { timeout: 5000 });
  // A hand-off for a step of the person's own: they hand the window back when done.
  driver.handedOff = { reason: "sign_in", message: "Sign in to Expenses" };
  await app.waitFor("id:hand-off-done", { timeout: 5000 });
  expect(has(app.texts(), "Test agent handed you Expenses: “Sign in to Expenses”")).toBe(true);
  await app.press("id:hand-off-done");
  await app.waitUntil(() => controls(app).length === 2, { timeout: 5000 });
  expect(controls(app)[1]).toEqual({ ns: "deskmate-driver", pid: 4242, window_id: 7, action: "release" });
});

withAgent("learns the window of an agent that works through scripts from the driver, by the task's tag", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Run a script on the expense form");
  await app.submit("id:composer");
  // Its script names no window, so nothing to give back by window; the app ends the turn by the task's tag.
  await app.waitUntil(() => agentDones(app).length === 1, { timeout: 15000 });
  expect(givenBack(app).length).toBe(0);
  const tag = agentDones(app)[0];
  expect(tag.startsWith("deskmate-")).toBe(true);
  // The next turn: the driver saw the task's agent work in the expense form, under that tag.
  driver.agents = [{ ns: "deskmate-driver", tag, pid: WINDOW.pid, window_id: WINDOW.window_id, idle_ms: 40 },
    { ns: "deskmate-driver", tag: "deskmate-another-task", pid: 99, window_id: 9, idle_ms: 10 }];
  await app.type("id:composer", "Run a script on the expense form, slowly");
  await app.submit("id:composer");
  await workingIn(app);
  // The person presses in it: the app asks, as for any agent's window.
  driver.asking = true;
  await app.waitFor("id:ask-continue", { timeout: 5000 });
  await app.press("id:ask-continue");
  expect(controls(app)).toEqual([{ ns: "deskmate-driver", pid: 4242, window_id: 7, action: "continue" }]);
  await app.waitUntil(() => agentDones(app).length === 2, { timeout: 20000 });
  expect(agentDones(app)[1]).toBe(tag);
});
