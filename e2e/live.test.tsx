// On a real window, against dev/fake_backend.py (DESKMATE_PORT=47898):
//   DESKMATE_PORT=47898 nsh test e2e/live.test.tsx --target macos --trace -v
// It saves screenshots to e2e/out: the chat, a long scroll, then Watch with its bar, Take over and Resume agent.
// The fake backend's Watch brings no real window forward, so the bar floats under where the agent's window would be.
import { open, test } from "nsh/test";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
// The test sees only the env names nsh.json grants, so the pictures go to a fixed folder.
const SHOTS = "e2e/out";
// Only with a backend to talk to: a plain `nsh test` skips it.
const live = env.DESKMATE_PORT ? test : test.skip;

live("chat, a long scroll, then Watch, Take over and Resume agent", async () => {
  const app = await open("../App.tsx", { network: "live", width: 1320, height: 860 });
  // Light first, as OpenBitFun's own pictures; dark at the end.
  await app.setColorScheme("light");
  await app.waitFor("text:Fill in expense report", { timeout: 15000 });
  await app.wait(2500);
  await app.screenshot(`${SHOTS}/1-chat.png`);

  // Up through a few hundred rows and back down, as a person flicks through the history.
  const t0 = Date.now();
  for (let i = 0; i < 24; i++) await app.scroll("id:transcript", -700);
  const up = Date.now() - t0;
  await app.screenshot(`${SHOTS}/2-chat-scrolled.png`);
  const t1 = Date.now();
  for (let i = 0; i < 24; i++) await app.scroll("id:transcript", 700);
  console.log(`scroll: 24 steps up in ${up} ms, 24 down in ${Date.now() - t1} ms`);

  await app.waitFor("id:live-card >> text:Watch", { timeout: 10000 });
  await app.press("id:live-card >> text:Watch");
  await app.waitFor("text:Watching Fill in expense report", { timeout: 5000 });
  await app.wait(1500);
  await app.window("watch-bar").screenshot(`${SHOTS}/3-watch-bar.png`);
  console.log(`watch bar: ${JSON.stringify(app.window("watch-bar").state()?.bounds)}`);

  // Take over is offered while the agent works. The fake one rests 0.2–0.6 s between steps, and a press takes up to
  // about 0.75 s here, so the button can go between the wait and the press: then wait for the next step and press again.
  for (let tries = 1; ; tries++) {
    await app.waitFor("id:live-card >> text:Take over", { timeout: 15000 });
    try {
      await app.press("id:live-card >> text:Take over");
      break;
    } catch (error) {
      if (tries >= 5) throw error;
    }
  }
  await app.waitFor("id:live-card >> text:Resume agent", { timeout: 5000 });
  await app.wait(800);
  await app.screenshot(`${SHOTS}/4-taken-over.png`);
  await app.window("watch-bar").screenshot(`${SHOTS}/4-watch-bar-held.png`);
  await app.press("id:live-card >> text:Resume agent");
  await app.waitFor("id:live-card >> text:Take over", { timeout: 5000 });
  await app.setColorScheme("dark");
  await app.wait(1200);
  await app.screenshot(`${SHOTS}/5-chat-dark.png`);
  await app.window("watch-bar").screenshot(`${SHOTS}/5-watch-bar-dark.png`);
  await app.press("text:Back");
  await app.waitUntil(() => !app.texts().includes("Watching Fill in expense report"), { timeout: 5000 });
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.wait(600);
  await app.screenshot(`${SHOTS}/6-new-task-dark.png`);
  await app.setColorScheme("light");
  await app.wait(800);
  await app.screenshot(`${SHOTS}/6-new-task.png`);
}, 180000);
