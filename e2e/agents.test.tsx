// The real agents through ACP, each a short model call:
//   DESKMATE_E2E=claude,agy,codex nsh test e2e/agents.test.tsx                 a question with no tools
//   DESKMATE_E2E=claude-tool,claude-shim,codex-driver nsh test e2e/agents.test.tsx   (needs CuaDriverLocal.app, see src/acp/agents.ts)
//                                                                                    the patched cua-driver, read-only
import { expect, open, test } from "nsh/test";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const wanted = (env.DESKMATE_E2E ?? "").split(",");
const BASE = "http://127.0.0.1:47811/testtoken/";
const QUESTION = "Don't use any tools. Answer in one sentence: what is 1 plus 1?";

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
    if (kind !== "claude") await app.press(`text:${label}`);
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
  });
}

// One read-only cua-driver call through the driver the app hands Claude (CuaDriverLocal.app when it is ready).
// If Claude asks first, the test refuses: it never approves a real agent's request.
(wanted.includes("claude-tool") ? test : test.skip)("Claude calls cua-driver through ACP and the step shows", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Call the cua-driver get_screen_size tool once, then tell me the screen size in one sentence. Don't call any other tool.");
  await app.submit("id:composer");
  await app.waitFor("label:Stop", { timeout: 10000 });
  await app.waitUntil(() => app.shows("text:Deny") || !app.shows("label:Stop"), { timeout: 180000 });
  if (app.shows("text:Deny")) {
    console.log(`Claude asked: ${app.texts().filter((t) => t.startsWith("Needs your approval")).join(" | ")}; refusing`);
    await app.press("text:Deny");
    await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 120000 });
  }
  // Reads fold into one row ("Looked at 2 things" with Claude's ToolSearch): open it.
  const fold = app.texts().find((t) => /^Looked at \d+ things$/.test(t)); // `text:` matches whole texts
  if (fold && !app.shows("text:Read screen size")) {
    await app.press(`text:${fold}`);
    await app.waitFor("text:Read screen size", { timeout: 3000 });
  }
  const texts = app.texts();
  console.log(`Claude tool screen: ${texts.join(" | ")}`);
  expect(texts.some((t) => t.includes("Read screen size"))).toBe(true);
  expect(texts.some((t) => t.includes("Error:") || t.includes("Couldn't start"))).toBe(false);
});

/** Runs one task to the end, refusing any approval it asks for; returns what the screen says. */
async function runTask(app: Awaited<ReturnType<typeof setUp>>, label: string, text: string): Promise<string[]> {
  await app.press("id:more");
  await app.press("id:menu-new-task");
  if (label !== "Claude") await app.press(`text:${label}`);
  await app.type("id:composer", text);
  await app.submit("id:composer");
  await app.waitFor("label:Stop", { timeout: 10000 });
  for (;;) {
    await app.waitUntil(() => app.shows("text:Deny") || !app.shows("label:Stop"), { timeout: 180000 });
    if (!app.shows("text:Deny")) break;
    console.log(`${label} asked: ${app.texts().filter((t) => t.startsWith("Needs your approval")).join(" | ")}; refusing`);
    await app.press("text:Deny");
  }
  const fold = app.texts().find((t) => /^Looked at \d+ things$/.test(t));
  if (fold) {
    await app.press(`text:${fold}`);
    await app.wait(300);
  }
  return app.texts();
}

// The cua-driver on Claude's PATH is the app's: the skill's shell route reaches the patched driver too.
(wanted.includes("claude-shim") ? test : test.skip)("Claude's shell finds the app's cua-driver", async () => {
  const app = await setUp();
  const texts = await runTask(app, "Claude", "Run this command with Bash: command -v cua-driver && cua-driver --version . Paste its output exactly and do nothing else.");
  console.log(`Claude shim screen: ${texts.join(" | ")}`);
  expect(texts.some((t) => t.includes("io.github.zhuconv.deskmate/bin/cua-driver"))).toBe(true);
  expect(texts.some((t) => t.includes("0.73.7"))).toBe(true);
});

// Codex gets the patched driver in place of its config.toml entry: health_report's first line names the version
// (the patched build is 0.73.7, the installed CuaDriver.app 0.73.3).
(wanted.includes("codex-driver") ? test : test.skip)("Codex calls the patched cua-driver through ACP", async () => {
  const app = await setUp();
  const texts = await runTask(app, "Codex", "Call the cua-driver health_report tool once, then tell me the first line of its result exactly. Don't call any other tool or run commands.");
  console.log(`Codex driver screen: ${texts.join(" | ")}`);
  expect(texts.some((t) => t.includes("0.73.7"))).toBe(true);
});
