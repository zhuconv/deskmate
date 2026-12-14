// The rows an agent's ACP updates make, without starting an agent.
import { expect, test } from "nsh/test";
import { addUser, applyUpdate, endTurn, liveOf, newConversation, windowOf } from "../src/acp/updates";

const text = (t: string) => ({ type: "text", text: t });

test("thoughts, steps and the answer become rows in order, with driver steps in words", () => {
  const c = newConversation("/Users/test");
  addUser(c, "Fill in the date on the expense form", 1_000);
  applyUpdate(c, { sessionUpdate: "agent_thought_chunk", content: text("First, a look at the window.\n\n") }, 1_100);
  applyUpdate(c, { sessionUpdate: "agent_thought_chunk", content: text("Then click the date.") }, 2_600);
  expect(liveOf(c, true)?.phase).toBe("think");
  expect(c.items[1]).toMatchObject({ role: "thinking", open: true, title: "First, a look at the window." });

  applyUpdate(c, {
    sessionUpdate: "tool_call", toolCallId: "c1", title: "mcp__deskmate__get_window_state", status: "pending",
    rawInput: { pid: 1, window_id: 2 }, _meta: { claudeCode: { toolName: "mcp__deskmate__get_window_state" } },
  }, 3_000);
  expect(c.items[1]).toMatchObject({ open: false, ms: 2_000 }); // from the question (1 s) to the step (3 s)
  expect(liveOf(c, true)).toMatchObject({ phase: "tool", label: "Look at window" });
  applyUpdate(c, {
    sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed",
    content: [{ type: "content", content: text(JSON.stringify({ snapshot_id: "s9", tree_markdown: '[4] AXTextField (Date)' })) }],
  }, 3_400);
  expect(c.items[2]).toMatchObject({ role: "tool", cua: true, name: "get_window_state", status: "done", ms: 400 });

  // A click by token reads the element's name from the snapshot the agent read.
  applyUpdate(c, {
    sessionUpdate: "tool_call", toolCallId: "c2", title: "click", status: "in_progress",
    rawInput: { element_token: "s9:4" }, _meta: { claudeCode: { toolName: "mcp__deskmate__click" } },
  }, 3_500);
  applyUpdate(c, {
    sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed",
    content: [{ type: "content", content: text(JSON.stringify({ ok: true, effect: "unverifiable", hint: "can't see an effect" })) }],
  }, 3_900);
  expect(c.items[3]).toMatchObject({ what: "Click text field “Date”", status: "unconfirmed", detail: "can't see an effect" });

  applyUpdate(c, { sessionUpdate: "agent_message_chunk", content: text("Filled in, "), messageId: "m1" }, 4_000);
  applyUpdate(c, { sessionUpdate: "agent_message_chunk", content: text("**not submitted yet**."), messageId: "m1" }, 4_100);
  expect(c.items[4]).toMatchObject({ role: "assistant", text: "Filled in, **not submitted yet**." });
  expect(liveOf(c, true)?.phase).toBe("write");
  expect(c.items.length).toBe(5);

  endTurn(c, 4_200, "end_turn");
  expect(liveOf(c, false)).toBe(null);
  expect(c.items.length).toBe(5);
});

test("a stopped turn stops its running step and says so", () => {
  const c = newConversation("/Users/test");
  addUser(c, "Take your time", 0);
  applyUpdate(c, {
    sessionUpdate: "tool_call", toolCallId: "c1", status: "in_progress", rawInput: { command: "ls", description: "List files" },
    _meta: { claudeCode: { toolName: "Bash" } },
  }, 100);
  expect(c.items[1]).toMatchObject({ role: "tool", cua: false, what: "List files", status: "running" });
  endTurn(c, 900, "cancelled");
  expect(c.items[1]).toMatchObject({ status: "stopped", ms: 800 });
  expect(c.items[2]).toMatchObject({ role: "note", text: "Stopped" });
});

test("a refused call reads as stopped, a failed one keeps its reason", () => {
  const c = newConversation("/Users/test");
  applyUpdate(c, {
    sessionUpdate: "tool_call", toolCallId: "c1", status: "failed", rawInput: { element_token: "s1:3" },
    _meta: { claudeCode: { toolName: "mcp__deskmate__click" } },
    content: [{ type: "content", content: text("The user doesn't want to proceed with this tool use.") }],
  }, 0);
  expect(c.items[0]).toMatchObject({ status: "stopped" });
  applyUpdate(c, {
    sessionUpdate: "tool_call", toolCallId: "c2", status: "in_progress", rawInput: { server: "deskmate", tool: "launch_app", arguments: { app: "Calculator" } },
  }, 10);
  applyUpdate(c, {
    sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed", rawOutput: { isError: true, content: [text("app not found")] },
  }, 20);
  expect(c.items[1]).toMatchObject({ cua: true, what: "Open Calculator", status: "failed", detail: "app not found" });
});

test("an approval names the call from its own arguments when no row opened yet", async () => {
  const { describeCall } = await import("../src/acp/updates");
  const c = newConversation("/Users/test");
  expect(describeCall(c, { toolCallId: "x", title: "mcp__deskmate__click", rawInput: { x: 10, y: 20 } })).toBe("Click (10, 20)");
  expect(describeCall(c, { toolCallId: "y", title: "mcp.deskmate.launch_app", rawInput: { app: "Notes" } })).toBe("Open Notes");
  expect(describeCall(c, { toolCallId: "z", title: "mcp__deskmate__run_steps", rawInput: { steps: [{ tool: "click", args: { x: 80, y: 294 } }] } }))
    .toBe("Click (80, 294)");
  // A terminal session may still call cua-driver, and an earlier task our driver under its old name.
  expect(describeCall(c, { toolCallId: "w", title: "mcp__cua-driver__type_text", rawInput: { text: "a" } })).toBe("Type 1 character");
  expect(describeCall(c, { toolCallId: "v", title: "mcp__deskmate-driver__click", rawInput: { x: 1, y: 2 } })).toBe("Click (1, 2)");
});

test("Claude's on-demand tool loading reads as the tools it loads", async () => {
  const { stepItem, Names } = await import("../src/labels");
  const item = stepItem("ToolSearch", { query: "select:mcp__deskmate__get_screen_size,mcp__deskmate__click" }, 0, new Names(), "/Users/test");
  expect(item.what).toBe("Load tools get_screen_size, click");
  expect(stepItem("ToolSearch", { query: "screen size" }, 0, new Names(), "/Users/test").what).toBe("Find tools screen size");
});

test("a shell command that runs `deskmate call` reads as that call", async () => {
  const { driverFromShell } = await import("../src/labels");
  expect(driverFromShell(`deskmate call click '{"pid":844,"x":100,"y":200}'`)).toEqual({ tool: "click", args: { pid: 844, x: 100, y: 200 }, calls: 1 });
  const quoted = `cd /tmp && ~/.local/bin/deskmate call --socket /x.sock get_window_state "{\\"pid\\":1,\\"window_id\\":2}" --screenshot-out-file s.png`;
  expect(driverFromShell(quoted)).toEqual({ tool: "get_window_state", args: { pid: 1, window_id: 2 }, calls: 1 });
  expect(driverFromShell(`deskmate call --text get_guide '{"topic":"overview"}'`)?.tool).toBe("get_guide");
  // A terminal session may still call cua-driver.
  expect(driverFromShell(`deskmate call list_apps; cua-driver call list_windows '{"app":"Anarlog"}'`)).toEqual({ tool: "list_apps", args: {}, calls: 2 });
  expect(driverFromShell(`cua-driver call list_apps`)?.tool).toBe("list_apps");
  // Our driver's name before 0.1.3, its full path, and commands that only mention deskmate.
  expect(driverFromShell(`deskmate-driver call list_apps`)?.tool).toBe("list_apps");
  expect(driverFromShell(`/Users/test/.deskmate-driver/Deskmate.app/Contents/MacOS/deskmate call list_apps`)?.tool).toBe("list_apps");
  expect(driverFromShell("cd ~/src/deskmate && deskmate-backend tap")).toBe(null);
  expect(driverFromShell("deskmate --version && deskmate status")).toBe(null);
  expect(driverFromShell("echo hi")).toBe(null);
});

test("Claude's Bash running deskmate shows as the driver step, with its outcome", () => {
  const c = newConversation("/Users/test");
  addUser(c, "Open Anarlog", 0);
  const bash = { _meta: { claudeCode: { toolName: "Bash" } } };
  applyUpdate(c, { sessionUpdate: "tool_call", toolCallId: "b1", title: "Terminal", kind: "execute", status: "pending", rawInput: {}, ...bash }, 1_000);
  applyUpdate(c, { sessionUpdate: "tool_call_update", toolCallId: "b1", ...bash,
    rawInput: { command: `deskmate call launch_app '{"app_name":"Anarlog"}' && deskmate call list_windows '{"app":"Anarlog"}'`, description: "Open Anarlog" } }, 1_100);
  applyUpdate(c, { sessionUpdate: "tool_call_update", toolCallId: "b1", status: "completed",
    content: [{ type: "content", content: { type: "text", text: '```\n{"ok":true,"effect":"unverifiable"}\n```' } }] }, 1_500);
  const step = c.items.find((i) => i.id === "b1");
  expect(step).toMatchObject({ cua: true, name: "launch_app", status: "unconfirmed" });
  expect(step?.what?.endsWith(" (+1 more)")).toBe(true);
});

test("the window a driver call acts on, for Watch", () => {
  const driver = (tool: string) => `mcp__deskmate__${tool}`;
  expect(windowOf(driver("click"), { pid: 72188, window_id: 1718, element_token: "s1:4" })).toEqual({ pid: 72188, windowId: 1718 });
  // A batch names it once, or in its steps (the last one wins).
  expect(windowOf(driver("run_steps"), { pid: 5, window_id: 6, steps: [{ tool: "scroll", args: { x: 1, y: 2 } }] })).toEqual({ pid: 5, windowId: 6 });
  expect(windowOf(driver("run_steps"), { steps: [{ tool: "click", args: { pid: 1, window_id: 2 } }, { tool: "click", args: { pid: 3, window_id: 4 } }] }))
    .toEqual({ pid: 3, windowId: 4 });
  // A script, by its own constants.
  expect(windowOf(driver("run_script"), { script: "const pid = 72188, window_id = 1718;\nawait cua.call('scroll', { pid, window_id })" }))
    .toEqual({ pid: 72188, windowId: 1718 });
  expect(windowOf(driver("list_apps"), {})).toBe(null);
  expect(windowOf(driver("agent_display"), { action: "create", width: 1600, height: 1200 })).toBe(null);
  expect(windowOf("Read", { pid: 1, window_id: 2 })).toBe(null);
  // cua-driver's calls in a terminal session, as Claude Code and Codex name them.
  expect(windowOf("mcp__cua-driver__click", { pid: 1, window_id: 2 })).toEqual({ pid: 1, windowId: 2 });
  expect(windowOf("mcp__cua_driver__click", { pid: 3, window_id: 4 })).toEqual({ pid: 3, windowId: 4 });
});

test("the conversation follows the agent from window to window", () => {
  const c = newConversation("/Users/test");
  const call = (id: string, args: Record<string, unknown>) => applyUpdate(c, {
    sessionUpdate: "tool_call", toolCallId: id, title: "mcp__deskmate__click", status: "pending", rawInput: args,
    _meta: { claudeCode: { toolName: "mcp__deskmate__click" } },
  }, 1_000);
  expect(c.window).toBe(null);
  call("a", { pid: 10, window_id: 20 });
  expect(c.window).toEqual({ pid: 10, windowId: 20 });
  call("b", { element_token: "s1:2" });
  expect(c.window).toEqual({ pid: 10, windowId: 20 });
  call("c", { pid: 11, window_id: 21 });
  expect(c.window).toEqual({ pid: 11, windowId: 21 });
});
