// New task puts the keyboard in the composer, against the scripted agent:
//   DESKMATE_FAKE_AGENT=$PWD/dev/fake_acp_agent.mjs nsh test test/composer.test.tsx
import { expect } from "nsh/test";
import { setUp, withAgent } from "./fakeBackend";

withAgent("New task gives the composer the keyboard, also when a task was on show", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.wait(150);
  // A key goes to the input that has the keyboard.
  await app.keyboard.press("w");
  expect(app.value("id:composer")).toBe("w");
  await app.type("id:composer", "Which model now?");
  await app.submit("id:composer");
  await app.waitFor("label:Done", { timeout: 15000 });
  // From the task it is the same box: choosing New task still gives it the keyboard.
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.wait(150);
  await app.keyboard.press("x");
  expect(app.value("id:composer")).toBe("x");
});
