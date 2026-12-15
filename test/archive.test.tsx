// The sidebar's task menu, against the scripted agent:
//   DESKMATE_FAKE_AGENT=$PWD/dev/fake_acp_agent.mjs nsh test test/archive.test.tsx
import { expect } from "nsh/test";
import { has, setUp, withAgent } from "./fakeBackend";

withAgent("Archive is disabled through approval, then opens New task and keeps the agent for Unarchive", async () => {
  const app = await setUp();
  await app.press("id:more");
  await app.press("id:menu-new-task");
  await app.type("id:composer", "Slowly fill in the date");
  await app.submit("id:composer");
  for (const state of ["Working", "Needs approval"]) {
    await app.waitFor(`label:${state}`, { timeout: 15000 });
    await app.rightClick("label:Tasks >> text:Slowly fill in the date");
    expect(app.menu()?.find((item) => item.label === "Archive")?.disabled).toBe(true);
    await app.closeMenu();
  }
  await app.press("text:Deny");
  await app.waitFor("label:Done", { timeout: 15000 });
  await app.rightClick("label:Tasks >> text:Slowly fill in the date");
  expect(app.menu()?.map((item) => item.label)).toEqual(["Rename…", "Copy Title", "Copy Session ID", "Archive"]);
  await app.chooseMenuItem("Archive");
  await app.waitFor("id:task-title >> text:New task");
  expect(app.shows("text:What should an agent do?")).toBe(true);
  expect(app.shows("label:Tasks")).toBe(false);
  expect(app.shows("text:Slowly fill in the date")).toBe(false);
  expect(app.shows("label:Archived >> text:1")).toBe(true);

  await app.press("text:Archived");
  await app.press("label:Archived >> text:Slowly fill in the date");
  await app.waitFor("id:transcript >> text:Slowly fill in the date");
  await app.rightClick("label:Archived >> text:Slowly fill in the date");
  expect(app.menu()?.map((item) => item.label)).toEqual(["Rename…", "Copy Title", "Copy Session ID", "Unarchive"]);
  await app.chooseMenuItem("Unarchive");
  await app.waitFor("label:Tasks >> text:Slowly fill in the date");
  expect(app.shows("label:Archived")).toBe(false);
  expect(app.shows("id:task-title >> text:Slowly fill in the date")).toBe(true);
  // The same agent can take another turn.
  await app.type("id:composer", "Which model now?");
  await app.submit("id:composer");
  await app.waitUntil(() => has(app.texts(), "Running on"), { timeout: 15000 });
});

withAgent("archiving other tasks leaves this one on show and keeps both lists newest first", async () => {
  const app = await setUp();
  for (const title of ["Which model A?", "Which model B?", "Which model C?"]) {
    await app.press("id:more");
    await app.press("id:menu-new-task");
    await app.type("id:composer", title);
    await app.submit("id:composer");
    await app.waitFor("label:Done", { timeout: 15000 });
  }
  for (const title of ["Which model B?", "Which model A?"]) {
    await app.rightClick(`label:Tasks >> text:${title}`);
    await app.chooseMenuItem("Archive");
  }
  expect(app.shows("id:task-title >> text:Which model C?")).toBe(true);
  expect(app.shows("label:Archived >> text:2")).toBe(true);
  expect(app.layout("text:Archived")!.y > app.layout("text:Terminal sessions")!.y).toBe(true);
  await app.press("text:Archived");
  const older = "label:Archived >> text:Which model A?";
  const newer = "label:Archived >> text:Which model B?";
  expect(app.layout(newer)!.y < app.layout(older)!.y).toBe(true);
  await app.rightClick(older);
  await app.chooseMenuItem("Unarchive");
  expect(app.shows("label:Archived >> text:1")).toBe(true);
  expect(app.layout("label:Tasks >> text:Which model C?")!.y < app.layout("label:Tasks >> text:Which model A?")!.y).toBe(true);
  expect(app.shows(newer)).toBe(true);
  await app.press("text:Archived");
  expect(app.shows(newer)).toBe(false);
});
