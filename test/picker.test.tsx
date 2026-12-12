// The composer's agent, model and effort picker (src/ModelPicker.tsx), against dev/fake_acp_agent.mjs, whose sessions
// report models shaped as claude-agent-acp's and answer "which model" with the model and effort they run on:
//   DESKMATE_FAKE_AGENT=$PWD/dev/fake_acp_agent.mjs nsh test test/picker.test.tsx
import { expect } from "nsh/test";
import { has, setUp, withAgent } from "./fakeBackend";

withAgent("offers the agent's newest models with their efforts, and a new task starts on the one picked", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.press("id:model-pick");
  // No session has reported the agent's models yet: one opens only to read them.
  await app.waitFor("id:model-row-fake-lite-2", { timeout: 15000 });
  const texts = app.texts();
  expect(has(texts, "Fake Pro 2")).toBe(true);
  expect(has(texts, "Fake Auto")).toBe(true);
  // An older generation, and the "default" that names no model, aren't offered.
  expect(has(texts, "Fake Pro 1")).toBe(false);
  expect(has(texts, "Default (recommended)")).toBe(false);
  // The pointer resting on a row opens its efforts beside it.
  await app.hover("id:model-row-fake-lite-2");
  await app.waitFor("id:effort-flyout");
  await app.press("id:effort-row-low");
  await app.waitUntil(() => !app.shows("id:model-picker"));
  expect(app.accessibility("id:model-pick")?.label).toContain("Test agent · Fake Lite 2 · Low");
  await app.type("id:composer", "Which model are you on?");
  await app.submit("id:composer");
  await app.waitUntil(() => has(app.texts(), "Running on Fake Lite 2 at Low effort"), { timeout: 15000 });
  // The session took both before the first message.
  expect(has(app.texts(), "Changes: model=fake-lite-2, effort=low.")).toBe(true);
  const kept = JSON.parse(app.storage()["agent-picks"] ?? "{}");
  expect(kept.kind).toBe("test");
  expect(kept.models.test).toBe("fake-lite-2");
  expect(kept.efforts.test["fake-lite-2"]).toBe("low");
});

withAgent("picks with the keys in a task: its session takes the model, then its effort, before the next message", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Which model are you on?");
  await app.submit("id:composer");
  await app.waitUntil(() => has(app.texts(), "Running on Default (recommended) at High effort. Changes: none."), { timeout: 15000 });
  // "default" shows as the model it runs as, the one its description names.
  expect(app.accessibility("id:model-pick")?.label).toContain("Test agent · Fake Pro 2 · High (this task's agent)");
  await app.press("id:model-pick");
  await app.waitFor("id:model-row-fake-pro-2");
  // A task keeps the agent it started with.
  expect(app.enabled("label:Claude: a task keeps the agent it started with")).toBe(false);
  await app.keyboard.press("down"); // from Fake Pro 2, the one in use, to Fake Lite 2
  await app.keyboard.press("right"); // its efforts, on its own: High
  await app.waitFor("id:effort-flyout");
  await app.keyboard.press("up");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:model-picker"));
  await app.type("id:composer", "Which model now?");
  await app.submit("id:composer");
  await app.waitUntil(() => has(app.texts(), "Running on Fake Lite 2 at Medium effort"), { timeout: 15000 });
  expect(has(app.texts(), "Changes: model=fake-lite-2, effort=medium.")).toBe(true);
});

withAgent("searches the models; Esc closes the efforts, then the picker", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.press("id:model-pick");
  await app.waitFor("id:model-row-fake-lite-2", { timeout: 15000 });
  await app.type("id:model-search", "lite");
  expect(app.shows("id:model-row-fake-pro-2")).toBe(false);
  expect(app.shows("id:model-row-fake-lite-2")).toBe(true);
  await app.keyboard.press("right");
  await app.waitFor("id:effort-flyout");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:effort-flyout"));
  expect(app.shows("id:model-picker")).toBe(true);
  await app.type("id:model-search", "zzz");
  await app.waitFor("text:No models match");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:model-picker"));
});

withAgent("a model picked while the agent works goes to its session when the turn ends, before the queued message", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Slowly fill in the expense form");
  await app.submit("id:composer");
  await app.waitFor("label:Stop", { timeout: 15000 });
  await app.press("id:model-pick");
  await app.waitFor("id:model-row-fake-lite-2", { timeout: 15000 });
  await app.press("id:model-row-fake-lite-2");
  // The button shows the pick at once; the running turn keeps its model.
  await app.waitUntil(() => app.accessibility("id:model-pick")?.label?.includes("Fake Lite 2") ?? false);
  await app.type("id:composer", "Which model now?");
  await app.submit("id:composer");
  await app.waitFor("text:Allow", { timeout: 15000 });
  await app.press("text:Allow");
  await app.waitUntil(() => has(app.texts(), "Running on Fake Lite 2 at High effort"), { timeout: 20000 });
  expect(has(app.texts(), "Changes: model=fake-lite-2.")).toBe(true);
});
