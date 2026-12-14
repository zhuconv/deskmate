// Tasks the app started: one ACP agent process each, its conversation, and what it waits on.
import manifest from "../nsh.json";
import { batch, signal } from "nsh";
import { homedir } from "os";
import { agentDone, returnWindow, sendControl, type ControlAction, type DriverAgent, type Held, type Item, type Live } from "./api";
import { AcpConnection, RpcError, type OnWithdrawn } from "./acp/connection";
import { AGENT_LABELS, ensureDriverShim, ensureWorkDir, launchOf, QUESTION_IN, sessionParams, type AgentKind } from "./acp/agents";
import {
  cachedOptions, concreteModel, DEFAULT_MODEL, effortFor, effortOption, EFFORT_OPTIONS, keepOptions, MODEL_OPTION, modelOption, namedDefault,
  optionValues, pickModelFor, preferredModel, type ConfigOption,
} from "./acp/options";
import {
  addNote, addUser, applyUpdate, describeCall, endTurn, liveOf, newConversation, promptSent, type AgentWindow, type Conversation,
} from "./acp/updates";
import { formQuestions, type FormQuestion, type FormSchema } from "./acp/forms";
import { oneLine } from "./labels";

export type TaskState = "starting" | "working" | "asking" | "idle" | "failed" | "ended";

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface Approval {
  what: string;
  detail: string;
  options: PermissionOption[];
  /** A question instead of a step to allow (a form the agent sends: Claude's AskUserQuestion comes so): the answers
   * it offers, one button each. */
  choices?: string[];
}

// While the agent streams, the rows change at most this often: chunks between two looks are drawn together.
const FLUSH_MS = 40;

/** What the agent hears when the person hands the window back (the chat shows a note instead). */
const HAND_BACK = "[Deskmate] I took over the window you were using and now hand it back to you. It may have changed "
  + "while I had it: call claim_control once, look at it again before you act, then carry on with the task.";
/** The person's answers when the agent handed them a window: to work in front of its app, or after a step of theirs. */
const FOREGROUND_YES = "[Deskmate] Yes: you may work in front of that app until this turn ends. Call claim_control "
  + "once, then try again.";
const FOREGROUND_NO = "[Deskmate] No: don't work in front of that app. Call claim_control once, then carry on in the "
  + "background, or tell me what you couldn't do.";
const STEP_DONE = "[Deskmate] I did what you asked in the window you handed me and hand it back to you. Call "
  + "claim_control once, look at it again before you act, then carry on with the task.";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class Task {
  readonly started = Date.now();
  /** The task's name: its first message, until the agent names the conversation (claude-agent-acp sends the title
   * Claude Code gives a session, a few seconds after the first message). */
  readonly title = signal("");
  /** The person named the task themselves: the agent's titles no longer change it. */
  private renamed = false;
  readonly state = signal<TaskState>("starting");
  readonly items = signal<Item[]>([]);
  readonly live = signal<Live | null>(null);
  readonly approval = signal<Approval | null>(null);
  readonly queue = signal<string[]>([]);
  readonly error = signal<string | null>(null);
  /** When the agent last showed something (s). */
  readonly activeAt = signal(Date.now() / 1000);
  /** The window the agent works in (its latest driver call's). */
  readonly window = signal<AgentWindow | null>(null);
  /** This task's tag on its agent's driver connection: our driver reports where the agent works under it,
   * and ends its turn there by it. Tasks from before a hot update have none. */
  readonly tag = `deskmate-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  /** The driver sessions its agent named: the backend lists them under Terminal sessions as well. */
  readonly driverSessions = signal<string[]>([]);
  /** The person took the window over: the agent waits for Resume agent. */
  readonly held = signal(false);
  /** The agent's own id for this conversation, once it has one: the backend lists the same conversation under it. */
  readonly agentSession = signal<string | null>(null);
  /** The session's settings as its agent reported them (ACP config options): the model and its effort among them. */
  readonly configOptions = signal<ConfigOption[] | null>(null);
  /** A model the person picked that the session hasn't taken yet: the picker shows it at once, the session takes it
   * when the running turn ends. */
  readonly pickedModel = signal<string | null>(null);

  private conn: AcpConnection | null = null;
  private sessionId: string | null = null;
  /** The first message, one line: the task's name until the agent names it, and again if the agent takes its name back. */
  private firstMessage = "";
  private readonly convo: Conversation = newConversation(homedir());
  private reply: ((result: unknown) => void) | null = null;
  /** The form the agent waits on (reply answers it): its questions, the one on show, the answers so far. */
  private form: { questions: FormQuestion[]; at: number; content: Record<string, unknown> } | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private working = false;
  private closing = false;
  private askedAt = 0;
  /** A hand back that waits for the stopped turn to end. */
  private resumeNext: string | null = null;
  /** The running turn was stopped by Take over, whose note says so. */
  private stoppedByTakeOver = false;
  /** The session taking a pick (modelToSession): the next message waits for it. */
  private modelChange: Promise<void> | null = null;
  /** Resume telling our driver about the windows the person handed back: the next message waits for it. */
  private handBack: Promise<void> | null = null;
  /** The driver's hold of the window for the person, on its way since Take over. */
  private holding: Promise<void> | null = null;

  constructor(readonly id: string, readonly kind: AgentKind) {}

  get agentName(): string {
    return AGENT_LABELS[this.kind];
  }

  /** Starts the agent, then sends it the first message. */
  async begin(text: string) {
    // Long enough for the header; the sidebar and the watch bar cut it to their width.
    this.firstMessage = oneLine(text, 120);
    this.title.set(this.firstMessage);
    addUser(this.convo, text, Date.now());
    this.working = true;
    this.flush(true);
    try {
      await this.connect();
    } catch (error) {
      this.fail(error);
      return;
    }
    await this.turn(text);
  }

  /** The person's next message: sent now, or queued while the agent works. While they hold the window,
   * sending hands it back with the message, as Resume agent does. */
  send(text: string) {
    const state = this.state();
    if (state === "failed" || state === "ended") return;
    if (this.held()) {
      this.resume(text);
      return;
    }
    if (this.working) {
      this.queue.set([...this.queue(), text]);
      return;
    }
    addUser(this.convo, text, Date.now());
    void this.turn(text);
  }

  /** Takes a queued message back out. */
  unqueue(index: number) {
    this.queue.set(this.queue().filter((_, i) => i !== index));
  }

  /** Stops the turn: what's queued is dropped, an open question answered "cancelled". */
  stop() {
    if (!this.working || !this.conn || !this.sessionId) return;
    this.queue.set([]);
    this.answer(null);
    this.conn.notify("session/cancel", { sessionId: this.sessionId });
  }

  /** The person takes the window over: the turn stops where it is, and the agent waits until Resume agent.
   * Queued messages stay, to go with the hand back. */
  takeOver() {
    const state = this.state();
    if (this.held() || state === "failed" || state === "ended") return;
    this.held.set(true);
    // The driver holds the window for the person too: a call already on its way is refused instead of acting, and
    // their own presses there don't ask again whether they are taking over.
    const w = this.window();
    if (w) this.holding = sendControl({ pid: w.pid, window_id: w.windowId }, "take").then(() => {}, () => {});
    addNote(this.convo, `You took over. ${this.agentName} waits until you press Resume agent.`, Date.now());
    if (this.working && this.conn && this.sessionId) {
      this.stoppedByTakeOver = true;
      this.answer(null);
      this.conn.notify("session/cancel", { sessionId: this.sessionId });
    }
    this.flush(true);
  }

  /** The person hands the window back: the agent looks again and carries on, with their message if they wrote one. */
  resume(text = "") {
    if (!this.held()) return;
    const said = [...this.queue(), text].filter((t) => t.trim());
    batch(() => {
      this.held.set(false);
      this.queue.set([]);
    });
    for (const t of said) addUser(this.convo, t, Date.now());
    addNote(this.convo, `You handed the window back to ${this.agentName}.`, Date.now());
    this.handBackWindows();
    const prompt = [HAND_BACK, ...said].join("\n\n");
    this.flush(true);
    if (this.working) this.resumeNext = prompt; // the stopped turn is still ending
    else void this.turn(prompt);
  }

  /** The person names the task; an empty name gives it back to the agent's titles. */
  rename(name: string) {
    const named = oneLine(name, 120);
    this.renamed = !!named;
    this.title.set(named || this.firstMessage);
  }

  /** The person answers the agent that handed them `held`: for reason `foreground`, whether it may work in front of
   * that app this turn (`allow`); for any other reason, that they did the step (`done`). Either way the agent hears
   * it and carries on. */
  answerHandOff(held: Held, answer: "allow" | "deny" | "done") {
    const action: ControlAction = answer === "allow" ? "allow_foreground" : answer === "deny" ? "deny_foreground" : "release";
    void sendControl({ ns: held.ns, pid: held.pid, window_id: held.window_id }, action).catch(() => undefined);
    const note = answer === "allow" ? `You let ${this.agentName} work in front of the window this turn.`
      : answer === "deny" ? `You kept ${this.agentName} in the background.`
      : `You handed the window back to ${this.agentName}.`;
    addNote(this.convo, note, Date.now());
    this.flush(true);
    const prompt = answer === "allow" ? FOREGROUND_YES : answer === "deny" ? FOREGROUND_NO : STEP_DONE;
    if (this.working) this.resumeNext = prompt; // the turn that asked is still ending
    else void this.turn(prompt);
  }

  /** Ends the agent's process. */
  close() {
    this.closing = true;
    this.conn?.kill();
  }

  /** The person's answer to the agent's question: one of its options, or null to refuse it. */
  answer(optionId: string | null) {
    const reply = this.reply;
    if (!reply) return;
    this.reply = null;
    const form = this.form;
    this.form = null;
    batch(() => {
      this.approval.set(null);
      if (this.working) this.state.set("working");
    });
    // A question still open when the turn stops, or another comes, is withdrawn.
    if (form) reply({ action: "cancel" });
    else reply({ outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } });
  }

  /** The person's answer to the question on show: the next question of the form comes, or the form goes back with
   * every answer. null is Skip: the agent hears that the person passed on it. */
  choose(index: number | null) {
    const form = this.form;
    const reply = this.reply;
    if (!form || !reply) return;
    const question = form.questions[form.at];
    if (index !== null && question?.choices[index]) form.content[question.key] = question.choices[index].value;
    form.at += 1;
    if (index !== null && form.at < form.questions.length) {
      this.showQuestion();
      return;
    }
    this.form = null;
    this.reply = null;
    batch(() => {
      this.approval.set(null);
      if (this.working) this.state.set("working");
    });
    reply(index === null ? { action: "decline" } : { action: "accept", content: form.content });
  }

  private showQuestion() {
    const form = this.form;
    const question = form?.questions[form.at];
    if (!form || !question) return;
    const of = form.questions.length > 1 ? `Question ${form.at + 1} of ${form.questions.length}` : "";
    batch(() => {
      this.approval.set({ what: question.text, detail: of, options: [], choices: question.choices.map((c) => c.label) });
      this.state.set("asking");
    });
  }

  /** The person picked one of its agent's models, with an effort or with the model's own. The model keeps that
   * effort from then on, and the next task of this agent starts on both. While the agent works, the running turn
   * keeps its model, and a message queued meanwhile goes out on the new one: the session takes the pick when the
   * turn ends, before anything else, so no answer changes model partway. */
  pickModel(model: string, effort: string | null = null) {
    pickModelFor(this.kind, model, effort, this.configOptions() ?? cachedOptions(this.kind));
    this.pickedModel.set(model);
    if (!this.working) void this.modelToSession(model);
  }

  private async connect() {
    const cwd = await ensureWorkDir();
    // The app's `deskmate` command goes first on the agent's PATH (not for the scripted test agent).
    const shimDir = this.kind === "test" ? null : await ensureDriverShim().catch(() => null);
    const launch = launchOf(this.kind, shimDir);
    if (!launch) throw new Error(`${this.agentName} isn't installed on this Mac`);
    const conn = new AcpConnection(launch.command, launch.args, cwd);
    this.conn = conn;
    conn.onNotification = (method, params) => this.notified(method, params);
    conn.onRequest = (method, params, onWithdrawn) => this.requested(method, params, onWithdrawn);
    conn.onExit = () => this.exited();
    await conn.request("initialize", {
      protocolVersion: 1,
      // Forms: the questions an agent asks the person (Claude's AskUserQuestion), shown in the approval sheet.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
      clientInfo: { name: "deskmate", title: "Deskmate", version: manifest.version },
    }, 30_000);
    const params = await sessionParams(this.kind, cwd, this.tag ?? null);
    const session = await conn.request<{ sessionId: string; configOptions?: ConfigOption[] }>("session/new", params, 60_000);
    this.sessionId = session.sessionId;
    this.agentSession.set(session.sessionId);
    this.takeOptions(session.configOptions);
    await this.applyPreferredOptions();
  }

  /** The new session takes the model picked for its agent, then that model's own effort: an agent may offer other
   * efforts once the model changed. A setting the agent doesn't take stays as the session had it. */
  private async applyPreferredOptions() {
    let wantedModel = preferredModel(this.kind);
    const start = modelOption(this.configOptions());
    // The picker has no "default", which names no model: a session on it shows and runs the model the agent names
    // for it, or where it names none, the model the picker shows in its place, so the label is what runs.
    if (start && (wantedModel || start.currentValue) === DEFAULT_MODEL && !namedDefault(start)) {
      wantedModel = concreteModel(start, DEFAULT_MODEL);
    }
    for (const id of [MODEL_OPTION, ...EFFORT_OPTIONS]) {
      const options = this.configOptions();
      const option = options?.find((o) => o.id === id);
      if (!option) continue;
      const models = modelOption(options);
      const model = models ? concreteModel(models, models.currentValue) : wantedModel;
      const wanted = id === MODEL_OPTION ? wantedModel : effortFor(this.kind, model);
      if (wanted && wanted !== option.currentValue && optionValues(option).includes(wanted)) {
        try {
          await this.setSessionOption(id, wanted);
        } catch {
          // the session keeps its own
        }
      }
    }
  }

  /** The session takes a picked model, then that model's own effort. One change at a time, in order; the next
   * message waits for them (turn). */
  private modelToSession(model: string): Promise<void> {
    const session = this.sessionId;
    const change = async () => {
      if (session && this.sessionId === session && this.conn && !this.conn.ended) {
        try {
          if (modelOption(this.configOptions())?.currentValue !== model) await this.setSessionOption(MODEL_OPTION, model);
          const after = effortOption(this.configOptions());
          const wanted = after && effortFor(this.kind, model);
          if (after && wanted && wanted !== after.currentValue && optionValues(after).includes(wanted)) {
            await this.setSessionOption(after.id, wanted);
          }
        } catch (error) {
          addNote(this.convo, `Could not change the model: ${oneLine(message(error), 300)}`, Date.now());
          this.flush(true);
        }
      }
      if (this.pickedModel() === model) this.pickedModel.set(null);
    };
    const run = (this.modelChange ?? Promise.resolve()).then(change);
    this.modelChange = run;
    void run.then(() => {
      if (this.modelChange === run) this.modelChange = null;
    });
    return run;
  }

  private async setSessionOption(configId: string, value: string) {
    const { conn, sessionId } = this;
    if (!conn || !sessionId) return;
    const result = await conn.request<{ configOptions?: ConfigOption[] } | null>("session/set_config_option",
      { sessionId, configId, value }, 30_000);
    if (this.sessionId !== sessionId) return;
    if (result?.configOptions?.length) this.takeOptions(result.configOptions);
    else this.takeOptions(this.configOptions()?.map((o) => (o.id === configId ? { ...o, currentValue: value } : o)));
  }

  /** The settings the session reported: the picker shows them, and keeps them for the agent's next tasks. */
  private takeOptions(options: ConfigOption[] | null | undefined) {
    if (!Array.isArray(options) || !options.length) return;
    this.configOptions.set(options);
    keepOptions(this.kind, options);
  }

  private async turn(text: string) {
    const conn = this.conn;
    if (!conn || !this.sessionId) return;
    this.working = true;
    this.state.set("working");
    promptSent(this.convo, Date.now());
    this.flush(true);
    let stopReason: string | null = null;
    try {
      // A model picked meanwhile goes to the session first: this message runs on it.
      if (this.modelChange) await this.modelChange;
      // The windows the person handed back are settled first, so the agent's first look enlarges a moved one.
      if (this.handBack) await this.handBack;
      const result = await conn.request<{ stopReason?: string } | null>("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      });
      stopReason = result?.stopReason ?? null;
    } catch (error) {
      if (conn.ended) return; // exited() closed the turn
      addNote(this.convo, `Error: ${oneLine(message(error), 300)}`, Date.now());
    }
    this.working = false;
    this.answer(null);
    // A turn the person's Take over stopped says so already.
    const quiet = this.stoppedByTakeOver && stopReason === "cancelled";
    this.stoppedByTakeOver = false;
    endTurn(this.convo, Date.now(), quiet ? null : stopReason);
    this.state.set("idle");
    this.flush(true);
    // A model picked during the turn goes to the session now, however the turn ended, ahead of what goes next.
    const picked = this.pickedModel();
    if (picked) void this.modelToSession(picked);
    const next = this.resumeNext;
    this.resumeNext = null;
    if (next) {
      void this.turn(next);
      return;
    }
    const queued = this.queue();
    if (queued.length && stopReason !== "cancelled" && !this.held()) {
      this.queue.set(queued.slice(1));
      addUser(this.convo, queued[0], Date.now());
      void this.turn(queued[0]);
      return;
    }
    // The agent is done for now: our driver puts back the windows it enlarged for it. Not while the person holds
    // one after Take over: resizing it would void the frame they act on, and Resume goes on in it.
    if (!quiet && !this.held()) this.returnWindows();
  }

  /** The agent is gone while the person holds its window: the driver lets go of it, so no later agent is refused
   * there. */
  private letGo() {
    const w = this.window();
    const holding = this.holding;
    this.holding = null;
    if (!w || !this.held()) return;
    void (holding ?? Promise.resolve()).then(() => sendControl({ pid: w.pid, window_id: w.windowId }, "release"))
      .catch(() => {});
  }

  private returnWindows() {
    const windows = (this.convo.borrowed ??= []).splice(0);
    for (const w of windows) void returnWindow(w.pid, w.windowId).catch(() => {});
    // By the task's tag, the driver gives back the rest too (windows its scripts read) and stops counting them as
    // the agent's, so the person's input there no longer pauses anything.
    if (this.tag) void agentDone(this.tag).catch(() => {});
  }

  /** Where our driver saw this task's agent work last, by its tag: the window of an agent that works
   * through scripts, which name no window, and the latest one whatever it calls. */
  driverSaw(agents: DriverAgent[]) {
    const tag = this.tag;
    const latest = tag ? agents.find((a) => a.tag === tag) : undefined;
    if (!latest) return;
    const c = this.convo;
    if (latest.pid === c.window?.pid && latest.window_id === c.window?.windowId) return;
    c.window = { pid: latest.pid, windowId: latest.window_id };
    this.window.set({ ...c.window });
  }

  /** After Take over: a window the person moved or resized gets enlarged again on the agent's next look (kept
   * the person's size, it may be covered and stop drawing); one they left alone stays as it is. The agent's turn
   * waits for this, 2 s at most. */
  private handBackWindows() {
    const windows = this.convo.borrowed ?? [];
    const held = this.window();
    const holding = this.holding;
    this.holding = null;
    if (!windows.length && !held) return;
    const settled = Promise.all([
      ...windows.map((w) => returnWindow(w.pid, w.windowId, true).catch(() => null)),
      // The driver lets go of the window (after its take, if that is still on its way); the agent claims it again.
      held ? (holding ?? Promise.resolve()).then(() => sendControl({ pid: held.pid, window_id: held.windowId }, "release"))
        .catch(() => null) : null,
    ]);
    const done: Promise<void> = Promise.race([settled, new Promise((ok) => setTimeout(ok, 2000))]).then(() => {
      if (this.handBack === done) this.handBack = null;
    });
    this.handBack = done;
  }

  private notified(method: string, params: unknown) {
    if (method !== "session/update") return;
    const p = params as { sessionId?: string; update?: unknown };
    if (this.sessionId && p.sessionId && p.sessionId !== this.sessionId) return;
    const update = p.update as
      { sessionUpdate?: string; configOptions?: ConfigOption[]; title?: string | null } | null | undefined;
    if (update?.sessionUpdate === "config_option_update") {
      this.takeOptions(update.configOptions);
      return;
    }
    if (update?.sessionUpdate === "session_info_update") {
      // A title the agent gave the conversation names the task; null takes it back. No title: nothing changed.
      if (update.title !== undefined && !this.renamed) this.title.set(oneLine(update.title, 120) || this.firstMessage);
      return;
    }
    if (applyUpdate(this.convo, p.update, Date.now())) this.flush();
  }

  private requested(method: string, params: unknown, onWithdrawn: OnWithdrawn): Promise<unknown> {
    if (method === "elicitation/create") return this.asked(params, onWithdrawn);
    if (method !== "session/request_permission") return Promise.reject(new RpcError(-32601, `${method} is not supported`));
    const p = params as { toolCall?: { toolCallId?: string; title?: string }; options?: PermissionOption[] };
    this.answer(null); // one question at a time: an older one still open is refused
    const call = p.toolCall ?? {};
    const what = describeCall(this.convo, call);
    const detail = call.title && call.title !== what && !/^mcp__/.test(call.title) ? call.title : "";
    return new Promise((resolve) => {
      this.reply = resolve;
      this.askedAt = Date.now() / 1000;
      this.dropWhenWithdrawn(onWithdrawn, resolve);
      batch(() => {
        this.approval.set({ what, detail, options: Array.isArray(p.options) ? p.options : [] });
        this.state.set("asking");
      });
      this.flush(true);
    });
  }

  /** The agent asks the person something with a form (ACP elicitation/create): Claude's AskUserQuestion, Codex's and
   * agy's own question tools, as each does before a step that can't be undone. Its questions come one at a time in
   * the approval sheet. A form no button can answer is declined: the agent hears the person passed on it. */
  private asked(params: unknown, onWithdrawn: OnWithdrawn): Promise<unknown> {
    const p = params as { mode?: string; message?: string; requestedSchema?: FormSchema };
    const questions = p.mode === "form" ? formQuestions(p.requestedSchema, p.message ?? "", QUESTION_IN[this.kind]) : [];
    if (!questions.length) return Promise.resolve({ action: "decline" });
    this.answer(null); // one question at a time: an older one still open is refused
    this.form = { questions, at: 0, content: {} };
    return new Promise((resolve) => {
      this.reply = resolve;
      this.askedAt = Date.now() / 1000;
      this.dropWhenWithdrawn(onWithdrawn, resolve);
      this.showQuestion();
      this.flush(true);
    });
  }

  /** The agent took its question back (codex-acp does when Codex's turn ends with it unanswered): the sheet goes,
   * as it would for a question the person no longer can answer. */
  private dropWhenWithdrawn(onWithdrawn: OnWithdrawn, reply: (value: unknown) => void) {
    onWithdrawn(() => {
      if (this.reply === reply) this.answer(null);
    });
  }

  private exited() {
    this.letGo();
    if (this.reply) {
      this.reply = null;
      this.approval.set(null);
    }
    const wasWorking = this.working;
    this.working = false;
    endTurn(this.convo, Date.now(), null);
    if (this.closing) {
      this.state.set("ended");
    } else if (this.state() !== "failed") {
      const why = this.conn?.stderrTail() || "it gave no reason";
      addNote(this.convo, `${this.agentName} exited${wasWorking ? " before finishing this turn" : ""}: ${oneLine(why, 300)}`, Date.now());
      batch(() => {
        this.error.set(why);
        this.state.set("failed");
      });
    }
    this.flush(true);
  }

  private fail(error: unknown) {
    this.working = false;
    const tail = this.conn?.stderrTail() ?? "";
    const why = message(error) + (tail ? `\n${tail}` : "");
    endTurn(this.convo, Date.now(), null);
    addNote(this.convo, `Couldn't start ${this.agentName}: ${oneLine(why, 300)}`, Date.now());
    batch(() => {
      this.error.set(why);
      this.state.set("failed");
    });
    this.flush(true);
    this.closing = true;
    this.conn?.kill();
  }

  /** Shows the conversation as it is: at most every FLUSH_MS while the agent streams, at once with `now`. */
  private flush(now = false) {
    if (now) {
      if (this.flushTimer) clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this.publish();
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.publish();
    }, FLUSH_MS);
  }

  private publish() {
    batch(() => {
      this.items.set(this.convo.items.slice());
      const state = this.state();
      this.live.set(state === "asking" ? { phase: "tool", since: this.askedAt, label: `Waiting for your approval: ${this.approval()?.what ?? ""}` }
        : state === "starting" && this.working ? { phase: "think", since: this.started / 1000, label: `Starting ${this.agentName}` }
        : liveOf(this.convo, this.working));
      this.activeAt.set(Date.now() / 1000);
      const w = this.convo.window;
      const was = this.window();
      if (w && (w.pid !== was?.pid || w.windowId !== was?.windowId)) this.window.set({ ...w });
      if (this.convo.driverSessions.length !== this.driverSessions().length) {
        this.driverSessions.set(this.convo.driverSessions.slice());
      }
    });
  }
}

const tasks = signal<Task[]>([]);
let made = 0;

/** The tasks, newest first. */
export const taskList = () => tasks();
export const findTask = (id: string) => tasks().find((t) => t.id === id) ?? null;

export function startTask(kind: AgentKind, text: string): Task {
  const task = new Task(`task-${++made}`, kind);
  tasks.set([task, ...tasks()]);
  void task.begin(text);
  return task;
}

/** Ends every agent the app started (the app is going away). */
export function closeTasks() {
  for (const task of tasks()) task.close();
}
