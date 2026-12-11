// Each agent's model and effort, handled as zenius's agent sidebar handles them (AgentService.sys.mjs and panel.js in
// Zen's chrome/JS/agent-sidebar). A session reports its settings as ACP config options: `model`, and the effort under
// its agent's own name. The app keeps the last ones each agent reported, so the picker offers an agent's models before
// a task of it runs, and the person's picks, across launches: the agent new tasks start, a model per agent, and an
// effort per model, so going back to a model brings back its effort.
import { signal, Storage } from "nsh";
import { ensureWorkDir, launchOf, type AgentKind } from "./agents";
import { AcpConnection } from "./connection";

export interface Choice {
  value: string;
  name?: string | null;
  description?: string | null;
}

interface ChoiceGroup {
  group?: string;
  name?: string | null;
  options: Choice[];
}

export interface ConfigOption {
  id: string;
  name?: string;
  type?: string;
  category?: string | null;
  currentValue: string;
  options?: (Choice | ChoiceGroup)[];
}

export const MODEL_OPTION = "model";
/** The effort under each agent's name for it: Codex's, Claude Code's and agy's. */
export const EFFORT_OPTIONS = ["reasoning_effort", "effort", "thought_level"];
/** Claude Code's "Default (recommended)": it names no model, so the picker shows the model that runs instead. */
export const DEFAULT_MODEL = "default";

/** A select option's entries, through option groups too. */
export function choicesOf(option: ConfigOption | null | undefined): Choice[] {
  return (option?.options ?? []).flatMap((o) => ("options" in o && Array.isArray(o.options) ? o.options : [o as Choice]));
}

export const optionValues = (option: ConfigOption | null | undefined) => choicesOf(option).map((c) => c.value);

/** The name an option gives one of its values. */
export function nameOf(option: ConfigOption | null | undefined, value: string): string {
  const choice = choicesOf(option).find((c) => c.value === value);
  return choice?.name || choice?.value || value || "";
}

export const modelOption = (options: ConfigOption[] | null | undefined) =>
  options?.find((o) => o.id === MODEL_OPTION) ?? null;

export const effortOption = (options: ConfigOption[] | null | undefined) =>
  options?.find((o) => EFFORT_OPTIONS.includes(o.id)) ?? null;

/** A model's generation: the major version in its name ("Opus 5.5" is 5, "6.2 Sol" 6), or null for one without. */
export function modelGeneration(choice: Choice): number | null {
  const m = /(?:^|[^\d.])(\d+)(?:\.\d+)*(?!\d)/.exec(choice.name || "") ?? /(\d+)/.exec(choice.value || "");
  return m ? Number(m[1]) : null;
}

/** A model's maker, as its value or name says: an agent may offer more than one (agy has Claude models too). */
function modelMaker(choice: Choice): string {
  const text = `${choice.value || ""} ${choice.name || ""}`.toLowerCase();
  if (/\bgemini\b/.test(text)) return "gemini";
  if (/\b(claude|opus|sonnet|haiku)\b/.test(text)) return "claude";
  return "";
}

/** agy's Orchestrators ("Orchestrator (Carbon)"): a planner that hands its plan to another model, not a model. */
const isOrchestrator = (choice: Choice) => /\borchestrator\b/i.test(`${choice.value || ""} ${choice.name || ""}`);

/** Only each maker's newest generation, which keeps the picker short: with Claude 5.x there, no Claude 4.x. It comes
 * from the agent's own list, so a new generation replaces the old by itself. A model without a version stays, agy's
 * Orchestrators don't, and `keep`, the task's own, always does. */
export function newestModels(choices: Choice[], keep: string | null = null): Choice[] {
  const models = choices.filter((c) => !isOrchestrator(c));
  const newest = new Map<string, number>();
  for (const c of models) {
    const g = modelGeneration(c);
    if (g !== null) newest.set(modelMaker(c), Math.max(newest.get(modelMaker(c)) ?? g, g));
  }
  return choices.filter((c) => {
    if (c.value === keep) return true;
    const g = modelGeneration(c);
    return models.includes(c) && (g === null || g === newest.get(modelMaker(c)));
  });
}

/** The model an agent names for its "default" (claude-agent-acp puts it in the entry's description, "Opus 5.5"), or
 * null. The longest name that stands whole in it wins, so "Opus 5" isn't "Opus 5.5". */
export function namedDefault(option: ConfigOption): string | null {
  const said = choicesOf(option).find((c) => c.value === DEFAULT_MODEL)?.description;
  if (typeof said !== "string" || !said) return null;
  const named = choicesOf(option).filter((c) => {
    if (c.value === DEFAULT_MODEL || !c.name) return false;
    const name = c.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\w.])${name}(?!\\w|\\.\\d)`).test(said);
  });
  named.sort((a, b) => (b.name?.length ?? 0) - (a.name?.length ?? 0));
  return named[0]?.value ?? null;
}

/** The model a session runs as, which the picker shows and checks: `value` itself, except Claude Code's "default":
 * the model the agent names for it, or else the newest generation's first model, which a task then runs. */
export function concreteModel(option: ConfigOption, value: string): string {
  if (value !== DEFAULT_MODEL) return value;
  const choices = choicesOf(option).filter((c) => c.value !== DEFAULT_MODEL);
  return namedDefault(option) ?? newestModels(choices)[0]?.value ?? value;
}

/** The family of an agent's models, the name on the picker's bar (zenius's familyOf). */
export const familyOf = (kind: AgentKind): string =>
  ({ claude: "Claude", codex: "GPT", agy: "Gemini", test: "Test" })[kind];

interface Picks {
  /** The agent new tasks start. */
  kind: AgentKind | null;
  /** The model picked for each agent. */
  models: Partial<Record<AgentKind, string>>;
  /** The effort picked for each agent's models. */
  efforts: Partial<Record<AgentKind, Record<string, string>>>;
  /** The settings each agent last reported. */
  options: Partial<Record<AgentKind, ConfigOption[]>>;
}

const STORAGE_KEY = "agent-picks";
const picks = signal<Picks>({ kind: null, models: {}, efforts: {}, options: {} });
let loading: Promise<void> | null = null;

/** Reads the picks kept from earlier launches, once; what changed since the app started wins over them. */
export function loadPicks(): Promise<void> {
  loading ??= Storage.getItem(STORAGE_KEY)
    .then((text) => {
      const kept = text ? (JSON.parse(text) as Partial<Picks>) : null;
      if (!kept || typeof kept !== "object") return;
      const now = picks();
      const efforts = { ...(kept.efforts ?? {}) };
      for (const [kind, own] of Object.entries(now.efforts)) {
        efforts[kind as AgentKind] = { ...(efforts[kind as AgentKind] ?? {}), ...own };
      }
      picks.set({
        kind: now.kind ?? kept.kind ?? null,
        models: { ...(kept.models ?? {}), ...now.models },
        efforts,
        options: { ...(kept.options ?? {}), ...now.options },
      });
    })
    .catch(() => undefined);
  return loading;
}

function change(next: (now: Picks) => Picks) {
  picks.set(next(picks()));
  void loadPicks()
    .then(() => Storage.setItem(STORAGE_KEY, JSON.stringify(picks())))
    .catch(() => undefined);
}

/** The agent new tasks start: the one picked last, while it is offered. */
export function pickedKind(offered: AgentKind[]): AgentKind {
  const kind = picks().kind;
  return kind && offered.includes(kind) ? kind : offered[0];
}

export const cachedOptions = (kind: AgentKind): ConfigOption[] | null => picks().options[kind] ?? null;

/** The model picked for an agent, "" for none: its sessions keep their own. */
export const preferredModel = (kind: AgentKind): string => picks().models[kind] ?? "";

/** The effort picked for one of an agent's models, "" for none: the session keeps its own. */
export const effortFor = (kind: AgentKind, model: string): string => (model && picks().efforts[kind]?.[model]) || "";

/** Keeps the settings an agent's session reported, for the picker to offer before its next session. */
export function keepOptions(kind: AgentKind, options: ConfigOption[] | null | undefined) {
  if (!Array.isArray(options) || !options.length) return;
  if (JSON.stringify(picks().options[kind]) === JSON.stringify(options)) return;
  change((now) => ({ ...now, options: { ...now.options, [kind]: options } }));
}

/** The person picked an agent for new tasks. */
export function pickKind(kind: AgentKind) {
  if (picks().kind !== kind) change((now) => ({ ...now, kind }));
}

/** The person picked one of an agent's models, with an effort or without: the model keeps the effort it runs with
 * from then on, so switching models switches the effort with it. Without one, a model runs with its own, or one that
 * has none yet with the effort the agent has now (`options`: the session's, or the agent's last reported). */
export function pickModelFor(kind: AgentKind, model: string, effort: string | null, options: ConfigOption[] | null | undefined) {
  const option = effortOption(options);
  const own = option ? effort || effortFor(kind, model) || option.currentValue : "";
  rememberPick(kind, model, option && own && optionValues(option).includes(own) ? own : null);
}

/** The person picked a model, with the effort it runs with from now on (null leaves its effort as it was). */
export function rememberPick(kind: AgentKind, model: string, effort: string | null) {
  change((now) => ({
    ...now,
    models: { ...now.models, [kind]: model },
    efforts: effort ? { ...now.efforts, [kind]: { ...(now.efforts[kind] ?? {}), [model]: effort } } : now.efforts,
  }));
}

const learning = new Set<AgentKind>();

/** An agent's models for the picker when none of its sessions has reported them yet, where its family would offer
 * only the agent's name: a session opens only to read them, and closes (zenius's learnOptions). No prompt goes out,
 * and the session gets no MCP server. Once per agent while the app runs, so an agent that can't start here isn't
 * started again each time the picker opens; a task on it still says why. */
export function learnOptions(kind: AgentKind) {
  if (learning.has(kind)) return;
  learning.add(kind);
  void (async () => {
    await loadPicks();
    if (cachedOptions(kind)) return;
    const launch = launchOf(kind, null);
    if (!launch) return;
    const cwd = await ensureWorkDir();
    const conn = new AcpConnection(launch.command, launch.args, cwd);
    try {
      await conn.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "agent-watch", title: "Agent Watch", version: "0.1.0" },
      }, 30_000);
      // Claude Code would start the MCP servers the person's own config names without strictMcpConfig.
      const params = kind === "claude" ? { cwd, mcpServers: [], _meta: { claudeCode: { options: { strictMcpConfig: true } } } }
        : { cwd, mcpServers: [] };
      const result = await conn.request<{ sessionId?: string; configOptions?: ConfigOption[] } | null>("session/new", params, 60_000);
      if (result?.sessionId && !conn.ended) {
        await conn.request("session/close", { sessionId: result.sessionId }, 10_000).catch(() => undefined);
      }
      // A task's session may have reported them meanwhile: they are newer.
      if (!cachedOptions(kind)) keepOptions(kind, result?.configOptions);
    } catch {
      // the picker keeps offering the agent by its name
    } finally {
      conn.kill();
    }
  })();
}
