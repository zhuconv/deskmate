// A scripted ACP agent for the app's tests: no model, no tools of its own, the same messages a real
// adapter sends. Run it through the app with DESKMATE_FAKE_AGENT=<this file>.
//
// What a prompt gets:
//   default   thinks, looks at a window, asks to click (session/request_permission), clicks, answers.
//   "slow"     the same with long steps, so a test can queue a message or stop the turn.
//   "stress"   streams fast: 4000 answer chunks and 300 steps, to measure the app while it draws them.
//   "script"   runs one run_script that names the app's pid but no window, as a real agent's scripts do
//              ("slow" too: a long one).
//   "exit"     exits mid-turn, as a crashed adapter would.
//   "which model"  answers with the model and the effort the session runs on.
//   "titled"   also names the session a moment in (session_info_update), once, as claude-agent-acp does with
//              the title Claude Code gives a session.
//   "send"     asks before sending (elicitation/create), as claude-agent-acp sends Claude's AskUserQuestion: only
//              when the app said it shows forms, as the adapter offers the tool only then. Says what the answer was.
//   "withdraw" asks, then takes the question back unanswered ($/cancel_request), as codex-acp does when Codex's turn
//              ends with its question open, and finishes the turn.
//
// Its sessions report a model and an effort as config options, shaped as claude-agent-acp's are (a "default" that
// names its model in its description, versioned models, an older generation), and take session/set_config_option.
import { createInterface } from "node:readline";

let nextId = 1000;
const waiting = new Map();
let cancelled = null; // resolves the running prompt's cancel
let titled = false; // the session has its name
let forms = false; // the app said it shows forms (initialize: clientCapabilities.elicitation.form)

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function request(method, params) {
  const id = ++nextId;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });

async function stream(sessionId, kind, text, pieces, gapMs, live) {
  const size = Math.max(1, Math.ceil(text.length / pieces));
  for (let i = 0; i < text.length; i += size) {
    if (live.stop) return;
    update(sessionId, { sessionUpdate: kind, content: { type: "text", text: text.slice(i, i + size) }, messageId: live.message });
    if (gapMs) await sleep(gapMs);
  }
}

async function step(sessionId, live, id, tool, args, result, takesMs) {
  update(sessionId, {
    sessionUpdate: "tool_call", toolCallId: id, title: `mcp__deskmate-driver__${tool}`, kind: "other", status: "pending",
    rawInput: args, _meta: { claudeCode: { toolName: `mcp__deskmate-driver__${tool}` } },
  });
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" });
  const end = Date.now() + takesMs;
  while (Date.now() < end && !live.stop) await sleep(Math.min(50, takesMs));
  if (live.stop) {
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: id, status: "failed",
      content: [{ type: "content", content: { type: "text", text: "The user doesn't want to proceed with this tool use." } }] });
    return;
  }
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed",
    content: [{ type: "content", content: { type: "text", text: JSON.stringify(result) } }] });
}

const MODELS = [
  { value: "default", name: "Default (recommended)", description: "Fake Pro 2 · the one for most work" },
  { value: "fake-pro-2", name: "Fake Pro 2", description: "The strong one" },
  { value: "fake-lite-2", name: "Fake Lite 2", description: "The fast one" },
  { value: "fake-pro-1", name: "Fake Pro 1", description: "The older strong one" },
  { value: "fake-auto", name: "Fake Auto", description: "Picks for itself" },
];
const EFFORTS = [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }];
const settings = { model: "default", effort: "high" };
// Every setting the app changed, in order, for a test to read in the answer.
const changes = [];

const configOptions = () => [
  { id: "model", name: "Model", type: "select", category: "model", currentValue: settings.model, options: MODELS },
  { id: "effort", name: "Effort", type: "select", category: "thought_level", currentValue: settings.effort, options: EFFORTS },
];

const nameIn = (list, value) => list.find((o) => o.value === value)?.name ?? value;

const TREE = '[3] AXButton "Submit" [4] AXTextField (Date) [5] AXTextField (Amount)';

async function normal(sessionId, text, live) {
  const slow = /slow/i.test(text);
  live.message = "m1";
  await stream(sessionId, "agent_thought_chunk",
    "First, a look at which fields the expense form has.\n\nDate, category and amount go in that order, and it is not to be submitted yet.", 12, slow ? 120 : 60, live);
  await step(sessionId, live, "c1", "get_window_state", { pid: 4242, window_id: 7, session: "expense-form" },
    { snapshot_id: "s1a2b", tree_markdown: TREE }, slow ? 2500 : 300);
  if (live.stop) return;
  const answer = await request("session/request_permission", {
    sessionId,
    toolCall: { toolCallId: "c2", title: "mcp__deskmate-driver__click", rawInput: { element_token: "s1a2b:4" } },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "always", name: "Always Allow", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  });
  const allowed = answer?.outcome?.outcome === "selected" && answer.outcome.optionId !== "reject";
  if (live.stop) return;
  if (allowed) {
    await step(sessionId, live, "c2", "click", { element_token: "s1a2b:4" },
      { ok: true, effect: "unverifiable", hint: "Clicked, but could not confirm the field took focus" }, slow ? 3000 : 400);
  } else {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "c2", title: "mcp__deskmate-driver__click", status: "failed",
      rawInput: { element_token: "s1a2b:4" }, _meta: { claudeCode: { toolName: "mcp__deskmate-driver__click" } },
      content: [{ type: "content", content: { type: "text", text: "The user doesn't want to proceed with this tool use." } }] });
  }
  if (live.stop) return;
  live.message = "m2";
  await stream(sessionId, "agent_message_chunk",
    allowed ? "The date is filled in, **not submitted yet**.\n\n| Field | Value |\n|---|---|\n| Date | 2026-12-08 |" : "You did not let me click, so I stopped here.",
    10, slow ? 150 : 40, live);
}

async function scripted(sessionId, text, live) {
  const slow = /slow/i.test(text);
  live.message = "m1";
  await stream(sessionId, "agent_thought_chunk", "One script fills in the form.", 4, slow ? 120 : 40, live);
  await step(sessionId, live, "c1", "run_script",
    { script: 'const app = await cua.getApp({pid: 4242});\nawait app.click({role: "AXTextField", name: "Date"});', timeout_ms: 120000 },
    { calls: [{ call: 1, op: "get_app", ok: true, detail: "window 7 of pid 4242" }] }, slow ? 8000 : 300);
  if (live.stop) return;
  live.message = "m2";
  await stream(sessionId, "agent_message_chunk", "The script filled in the date.", 4, slow ? 150 : 40, live);
}

async function stress(sessionId, live) {
  // About 500 answer chunks a second for 8 s, a step every 13 chunks (300 in all): far past a real agent.
  const words = "Each piece is a small chunk of answer text, to see whether the UI keeps up with heavy streaming. ";
  let steps = 0;
  for (let i = 0; i < 4000 && !live.stop; i++) {
    if (i % 13 === 12 && steps < 300) {
      const id = `s${steps++}`;
      const tool = steps % 3 === 0 ? "click" : "get_window_state";
      live.message = `m-stress-${steps}`;
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: id, title: tool, status: "in_progress",
        rawInput: tool === "click" ? { x: i, y: steps } : { pid: 4242, window_id: 7 }, _meta: { claudeCode: { toolName: `mcp__deskmate-driver__${tool}` } } });
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed",
        content: [{ type: "content", content: { type: "text", text: '{"ok":true}' } }] });
    }
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words.slice(i % 20, (i % 20) + 4) }, messageId: live.message });
    await sleep(2);
  }
}

async function prompt(id, params) {
  const sessionId = params.sessionId;
  const text = (params.prompt ?? []).map((b) => b.text ?? "").join("");
  const live = { stop: false, message: null };
  const stopped = new Promise((resolve) => { cancelled = () => { live.stop = true; resolve(); }; });
  if (/\bexit\b/i.test(text)) {
    await stream(sessionId, "agent_thought_chunk", "Exiting now.", 2, 50, live);
    process.stderr.write("fake agent: asked to exit\n");
    process.exit(3);
  }
  if (/which model/i.test(text)) {
    live.message = "m-which";
    await stream(sessionId, "agent_message_chunk",
      `Running on ${nameIn(MODELS, settings.model)} at ${nameIn(EFFORTS, settings.effort)} effort. Changes: ${changes.join(", ") || "none"}.`,
      1, 20, live);
    cancelled = null;
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (/\btitled\b/i.test(text) && !titled) {
    titled = true;
    setTimeout(() => update(sessionId, { sessionUpdate: "session_info_update", title: "Expense form date",
      updatedAt: new Date().toISOString() }), 1500);
  }
  if (/\bwithdraw\b/i.test(text) && forms) {
    live.message = "m-withdraw";
    const asked = ++nextId;
    waiting.set(asked, () => undefined); // the app's late answer goes nowhere
    send({ id: asked, method: "elicitation/create", params: { mode: "form", sessionId, message: "Tea or coffee?",
      requestedSchema: { type: "object", properties: {
        question_0: { type: "string", title: "Drink", oneOf: [{ const: "Tea", title: "Tea" }, { const: "Coffee", title: "Coffee" }] },
      } } } });
    await sleep(1500);
    send({ method: "$/cancel_request", params: { requestId: asked } });
    await stream(sessionId, "agent_message_chunk", "Nobody answered, so I left it.", 2, 20, live);
    cancelled = null;
    send({ id, result: { stopReason: live.stop ? "cancelled" : "end_turn" } });
    return;
  }
  if (/\bsend\b/i.test(text)) {
    live.message = "m-send";
    let said = "I can't ask you here, so I sent nothing.";
    if (forms) {
      // claude-agent-acp's shape: a question_<n> field per question, its own free-text "Other" beside it.
      const answer = await request("elicitation/create", {
        mode: "form", sessionId, toolCallId: "ask1", message: "Send “The expense report is attached” to Alex in Messages?",
        requestedSchema: { type: "object", properties: {
          question_0: { type: "string", title: "Send message", oneOf: [
            { const: "Send", title: "Send", description: "Alex gets it now" }, { const: "Don't send", title: "Don't send" }] },
          question_0_custom: { type: "string", title: "Other", description: "Type your own answer (optional)." },
        } },
      });
      said = answer?.action === "accept" ? `You answered ${answer.content?.question_0 ?? "nothing"}.`
        : answer?.action === "decline" ? "You skipped the question, so I sent nothing." : "The question was withdrawn.";
    }
    if (!live.stop) await stream(sessionId, "agent_message_chunk", said, 2, 20, live);
    cancelled = null;
    send({ id, result: { stopReason: live.stop ? "cancelled" : "end_turn" } });
    return;
  }
  const work = /stress/i.test(text) ? stress(sessionId, live)
    : /\bscript\b/i.test(text) ? scripted(sessionId, text, live) : normal(sessionId, text, live);
  await Promise.race([work, stopped]);
  cancelled = null;
  send({ id, result: { stopReason: live.stop ? "cancelled" : "end_turn" } });
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === undefined) {
    waiting.get(message.id)?.(message.result);
    waiting.delete(message.id);
    return;
  }
  switch (message.method) {
    case "initialize":
      forms = !!message.params?.clientCapabilities?.elicitation?.form;
      send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [],
        agentInfo: { name: "fake-agent", version: "0.0.1" } } });
      break;
    case "session/new":
      send({ id: message.id, result: { sessionId: "fake-session", configOptions: configOptions() } });
      break;
    case "session/set_config_option": {
      const { configId, value } = message.params ?? {};
      const list = configId === "model" ? MODELS : configId === "effort" ? EFFORTS : null;
      if (!list || !list.some((o) => o.value === value)) {
        send({ id: message.id, error: { code: -32602, message: `no ${configId} ${value}` } });
        break;
      }
      settings[configId] = value;
      changes.push(`${configId}=${value}`);
      send({ id: message.id, result: { configOptions: configOptions() } });
      break;
    }
    case "session/close":
      send({ id: message.id, result: {} });
      break;
    case "session/prompt":
      void prompt(message.id, message.params);
      break;
    case "session/cancel":
      cancelled?.();
      break;
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: `${message.method} not here` } });
  }
});
lines.on("close", () => process.exit(0));
