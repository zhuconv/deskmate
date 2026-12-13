// Tasks on a real window, against dev/fake_acp_agent.mjs and dev/fake_backend.py (47898):
//   DESKMATE_PORT=47898 DESKMATE_FAKE_AGENT=$PWD/dev/fake_acp_agent.mjs \
//     nsh test e2e/tasks-live.test.tsx --target macos --trace -v
// Screenshots go to e2e/out/tasks-*.png; console lines mark the phases the trace's timings split on.
import { open, test } from "nsh/test";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const SHOTS = "e2e/out";
const live = env.DESKMATE_PORT && env.DESKMATE_FAKE_AGENT ? test : test.skip;
const has = (texts: string[], part: string) => texts.some((t) => t.includes(part));

live("a task from start to answer, a stress run, a queue, dark", async () => {
  const app = await open("../App.tsx", { network: "live", width: 1320, height: 860 });
  await app.waitFor("text:Fill in expense report", { timeout: 15000 });
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.wait(600);
  await app.screenshot(`${SHOTS}/tasks-1-new.png`);

  console.log("phase: task");
  await app.type("id:composer", "Fill in the date on the expense form, don't submit yet");
  await app.submit("id:composer");
  await app.waitFor("text:Allow", { timeout: 15000 });
  await app.wait(400);
  await app.screenshot(`${SHOTS}/tasks-2-approval.png`);
  await app.press("text:Allow");
  await app.waitUntil(() => has(app.texts(), "not submitted yet") && !app.shows("label:Stop"), { timeout: 15000 });
  await app.wait(400);
  await app.screenshot(`${SHOTS}/tasks-3-answered.png`);

  console.log("phase: stress");
  const t0 = Date.now();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Stress: stream lots of text and steps at once");
  await app.submit("id:composer");
  await app.waitFor("label:Stop", { timeout: 15000 });
  await app.wait(3000);
  await app.screenshot(`${SHOTS}/tasks-4a-streaming.png`);
  await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 120000 });
  console.log(`stress: 4000 chunks and 300 steps drawn in ${Date.now() - t0} ms`);
  await app.wait(400);
  await app.screenshot(`${SHOTS}/tasks-4-stress.png`);
  console.log("phase: stress scroll");
  for (let i = 0; i < 10; i++) await app.scroll("id:transcript", -700);
  for (let i = 0; i < 10; i++) await app.scroll("id:transcript", 700);

  console.log("phase: queue");
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Slowly finish the expense form");
  await app.submit("id:composer");
  await app.waitFor("label:Stop", { timeout: 15000 });
  await app.type("id:composer", "Send me a screenshot when it's done");
  await app.submit("id:composer");
  await app.waitFor("text:Queued until this turn ends", { timeout: 5000 });
  await app.wait(1500);
  await app.screenshot(`${SHOTS}/tasks-5-queued.png`);
  await app.press("label:Stop");
  await app.waitUntil(() => has(app.texts(), "Stopped"), { timeout: 15000 });

  console.log("phase: dark");
  await app.setColorScheme("dark");
  // The sidebar shows the task's title: its first 48 characters, with macOS's typographic apostrophe.
  const first = app.texts().find((t) => t.startsWith("Fill in the date on the expense form"));
  await app.press(`text:${first}`);
  await app.wait(800);
  await app.screenshot(`${SHOTS}/tasks-6-dark.png`);
}, 240000);
