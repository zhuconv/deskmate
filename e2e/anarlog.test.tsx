// A real GUI task from the app: the agent opens Anarlog, reads the past meetings and proposes folders for them.
// It only looks (the task says not to change anything). On a real window, so you can watch it work and answer
// any approval it asks for yourself: the test never approves.
//   DESKMATE_E2E=anarlog nsh test e2e/anarlog.test.tsx --target macos -v           Claude
//   DESKMATE_E2E=anarlog-codex nsh test e2e/anarlog.test.tsx --target macos -v     Codex
// A test window takes no clicks from a person, even with `--foreground` (NSH filters the user's input in a test
// session). To look through the run, open the app with `nsh run` while the backend runs: the run's Claude session
// shows under Terminal sessions. `linger` (DESKMATE_E2E=anarlog,linger) keeps the window open 10 minutes after.
// Screenshots go to e2e/out/anarlog-*.png; the log has the steps as they come and the whole chat at the end.
import { open, test } from "nsh/test";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const wanted = (env.DESKMATE_E2E ?? "").split(",");
const SHOTS = "e2e/out";
const LIMIT_MS = 30 * 60_000;
const LINGER_MS = wanted.includes("linger") ? 10 * 60_000 : 0;

// The limits after the first sentence come from earlier runs on the user's Mac: an agent moved Anarlog's window
// onto a display of its own (which broke the Dock), searched the disk for Anarlog's source, and opened a grey entry
// it took for a calendar event, which could have made a note.
const TASK = [
  "Open Anarlog (the meeting notes app on this Mac) and look through the past meetings. Go by their titles and",
  "dates; open a meeting only when its title doesn't say what it was about, and no more than 5 of them. Open only",
  "meetings that already have notes: if you can't tell one from a calendar event that has none, don't open it.",
  "Then propose how to sort the meetings into folders: name each folder,",
  "list the meetings that go in it, and say in one sentence why. Only look and change nothing: don't create folders,",
  "don't move, rename, delete or edit any meeting, and don't start a recording. Use only the deskmate-driver tools you",
  "were given and stay in the background; don't take over my mouse or keyboard, don't run shell commands, and don't",
  "read Anarlog's files or database. Keep Anarlog's window where it is: don't move or resize it, and don't add a",
  "display (agent_display), even from a script. If the window stops updating, or has to be uncovered for you to read",
  "it, tell me instead.",
].join(" ");

const QUIET = new Set(["Stop", "Send", "Watch", "Take over", "Back", "New task", "Tasks", "Terminal sessions"]);

for (const [key, label] of [["anarlog", "Claude"], ["anarlog-codex", "Codex"]] as const) {
  (wanted.includes(key) ? test : test.skip)(`${label} reads Anarlog's meetings and proposes folders`, async () => {
    const app = await open("../App.tsx", {
      width: 1320,
      height: 900,
      // No terminal sessions: this run is about the task the app starts.
      network: {
        "GET http://127.0.0.1:47811/*": (request) => request.url.includes("api/chat")
          ? { body: { agent: null, items: [], next: 0, live: null, live_sig: "", now: 0 }, delay: 8000 }
          : { body: { now: 0, agents: [], selected: null, view: null, cursor: null, control: null } },
      },
    });
    await app.press("id:more");
    await app.press("id:menu-new-task");
    if (label !== "Claude") {
      // A new task's agent is picked by its family in the model picker: GPT is Codex's.
      await app.press("id:model-pick");
      await app.press("text:GPT");
      await app.submit("id:model-search");
    }
    await app.type("id:composer", TASK);
    await app.submit("id:composer");
    await app.waitFor("label:Stop", { timeout: 15000 });

    const t0 = Date.now();
    const seen = new Set<string>();
    let asked = "";
    let shot = 0;
    while (app.shows("label:Stop") && Date.now() - t0 < LIMIT_MS) {
      try {
        await app.waitUntil(() => !app.shows("label:Stop"), { timeout: 15000 });
      } catch {
        // still working
      }
      const texts = app.texts();
      // What's new on screen since the last look: the steps and thoughts as they come.
      const fresh = texts.filter((t) => t && !QUIET.has(t) && !t.startsWith("Open Anarlog (the meeting") && !seen.has(t));
      fresh.forEach((t) => seen.add(t));
      const secs = Math.round((Date.now() - t0) / 1000);
      if (fresh.length) console.log(`${secs}s: ${fresh.join(" | ").slice(0, 600)}`);
      const question = texts.find((t) => t.includes(" asks to ")) ?? "";
      if (question && question !== asked) console.log(`${secs}s: ${question} (answer it in the window: the test never does)`);
      asked = question;
      if (secs >= (shot + 1) * 60) await app.screenshot(`${SHOTS}/anarlog-${label}-${String(++shot).padStart(2, "0")}.png`);
    }
    const done = !app.shows("label:Stop");
    console.log(`${label} ${done ? "finished" : "still working at the limit"} after ${Math.round((Date.now() - t0) / 1000)} s`);
    await app.wait(500);
    await app.screenshot(`${SHOTS}/anarlog-${label}-end.png`);
    console.log(`${label} chat: ${app.texts().join("\n")}`);
    if (!done) await app.press("label:Stop");
    if (LINGER_MS) {
      console.log(`keeping the window open ${LINGER_MS / 60_000} minutes`);
      await app.wait(LINGER_MS);
    }
  }, LIMIT_MS + LINGER_MS + 120_000);
}
