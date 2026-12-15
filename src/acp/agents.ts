// The agents the app can start, each speaking ACP on stdio, and what their sessions get.
// These are the adapters in Deskmate's own folder, ~/.deskmate/agents (claude-agent-acp, codex-acp: the README says
// how to install them), and agy's own `agy acp`.
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { homedir } from "os";
import { run, spawn } from "process";
import type { QuestionIn } from "./forms";

export type AgentKind = "claude" | "codex" | "agy" | "test";

export const AGENT_LABELS: Record<AgentKind, string> = { claude: "Claude", codex: "Codex", agy: "agy", test: "Test agent" };

export interface Launch {
  command: string;
  args: string[];
}

export interface McpServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

const home = () => homedir();

const supportDir = () => `${home()}/Library/Application Support/io.github.zhuconv.deskmate`;

/** Where the agents run and work: their process's folder and their sessions' cwd (one Claude project for all). */
export const workDir = () => `${supportDir()}/agents`;

export async function ensureWorkDir(): Promise<string> {
  await mkdir(workDir(), { recursive: true });
  return workDir();
}
const agentsDir = () => `${home()}/.deskmate/agents`;
export const nodePath = () => `${agentsDir()}/node`;

/** nsh.json lets the app start only programs it names by absolute path, and it can't name one in each person's home
 * folder (node, agy): those start through env, which execs them, so they are still the app's own children. */
export const fromHome = (command: string, args: string[]): Launch => ({ command: "/usr/bin/env", args: [command, ...args] });

// NSH starts a child with a cleared environment (PATH, HOME, the locale, and the names nsh.json grants).
// Node then sets the agent's own variables and runs the adapter in the same process.
const LAUNCHER = [
  'const { pathToFileURL } = await import("node:url");',
  "const [adapter, env] = process.argv.slice(1);",
  "Object.assign(process.env, JSON.parse(env));",
  "process.argv = [process.argv[0], adapter];",
  "await import(pathToFileURL(adapter).href);",
].join("\n");

/** The agent's PATH: the app's `deskmate` command first (when there is one), then where the adapters and CLIs live. */
function agentPath(shimDir: string | null): string {
  const h = home();
  return [...(shimDir ? [shimDir] : []), agentsDir(), "/opt/homebrew/opt/node@24/bin", `${h}/.local/bin`, "/opt/homebrew/bin",
    "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
}

function throughNode(adapter: string, env: Record<string, string>): Launch {
  return fromHome(nodePath(), ["--input-type=module", "-e", LAUNCHER, adapter, JSON.stringify(env)]);
}

/** How to start an agent of this kind; null when it can't run here. `shimDir` holds the app's `deskmate` command. */
export function launchOf(kind: AgentKind, shimDir: string | null = null): Launch | null {
  const adapters = `${agentsDir()}/node_modules/@agentclientprotocol`;
  switch (kind) {
    case "claude":
      return throughNode(`${adapters}/claude-agent-acp/dist/index.js`, {
        PATH: agentPath(shimDir),
        CLAUDE_CODE_EXECUTABLE: `${home()}/.local/bin/claude`,
        // Thinking comes as summaries with words; without this recent models send thinking with none.
        CLAUDE_CODE_THINKING_DISPLAY: "summarized",
        // MCP calls stay in the turn: a message sent meanwhile interrupts the call instead of backgrounding it.
        CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
      });
    case "codex":
      return throughNode(`${adapters}/codex-acp/dist/index.js`, {
        PATH: agentPath(shimDir),
        CODEX_PATH: "/opt/homebrew/bin/codex",
        // Without this codex-acp drops a session's MCP server whose name the user's config.toml already uses,
        // and Codex would keep the deskmate driver it names there.
        DISABLE_MCP_CONFIG_FILTERING: "true",
      });
    case "agy":
      return fromHome(`${home()}/.local/bin/agy`, ["acp"]);
    case "test": {
      const script = process.env.DESKMATE_FAKE_AGENT;
      return script ? fromHome(nodePath(), [script]) : null;
    }
  }
}

/** The kinds to offer in the picker, the test agent only when a test asks for it. */
export function offeredKinds(): AgentKind[] {
  const kinds: AgentKind[] = ["claude", "codex", "agy"];
  return process.env.DESKMATE_FAKE_AGENT ? ["test", ...kinds] : kinds;
}

/** Our driver: our fork of trycua/cua's cua-driver (cursor feed, takeover, a watched window's cursor kept in
 * sight, no virtual displays), installed by the fork's libs/cua-driver/deskmate/install.sh as
 * ~/.deskmate-driver/Deskmate.app, with this app's name and icon. Its daemon runs inside that app, so macOS asks for
 * and keeps its permissions under "Deskmate", not under a terminal. Agents know it as `deskmate`. */
export const deskmateDriverPath = () => `${home()}/.deskmate-driver/Deskmate.app/Contents/MacOS/deskmate`;
const DRIVER_ENV = [
  { name: "DO_NOT_TRACK", value: "1" },
  { name: "CUA_DRIVER_RS_TELEMETRY_ENABLED", value: "false" },
];

let driverCheck: { at: number; ready: boolean } | null = null;

/** Whether our driver is installed with Accessibility and Screen Recording on (asked at most once a minute). */
async function deskmateDriverReady(): Promise<boolean> {
  if (driverCheck && Date.now() - driverCheck.at < 60_000) return driverCheck.ready;
  let ready = false;
  try {
    // No stat() first: the app may run the driver but not read its folder, so a stat always failed and the tasks
    // silently kept the agent's stock driver (12-09). A driver that isn't installed fails to run instead. NSH lets
    // the app run a program in the home folder only through /usr/bin/env.
    const probe = fromHome(deskmateDriverPath(), ["permissions", "status", "--json"]);
    const out = await run(probe.command, probe.args, { timeoutMs: 15_000 });
    const status = JSON.parse(out.stdout) as { accessibility?: unknown; screen_recording?: unknown };
    ready = status.accessibility === true && status.screen_recording === true;
  } catch {
    ready = false;
  }
  driverCheck = { at: Date.now(), ready };
  return ready;
}

/** Our driver for the app's tasks, or null to leave the agent the driver it has: when it isn't installed, still
 * lacks a permission, or DESKMATE_DRIVER=0 says not to. Without a flag, `mcp` proxies to
 * the app's daemon and starts it inside the app when it isn't running. */
export async function deskmateDriver(tag: string | null = null): Promise<McpServer | null> {
  if (process.env.DESKMATE_DRIVER === "0" || !(await deskmateDriverReady())) return null;
  const env = process.env.DESKMATE_KEEP_VISIBLE === "0" ? DRIVER_ENV : [...DRIVER_ENV, KEEP_VISIBLE];
  return { name: "deskmate", command: deskmateDriverPath(), args: ["mcp"],
    env: tag ? [...env, { name: SESSION_TAG, value: tag }] : env };
}

/** zenius: it works web apps in the person's Zen browser, each task in a space of its own there, so nothing on the
 * person's screen moves (`zenius mcp` serves its tools; `zenius skill` is its guide). */
const zeniusPath = () => `${home()}/.local/bin/zenius`;

let zeniusCheck: { at: number; ready: boolean } | null = null;

/** Whether zenius answers (asked at most once a minute), run as the driver is: through /usr/bin/env, no stat first. */
async function zeniusReady(): Promise<boolean> {
  if (zeniusCheck && Date.now() - zeniusCheck.at < 60_000) return zeniusCheck.ready;
  let ready = false;
  try {
    const probe = fromHome(zeniusPath(), ["--version"]);
    const out = await run(probe.command, probe.args, { timeoutMs: 10_000 });
    ready = out.stdout.startsWith("zenius ");
  } catch {
    ready = false;
  }
  zeniusCheck = { at: Date.now(), ready };
  return ready;
}

/** zenius's MCP server, beside our driver in Claude's and Codex's tasks, for the work that goes to the person's Zen
 * browser instead (SLACK_IN_ZEN); null when zenius isn't installed or DESKMATE_ZENIUS=0 says not to. */
export async function zeniusServer(): Promise<McpServer | null> {
  if (process.env.DESKMATE_ZENIUS === "0" || !(await zeniusReady())) return null;
  return { name: "zenius", command: zeniusPath(), args: ["mcp"], env: [] };
}

/** Slack goes to its web app in Zen (12-15). Slack's desktop app can't be worked in the background without the
 * person seeing it: made to count itself active it raises its window unless a window has focus within 50 ms, it
 * reopens a closed window by raising it, and its window takes no background scrolling (12-14 to 12-15, on Slack
 * 4.53 and an Electron 45.6.0 test window). zenius works the web app in a space of its own in Zen. */
const SLACK_IN_ZEN = "- Slack: work in Slack's web app (https://app.slack.com) in Zen, with the zenius tools, never in "
  + "the Slack desktop app: worked in the background, that app comes to the front. If Slack wants the user to sign "
  + "in, hand the task to them with zenius's hand_off and wait.";

/** The task's tag on its agent's driver connection: the driver reports where that agent works under it, whatever
 * tools the agent calls (a script names no window), and the app ends the agent's turn there by it. */
const SESSION_TAG = "DESKMATE_DRIVER_SESSION_TAG";

/** Asks our driver to enlarge each window the agent reads to fill its display (below the menu bar) and to put it
 * back afterwards. macOS judges a window fully covered only when the windows in front hide all of it, and it treats
 * their rounded corners as see-through, so a full-size window behind the person's windows still counts as seen and
 * its app keeps drawing (a Tauri app like Anarlog stops otherwise). DESKMATE_KEEP_VISIBLE=0 turns it off. */
const KEEP_VISIBLE = { name: "DESKMATE_DRIVER_KEEP_VISIBLE", value: "fill" };

/** Tools Claude may not use in the app's tasks. The driver's agent_display adds a display macOS treats as a
 * real one: the person's Dock, menu bar and shortcuts can move onto it, out of sight (12-09, the Anarlog
 * test). Our driver itself refuses to add one unless it was started with DESKMATE_DRIVER_AGENT_DISPLAY=1,
 * which also stops a call from inside run_script. */
export const CLAUDE_DISALLOWED = ["mcp__deskmate__agent_display", "Bash(deskmate call agent_display:*)"];

/** Claude's own setup in the app's tasks, beside our driver, as cua-driver-bench sets up its agent
 * (libs/cua-driver-bench RUNNER.md): of its built-in tools only Skill, Read (the deskmate skill's files only,
 * see ensureClaudeWorkspace) and ToolSearch, which loads the driver's tools (they're deferred), plus
 * AskUserQuestion: the adapter sends its questions to the app as a form (the app says it shows forms), for the person
 * to answer before a step that can't be undone. Of the settings only the work folder's, which hold that skill and
 * the Read rule; no CLAUDE.md and no auto memory. None of the person's own
 * Claude Code setup: their CLAUDE.md, skills, plugins and hooks are for their own sessions, and with them the agent
 * thinks some ten times longer (12-10: the Anarlog task took 551-571 s with them, 27-57 s without). The adapter
 * still starts the session in their permission mode: it reads that itself. No follow-up prompt suggestions: each
 * costs a model call after the turn, and the app shows none. */
const CLAUDE_SETUP = {
  tools: ["Skill", "Read", "ToolSearch", "AskUserQuestion"],
  settingSources: ["project"],
  promptSuggestions: false,
  env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
  "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The system prompt of Claude's sessions in the app, in place of Claude Code's own (which is about coding): what
 * the agent is, how the person and the app share the Mac with it, and cua-driver-bench's advice to batch a task's
 * actions into one run_script (claude_arms.RUN_SCRIPT_ADDENDUM). */
/** `zenius`: the task has zenius beside our driver, and Slack goes to it. */
export function claudeSystemPrompt(now = new Date(), zenius = false): string {
  const today = `${DAYS[now.getDay()]}, ${MONTHS[now.getMonth()]} ${now.getDate()}, ${now.getFullYear()}`;
  return [
    "You are a computer-use agent. You work on the user's Mac through the deskmate tools, in the background, "
      + `while the user goes on using the same Mac. Today is ${today}.`,
    "- Operate only the apps the task names. Stay in the background: don't bring windows to the front, take over the "
      + "mouse or keyboard, or move or resize windows unless the task asks for it.",
    ...(zenius ? [SLACK_IN_ZEN] : []),
    "- The user can watch the window you work in, take it over and hand it back. While you work, the app enlarges each "
      + "window you read so it keeps drawing behind the user's windows, and puts it back when you finish. A window that "
      + "comes to the front or changes size while you work is the user or the app: look again and carry on.",
    "- Apps are as the user or an earlier task left them: a list may be scrolled partway down, a view filtered, "
      + "another item open. Before you rely on what comes first or newest, check where you are, for example by "
      + "scrolling the list to its top. If you scrolled or switched views only to look, put them back when you finish.",
    "- For any task with more than one or two actions, write ONE run_script call: a JavaScript async function body that "
      + "uses `cua.getApp(\"<App>\")` and app.click/typeText/setValue/pressKey/scroll with {role, name} targets, "
      + "app.waitFor({text}) between screens, and `return`s what you need to check the result. Use loops and if/else "
      + "instead of separate calls. A failed call throws with the script line and the nearest elements; fix the script "
      + "and run it again from the step that failed. Use run_steps or single tools only for one-off actions. Pass "
      + "\"timeout_ms\": 120000 on every run_script call.",
    ...stepRules(CLAUDE_ASKS),
    "- When you finish, say what you did and what you found. If you can't go on without the user, stop and ask them.",
  ].join("\n");
}

/** How Claude asks: AskUserQuestion, which its adapter sends the app as a form while the turn waits. */
const CLAUDE_ASKS = "ask the user with AskUserQuestion and wait for the answer";

/** How Codex and agy ask: each has a question tool of its own that its adapter sends the app as a form (codex-acp:
 * request_user_input_async, agy: ask_question), shown as Claude's questions are; the prompt names it by what it does.
 * A question in a chat message would only end the turn, with nothing to press. */
const OWN_TOOL_ASKS = "ask the user with your tool for asking the user a question (not in a chat message) and wait "
  + "for the answer";

/** The person's rules for two kinds of steps (12-13). A step the driver couldn't confirm isn't reported: the person
 * can't act on it. A step that can't be undone waits for the person's yes, asked as `asks` says. */
function stepRules(asks: string): string[] {
  return [
    "- A click, scroll or typing can come back unverifiable: the input went out, but the driver couldn't see its "
      + "effect. When your next step depends on it, look again yourself; otherwise carry on. Don't report unconfirmed "
      + "steps to the user: they can't act on them.",
    `- Before any step that can't be undone, ${asks}: sending a message, an email or an invitation, posting or `
      + "publishing, submitting a form that someone else receives, paying or buying, deleting something for good. Say "
      + "exactly what will happen (who gets which text, what is paid to whom), and offer to go ahead or not. Steps that "
      + "can be undone need no question: scrolling, opening, moving or closing windows, switching views, creating, "
      + "renaming or moving folders, notes and templates.",
  ];
}

/** What a session that keeps its agent's own system prompt gets added to it: Codex's and agy's always (codex-acp and
 * agy only append), Claude's when the app has no driver of its own to give it (it then keeps the person's Claude
 * Code setup). The person's two rules, and for Codex and agy what to do when no answer comes: Codex's question
 * doesn't hold its turn (it waits by sleeping, some minutes), and agy's can time out. */
export function appendedPrompt(kind: AgentKind, zenius = false): string {
  const asks = kind === "claude" ? CLAUDE_ASKS : OWN_TOOL_ASKS;
  return [
    "You work on the user's Mac for them, in Deskmate: an app that shows the user your work and your questions.",
    ...(zenius ? [SLACK_IN_ZEN] : []),
    ...stepRules(asks),
    ...(kind === "claude" ? [] : ["- Go ahead with such a step only on the user's yes. If no answer comes, leave it "
      + "undone and say what you were about to do."]),
  ].join("\n");
}

/** Where an agent's form puts a lone question: claude-agent-acp in the form's message, its field's title a short
 * header; codex-acp and agy in the field's title, the message a line of their own ("Codex keeps working while you
 * answer…", "The agent has a question."). The test agent sends Claude's shape. */
export const QUESTION_IN: Record<AgentKind, QuestionIn> = { claude: "message", codex: "title", agy: "title", test: "message" };

/** Where our driver's install keeps the skill pack of the build it installed (the fork's deskmate/install.sh). */
const driverSkill = () => `${home()}/.deskmate-driver/packages/current/Skills/deskmate`;

/** A PreToolUse hook for Read: it may open the work folder's skills only, as cua-driver-bench's agent may read
 * only its skill folder (there a permission mode that refuses whatever isn't allowed does it; ours asks the
 * classifier instead, so the hook says no first). */
const READ_SKILLS_ONLY = `// Deskmate: Read opens only the files of the skills in the work folder.
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const input = JSON.parse(raw || "{}");
const cwd = input.cwd || process.cwd();
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
const skills = real(resolve(cwd, ".claude/skills"));
const asked = real(resolve(cwd, String(input.tool_input?.file_path ?? "")));
if (asked !== skills && !asked.startsWith(skills + sep)) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
    permissionDecisionReason: "In Deskmate tasks, Read opens only the deskmate skill's files (.claude/skills/).",
  } }));
}
`;

// The skills folder holds the driver's skill only: a copy left under an older name goes too.
const COPY_SKILL = [
  'const fs = require("fs");',
  "const [from, skills, name] = process.argv.slice(1);",
  "if (fs.existsSync(from)) {",
  "  fs.rmSync(skills, { recursive: true, force: true });",
  "  fs.cpSync(from, `${skills}/${name}`, { recursive: true, dereference: true });",
  "}",
].join("\n");

/** The work folder's Claude setup: the skill pack of our driver's build (copied afresh, so it follows the driver),
 * and the settings that hold the Read hook. Without the driver's skill pack the agent works without the skill. */
async function ensureClaudeWorkspace(cwd: string) {
  const dir = `${cwd}/.claude`;
  await mkdir(`${dir}/hooks`, { recursive: true });
  await mkdir(`${dir}/skills`, { recursive: true });
  const hook = `${dir}/hooks/read-skills-only.mjs`;
  await writeFile(hook, READ_SKILLS_ONLY);
  const settings = { hooks: { PreToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: `"${nodePath()}" "${hook}"` }] }] } };
  await writeFile(`${dir}/settings.json`, `${JSON.stringify(settings, null, 2)}\n`);
  const copy = fromHome(nodePath(), ["-e", COPY_SKILL, driverSkill(), `${dir}/skills`, "deskmate"]);
  await run(copy.command, copy.args, { timeoutMs: 15_000 }).catch(() => null);
}

/** What session/new takes for this kind: where it works, its MCP servers (our driver's tagged with `tag`), what its
 * system prompt gets (see appendedPrompt), and Claude's own options. */
export async function sessionParams(kind: AgentKind, cwd: string, tag: string | null = null): Promise<Record<string, unknown>> {
  const driver = kind === "claude" || kind === "codex" ? await deskmateDriver(tag) : null;
  const zenius = kind === "claude" || kind === "codex" ? await zeniusServer() : null;
  const claude = { disallowedTools: CLAUDE_DISALLOWED };
  const append = (text: string) => ({ mode: "append", content: [{ type: "text", text }] });
  // agy keeps the driver its own config names; it takes an appended prompt under its own _meta key (the ACP
  // systemPrompt field it ignores).
  if (kind === "agy") return { cwd, mcpServers: [], _meta: { antigravity: { systemPrompt: { append: appendedPrompt(kind) } } } };
  // Codex: our driver takes the place of the config.toml entry of the same name (deskmate), for this session
  // only; an entry under another name, such as cua-driver, stays beside it. Without it the agent keeps its
  // own config, with the driver it names.
  if (kind === "codex") {
    const servers = [driver, zenius].filter((server): server is McpServer => server !== null);
    return { cwd, mcpServers: servers, systemPrompt: append(appendedPrompt(kind, zenius !== null)) };
  }
  if (kind === "test") return { cwd, mcpServers: [] };
  if (!driver) return { cwd, mcpServers: [], systemPrompt: append(appendedPrompt(kind)), _meta: { claudeCode: { options: claude } } };
  // Claude with our driver, and zenius when it's there, as its only MCP servers: the app's own system prompt and setup.
  await ensureClaudeWorkspace(cwd);
  return {
    cwd,
    mcpServers: zenius ? [driver, zenius] : [driver],
    systemPrompt: { mode: "override", content: [{ type: "text", text: claudeSystemPrompt(new Date(), zenius !== null) }] },
    _meta: { claudeCode: { options: { ...claude, ...CLAUDE_SETUP, strictMcpConfig: true } } },
  };
}

/** A `deskmate` for the agents' PATH that runs our driver, so an agent that follows the skill's shell route
 * (`deskmate call …`) reaches the same daemon as its MCP calls, even where the person's own PATH has no
 * `deskmate`. Returns its folder, or null when the tasks don't get our driver (the agents keep the driver they
 * have). */
export async function ensureDriverShim(): Promise<string | null> {
  if (!(await deskmateDriver())) return null;
  const dir = `${supportDir()}/bin`;
  const path = `${dir}/deskmate`;
  const script = [
    "#!/bin/sh",
    "# Deskmate: the deskmate command its agents call, sent to the driver the app gives their tasks.",
    `exec '${deskmateDriverPath()}' "$@"`,
    "",
  ].join("\n");
  await mkdir(dir, { recursive: true });
  // Earlier versions put a cua-driver or deskmate-driver here, which would still come first on the agents' PATH.
  await unlink(`${dir}/cua-driver`).catch(() => {});
  await unlink(`${dir}/deskmate-driver`).catch(() => {});
  let current = "";
  try {
    current = await readFile(path, "utf8");
  } catch {
    // not written yet
  }
  if (current !== script) await writeFile(path, script);
  // NSH's fs has no chmod: the system's does it.
  const ok = await new Promise<boolean>((resolve) => {
    const child = spawn("/bin/chmod", ["755", path], { cwd: dir, stdin: "null" });
    child.on("exit", (result) => resolve(result.code === 0));
  });
  return ok ? dir : null;
}
