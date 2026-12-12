// The agent, model and effort picker on a real window, against dev/fake_acp_agent.mjs and dev/fake_backend.py (47898):
//   DESKMATE_PORT=47898 DESKMATE_FAKE_AGENT=$PWD/dev/fake_acp_agent.mjs \
//     nsh test e2e/picker-live.test.tsx --target macos -v
// Screenshots go to e2e/out/picker-*.png: a new task's picker, its efforts beside a row, a task's picker, dark.
import { open, test } from "nsh/test";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const SHOTS = "e2e/out";
const live = env.DESKMATE_PORT && env.DESKMATE_FAKE_AGENT ? test : test.skip;
const has = (texts: string[], part: string) => texts.some((t) => t.includes(part));

live("the picker for a new task and for a task, light and dark", async () => {
  const app = await open("../App.tsx", { network: "live", width: 1320, height: 860 });
  await app.setColorScheme("light");
  await app.waitFor("text:Fill in expense report", { timeout: 15000 });
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.press("id:model-pick");
  await app.waitFor("id:model-row-fake-lite-2", { timeout: 15000 });
  await app.wait(400);
  await app.screenshot(`${SHOTS}/picker-1-new.png`);
  await app.hover("id:model-row-fake-lite-2");
  await app.waitFor("id:effort-flyout");
  await app.wait(400);
  await app.screenshot(`${SHOTS}/picker-2-efforts.png`);
  await app.press("id:effort-row-low");
  await app.wait(300);
  await app.screenshot(`${SHOTS}/picker-3-picked.png`);

  await app.type("id:composer", "Which model are you on?");
  await app.submit("id:composer");
  await app.waitUntil(() => has(app.texts(), "Running on Fake Lite 2"), { timeout: 15000 });
  await app.press("id:model-pick");
  await app.waitFor("id:model-picker");
  await app.wait(400);
  await app.screenshot(`${SHOTS}/picker-4-task.png`);
  await app.setColorScheme("dark");
  await app.wait(600);
  await app.screenshot(`${SHOTS}/picker-5-dark.png`);
});
