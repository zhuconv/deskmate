// The real agents through ACP, each a short model call:
//   DESKMATE_E2E=claude,agy,codex nsh test e2e/agents.test.tsx                 a question with no tools
//   DESKMATE_E2E=claude-ask nsh test e2e/agents.test.tsx                        Claude asks with AskUserQuestion; the test answers
//   DESKMATE_E2E=codex-ask,agy-ask nsh test e2e/agents.test.tsx                 Codex and agy ask with their own tools; the test answers
//   DESKMATE_E2E=claude-tool,claude-shim,codex-driver nsh test e2e/agents.test.tsx   (needs DeskmateDriver.app, see src/acp/agents.ts)
//                                                                                    Deskmate Driver, read-only
import { expect, open, test } from "nsh/test";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const wanted = (env.DESKMATE_E2E ?? "").split(",");
const BASE = "http://127.0.0.1:47811/testtoken/";
const QUESTION = "Don't use any tools. Answer in one sentence: what is 1 plus 1?";
/** A real agent's test, whose thinking alone can take half a minute (Claude at its default effort): the waits inside
 * it have their own limits, up to three minutes, which nsh's default 30 s per test would cut short. */
const REAL_AGENT_MS = 240_000;
/** The version DeskmateDriver.app reports (`deskmate-driver --version`): the upstream release the fork last merged. */
const DRIVER_VERSION = env.DESKMATE_DRIVER_VERSION ?? "0.75.4";

/** A new task's agent is picked in the model picker, by its family: GPT is Codex's, Gemini agy's. Enter takes the
 * family's first model, or the agent itself while its models are still being read. */
async function pickAgent(app: Awaited<ReturnType<typeof setUp>>, label: string) {
  if (label === "Claude") return;
  await app.press("id:model-pick");
  await app.press(`text:${label === "Codex" ? "GPT" : "Gemini"}`);
  await app.submit("id:model-search");
}

/** Opens what a finished turn folds: its work ("Worked for 9s"), then the reads in it ("Looked at 2 things"). */
async function openFolds(app: Awaited<ReturnType<typeof setUp>>) {
  const head = app.texts().filter((t) => /^(Worked|Thought) for /.test(t)).pop(); // `text:` matches whole texts
  if (head) {
    await app.press(`text:${head}`);
    await app.wait(300);
  }
  const fold = app.texts().find((t) => /^Looked at \d+ things$/.test(t));
  if (fold) {
    await app.press(`text:${fold}`);
    await app.wait(300);
  }
}

/** What an agent asked the person, as the approval sheet says it ("Claude asks to click …"). */
const asked = (texts: string[]) => texts.filter((t) => t.includes(" asks to ")).join(" | ");

function setUp() {
  return open("../App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    modules: { "fs/promises": { readFile: "testtoken\n" } },
    network: {
      [`GET ${BASE}api/state*`]: () => ({ body: { now: 0, agents: [], selected: null, view: null, cursor: null, control: null } }),
      [`GET ${BASE}api/chat*`]: { body: { agent: null, items: [], next: 0, live: null, live_sig: "", now: 0 }, delay: 8000 },
    },
  });
}

for (const [kind, label] of [["claude", "Claude"], ["agy", "agy"], ["codex", "Codex"]] as const) {
  (wanted.includes(kind) ? test : test.skip)(`${label} starts through ACP, thinks and answers`, async () => {
    const app = await setUp();
    await app.press("id:more");
    await app.press("id:menu-new-task");
    await pickAgent(app, label);
    const t0 = Date.now();
    await app.type("id:composer", QUESTION);
    await app.submit("id:composer");
    await app.waitFor("label:Stop", { timeout: 10000 });
    let firstWords = 0;
    await app.waitUntil(() => {
      if (!firstWords && app.texts().some((t) => /Thought for|Thinking|2/.test(t) && !t.includes(QUESTION))) firstWords = Date.now() - t0;
      return !app.shows("label:Stop");
    }, { timeout: 180000 });
    const texts = app.texts();
    console.log(`${label}: first output after ${firstWords} ms, done after ${Date.now() - t0} ms`);
    console.log(`${label} screen: ${texts.join(" | ")}`);
    expect(texts.some((t) => t.includes("Error:") || t.includes("Couldn't start"))).toBe(false);
    expect(texts.some((t) => /\b2\b|two/i.test(t) && !t.includes(QUESTION))).toBe(true);
    // claude-agent-acp sends the title Claude Code gives the session: the task goes by it, not by the question.
    // The others keep the question unless their adapter names the session too.
    const named = () => !app.shows(`label:Tasks >> text:${QUESTION}`);
    if (kind === "claude") await app.waitUntil(named, { timeout: 30000 });
    console.log(`${label} task name: ${named() ? "the agent's own" : "the question"}`);
  }, REAL_AGENT_MS);
}

// Claude's own AskUserQuestion, which it uses before a step that can't be undone: the adapter sends it as a form, the
// app shows the question with Claude's answers, and the pick goes back. A harmless question; no app is touched.
(wanted.includes("claude-ask") ? test : test.skip)("Claude asks through AskUserQuestion and the app shows it", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Don't use any deskmate-driver or cua-driver tools. Use AskUserQuestion once to ask me "
    + "whether I want tea or coffee, with exactly those two options, then tell me in one sentence what I answered.");
  await app.submit("id:composer");
  await app.waitUntil(() => app.shows("id:approval") || !app.shows("label:Stop"), { timeout: 120000 });
  const asked = app.texts().filter((t) => t.startsWith("Claude asks"));
  console.log(`Claude asked: ${asked.join(" | ") || "nothing"}; screen: ${app.texts().join(" | ")}`);
  const coffee = app.texts().find((t) => /^coffee\b/i.test(t));
  expect(coffee !== undefined).toBe(true);
  await app.press(`id:approval >> text:${coffee}`);
  await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 120000 });
  const after = app.texts();
  console.log(`Claude then: ${after.slice(-3).join(" | ")}`);
  expect(after.some((t) => /coffee/i.test(t) && !/tea or coffee/i.test(t) && !t.startsWith("Claude asks"))).toBe(true);
}, REAL_AGENT_MS);

// Codex and agy ask with question tools of their own, which their adapters send as forms: the sheet shows the question
// itself (their forms put it in the field's title, not in the message), and the answer reaches the agent.
for (const [key, label] of [["codex-ask", "Codex"], ["agy-ask", "agy"]] as const) {
  (wanted.includes(key) ? test : test.skip)(`${label} asks with its own question tool and the app shows it`, async () => {
    const app = await setUp();
    await app.press("id:more");
    await app.press("id:menu-new-task");
    await pickAgent(app, label);
    await app.type("id:composer", "Don't use any deskmate-driver or cua-driver tools. With your tool for asking the user a "
      + "question, ask me once whether I want tea or coffee, with exactly those two options, and wait for my answer. Then "
      + "tell me in one sentence what I answered.");
    await app.submit("id:composer");
    await app.waitUntil(() => app.shows("id:approval") || !app.shows("label:Stop"), { timeout: 180000 });
    const question = app.texts().filter((t) => t.startsWith(`${label} asks`));
    console.log(`${label} asked: ${question.join(" | ") || "nothing"}; screen: ${app.texts().join(" | ")}`);
    expect(question.some((t) => /tea/i.test(t) && /coffee/i.test(t))).toBe(true);
    const coffee = app.texts().find((t) => /^coffee\b/i.test(t));
    expect(coffee !== undefined).toBe(true);
    await app.press(`id:approval >> text:${coffee}`);
    await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 180000 });
    const after = app.texts();
    console.log(`${label} then: ${after.slice(-3).join(" | ")}`);
    expect(after.some((t) => /coffee/i.test(t) && !/tea or coffee/i.test(t) && !t.startsWith(`${label} asks`))).toBe(true);
  }, REAL_AGENT_MS);
}

// One read-only driver call through the driver the app hands Claude (DeskmateDriver.app when it is ready).
// If Claude asks first, the test refuses: it never approves a real agent's request.
(wanted.includes("claude-tool") ? test : test.skip)("Claude calls Deskmate Driver through ACP and the step shows", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Call the deskmate-driver get_screen_size tool once, then tell me the screen size in one sentence. Don't call any other tool.");
  await app.submit("id:composer");
  await app.waitFor("label:Stop", { timeout: 10000 });
  await app.waitUntil(() => app.shows("text:Deny") || !app.shows("label:Stop"), { timeout: 180000 });
  if (app.shows("text:Deny")) {
    console.log(`Claude asked: ${asked(app.texts())}; refusing`);
    await app.press("text:Deny");
    await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 120000 });
  }
  // The turn's work folds to one line, and reads to one row inside it ("Looked at 2 things" with Claude's ToolSearch).
  await openFolds(app);
  const texts = app.texts();
  console.log(`Claude tool screen: ${texts.join(" | ")}`);
  expect(texts.some((t) => t.includes("Read screen size"))).toBe(true);
  expect(texts.some((t) => t.includes("Error:") || t.includes("Couldn't start"))).toBe(false);
}, REAL_AGENT_MS);

/** Runs one task to the end, refusing any approval it asks for; returns what the screen says. */
async function runTask(app: Awaited<ReturnType<typeof setUp>>, label: string, text: string): Promise<string[]> {
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await pickAgent(app, label);
  await app.type("id:composer", text);
  await app.submit("id:composer");
  await app.waitFor("label:Stop", { timeout: 10000 });
  for (;;) {
    await app.waitUntil(() => app.shows("text:Deny") || !app.shows("label:Stop"), { timeout: 180000 });
    if (!app.shows("text:Deny")) break;
    console.log(`${label} asked: ${asked(app.texts())}; refusing`);
    await app.press("text:Deny");
  }
  await openFolds(app);
  return app.texts();
}

// The deskmate-driver Claude's shell finds is the app's: the app puts its own first on the agent's PATH, but a shell
// profile that puts ~/.local/bin first wins over it (the same driver: the driver's install links
// ~/.local/bin/deskmate-driver to DeskmateDriver.app).
(wanted.includes("claude-shim") ? test : test.skip)("Claude's shell finds Deskmate Driver", async () => {
  const app = await setUp();
  const texts = await runTask(app, "Claude", 'Run this command with Bash: readlink -f "$(command -v deskmate-driver)" && deskmate-driver --version . Paste its output exactly and do nothing else.');
  console.log(`Claude shim screen: ${texts.join(" | ")}`);
  expect(texts.some((t) => t.includes("io.github.zhuconv.deskmate/bin/deskmate-driver") || t.includes("DeskmateDriver.app/Contents/MacOS/deskmate-driver"))).toBe(true);
  expect(texts.some((t) => t.includes(DRIVER_VERSION))).toBe(true);
}, REAL_AGENT_MS);

// Codex gets Deskmate Driver in place of its config.toml entry of that name: health_report's first line names the
// version.
(wanted.includes("codex-driver") ? test : test.skip)("Codex calls Deskmate Driver through ACP", async () => {
  const app = await setUp();
  const texts = await runTask(app, "Codex", "Call the deskmate-driver health_report tool once, then tell me the first line of its result exactly. Don't call any other tool or run commands.");
  console.log(`Codex driver screen: ${texts.join(" | ")}`);
  expect(texts.some((t) => t.includes(DRIVER_VERSION))).toBe(true);
}, REAL_AGENT_MS);
