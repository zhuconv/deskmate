// What each agent's session/new carries for the person's rules, without starting an agent.
//   nsh test test/agents.test.ts
//   DESKMATE_DRIVER=0 nsh test test/agents.test.ts      also Claude without the app's driver
import { expect, test } from "nsh/test";
import { appendedPrompt, claudeSystemPrompt, QUESTION_IN, sessionParams, zeniusServer } from "../src/acp/agents";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const CWD = "/tmp/deskmate-agents-test";
const appended = (text: string) => ({ mode: "append", content: [{ type: "text", text }] });

test("agy gets the rules under its own _meta key, Codex in ACP's systemPrompt field", async () => {
  expect(await sessionParams("agy", CWD)).toEqual({ cwd: CWD, mcpServers: [],
    _meta: { antigravity: { systemPrompt: { append: appendedPrompt("agy") } } } });
  const zenius = (await zeniusServer()) !== null;
  expect((await sessionParams("codex", CWD)).systemPrompt).toEqual(appended(appendedPrompt("codex", zenius)));
  expect(await sessionParams("test", CWD)).toEqual({ cwd: CWD, mcpServers: [] });
});

test("Codex and agy ask with their own question tool and leave the step undone without an answer", () => {
  for (const kind of ["codex", "agy"] as const) {
    const text = appendedPrompt(kind);
    expect(text.includes("ask the user with your tool for asking the user a question (not in a chat message)")).toBe(true);
    expect(text.includes("AskUserQuestion")).toBe(false);
    expect(text.includes("If no answer comes, leave it undone")).toBe(true);
    expect(text.includes("sending a message, an email or an invitation")).toBe(true);
    expect(QUESTION_IN[kind]).toBe("title");
  }
  expect(appendedPrompt("claude").includes("ask the user with AskUserQuestion and wait for the answer")).toBe(true);
  expect(QUESTION_IN.claude).toBe("message");
});

(env.DESKMATE_DRIVER === "0" ? test : test.skip)("Claude without the app's driver keeps its own setup, with the rules added", async () => {
  const claude = await sessionParams("claude", CWD);
  expect(claude.systemPrompt).toEqual(appended(appendedPrompt("claude")));
  expect(claude.mcpServers).toEqual([]);
});

test("with zenius there, Slack goes to its web app in Zen through zenius's tools", async () => {
  for (const text of [claudeSystemPrompt(new Date(), true), appendedPrompt("codex", true), appendedPrompt("claude", true)]) {
    expect(text.includes("Slack's web app (https://app.slack.com) in Zen, with the zenius tools")).toBe(true);
    expect(text.includes("never in the Slack desktop app")).toBe(true);
  }
  for (const text of [claudeSystemPrompt(new Date()), appendedPrompt("codex"), appendedPrompt("agy")]) {
    expect(text.includes("Slack")).toBe(false);
  }
  const zenius = await zeniusServer();
  const names = ((await sessionParams("codex", CWD)).mcpServers as { name: string }[]).map((server) => server.name);
  expect(names.includes("zenius")).toBe(zenius !== null);
  if (zenius) expect(zenius.args).toEqual(["mcp"]);
});
