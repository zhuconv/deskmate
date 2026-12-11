import { cleanup, mount, signal, View, type ViewRef } from "nsh";
import { TitleBar } from "nsh/base";
import { isAvailable, Window } from "nsh/desktop";
import { space, TextLabel, token, UiTheme } from "./src/obf/appearance";
import { Composer, ComposerInput } from "./src/obf/composer";
import { IconButton } from "./src/obf/controls";
import { FlowBody } from "./src/obf/conversation";
import { ChatComposerQueue, ChatComposerQueueItem } from "./src/obf/flowChat";
import { IconCircleButton } from "./src/obf/iconCircleButton";
import { ToolCard, toolGlyphs } from "./src/obf/toolCard";
import { WorkbenchCanvas } from "./src/obf/workbench";
import { AGENT_LABELS, offeredKinds, type AgentKind } from "./src/acp/agents";
import { LiveStrip } from "./src/LiveCard";
import { ModelPicker } from "./src/ModelPicker";
import { pickedKind } from "./src/acp/options";
import { sessionStatus, Sidebar, taskStatus } from "./src/Sidebar";
import { Transcript } from "./src/Transcript";
import { agentName, sessionTitle } from "./src/format";
import { appearance } from "./src/theme";
import {
  agentWindows, backendProblem, chatNote, choosingNew, currentAgent, newTask, serverNow, shownTask, startFollowing,
} from "./src/store";
import { followFront } from "./src/watch";
import type { Approval, PermissionOption } from "./src/tasks";
import { WatchBar } from "./src/WatchBar";

const COLUMN = 760;
const TITLE_BAR = 44;

/** The canvas's title row: what is shown, and what its agent is doing. */
function heading(): { title: string; detail: string } {
  const task = shownTask();
  if (task) {
    const status = taskStatus(task);
    return { title: task.title(), detail: status ? `${task.agentName} · ${status}` : task.agentName };
  }
  if (choosingNew()) return { title: "New task", detail: "" };
  const agent = currentAgent();
  if (!agent) return { title: "Agent Watch", detail: "" };
  const name = agentName(agent);
  const status = sessionStatus(agent, serverNow());
  return { title: sessionTitle(agent), detail: status ? `${name} · ${status}` : name };
}

function CanvasHeader() {
  return (
    <TitleBar style={{ height: TITLE_BAR, flexShrink: 0, alignItems: "center", gap: space(2), paddingHorizontal: space(4) }}>
      <TextLabel size={13} weight="600" style={{ flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
        {heading().title}
      </TextLabel>
      <If when={heading().detail}>
        <TextLabel size={13} tone="muted" style={{ flexShrink: 0, numberOfLines: 1 }}>{heading().detail}</TextLabel>
      </If>
    </TitleBar>
  );
}

const OPTION_WORDS: Record<string, string> = {
  allow_once: "Allow", allow_always: "Always allow", reject_once: "Deny", reject_always: "Always deny",
};

/** The agent asks before a step: the step, and the agent's own options for it. */
function ApprovalCard(props: { approval: () => Approval; onAnswer: (optionId: string | null) => void }) {
  const options = () => props.approval().options;
  return (
    <ToolCard
      action={`Needs your approval: ${props.approval().what}`}
      summary={props.approval().detail || undefined}
      status="pending_confirmation"
      attention="prominent"
      glyph={toolGlyphs.info}
      actions={options().length
        ? options().map((o: PermissionOption) => ({
          key: o.optionId,
          label: OPTION_WORDS[o.kind] ?? o.name,
          intent: o.kind === "allow_once" ? "primary" as const : "auxiliary" as const,
          onPress: () => props.onAnswer(o.optionId),
        }))
        : [{ key: "refuse", label: "Deny", onPress: () => props.onAnswer(null) }]}
    />
  );
}

function TaskComposer() {
  const draft = signal("");
  const kinds = offeredKinds();
  // The agent new tasks start: the one picked last (kept across launches once the picks load).
  const kind = signal<AgentKind | null>(null);
  const newKind = () => kind() ?? pickedKind(kinds);
  const task = () => shownTask();
  const state = () => task()?.state();
  const working = () => state() === "starting" || state() === "working" || state() === "asking";
  const held = () => !!task()?.held();
  const canWrite = () => choosingNew() || (!!task() && state() !== "failed" && state() !== "ended");
  const typed = () => !!draft().trim();
  // OpenBitFun's one round button: Stop while the agent works and nothing is typed, else Send.
  const stopping = () => working() && !held() && !typed();
  const canSend = () => typed() && canWrite();
  const submit = () => {
    const text = draft().trim();
    if (!text || !canWrite()) return;
    draft.set("");
    if (choosingNew()) newTask(newKind(), text);
    else task()?.send(text);
  };
  const placeholder = () => {
    if (choosingNew()) return `What should ${AGENT_LABELS[newKind()]} do? Enter sends, Shift+Enter adds a line`;
    if (!task()) return "Sessions started in a terminal are view-only here";
    if (state() === "failed" || state() === "ended") return "This agent has exited. Start a new task.";
    if (held()) return `Reply… sending gives the window back to ${task()!.agentName}`;
    return working() ? "Reply… it's working, so this waits for the turn to end" : "Reply…";
  };
  // Each slot is made once and handed over as it is: OpenBitFun's composer reads its slots more than once, and a
  // slot written inline would make a new strip or button on every read, so a press could land on a stale one.
  const queue = (
    <If when={(task()?.queue().length ?? 0) > 0}>
      <ChatComposerQueue title="Queued until this turn ends" count={task()?.queue().length}>
        <Each of={task()?.queue().map((text, index) => ({ text, index })) ?? []} key={(q) => `${q.index}:${q.text}`}>
          {(q) => (
            <ChatComposerQueueItem label={q().text}
              actions={<IconButton name="close" label="Don't send" size="xs" variant="quiet"
                onPress={() => task()?.unqueue(q().index)} />} />
          )}
        </Each>
      </ChatComposerQueue>
    </If>
  );
  const strip = <LiveStrip />;
  // The agent, model and effort, as zenius picks them: a new task's agent, or the task's model and effort. The
  // picker opens above the whole composer, its live strip included.
  const composerBox = signal<ViewRef | null>(null);
  const agentChoice = (
    <If when={choosingNew() || !!task()}>
      <ModelPicker task={() => (choosingNew() ? null : task())} kind={newKind} onKind={(next) => kind.set(next)} kinds={kinds}
        anchor={composerBox} />
    </If>
  );
  const editor = (
    <ComposerInput value={draft()} onChange={({ value }) => draft.set(value)} multiline submitBehavior="submit"
      readonly={!canWrite()} onSubmit={submit} placeholder={placeholder()} accessibilityLabel="Task for the agent"
      testID="composer" />
  );
  const sendOrStop = (
    <IconCircleButton
      icon={stopping() ? "stop" : "arrow-up"}
      variant={stopping() || canSend() ? "primary" : "subtle"}
      size={28}
      iconSize={14}
      disabled={!stopping() && !canSend()}
      accessibilityLabel={stopping() ? "Stop" : "Send"}
      tooltip={stopping() ? "Stop this turn" : "Send"}
      onPress={() => (stopping() ? task()?.stop() : submit())}
    />
  );
  return (
    <View style={{ width: "100%", maxWidth: COLUMN, alignSelf: "center", gap: space(2), flexShrink: 0,
      paddingHorizontal: space(6), paddingBottom: space(5) }}>
      <If when={task()?.approval()}>
        {(approval) => <ApprovalCard approval={approval} onAnswer={(id) => task()?.answer(id)} />}
      </If>
      <View ref={(view) => composerBox.set(view)}>
        <Composer variant="chat" queue={queue} contextBar={strip} startActions={agentChoice} editor={editor}
          endActions={sendOrStop} />
      </View>
    </View>
  );
}

/** A new task's canvas, as OpenBitFun's welcome: one line of what to do, one of how it goes. */
function Welcome() {
  return (
    <View style={{ flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center", gap: space(2),
      paddingHorizontal: space(6) }}>
      <TextLabel size={22} weight="600" style={{ textAlign: "center" }}>Give an agent a task</TextLabel>
      <TextLabel size={13} tone="secondary" style={{ textAlign: "center", maxWidth: 440 }}>
        It works on this Mac through cua-driver. Watch brings its window to the front, and Take over holds it until you
        hand it back.
      </TextLabel>
    </View>
  );
}

function ChatView() {
  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }}>
      <If when={!shownTask() && !choosingNew() && chatNote()}>
        <View style={{ maxWidth: COLUMN, width: "100%", alignSelf: "center", paddingHorizontal: space(6), paddingTop: space(2) }}>
          <FlowBody tone="muted">{chatNote()}</FlowBody>
        </View>
      </If>
      <If when={choosingNew()} else={<Transcript />}>
        <Welcome />
      </If>
      <TaskComposer />
    </View>
  );
}

/** OpenBitFun's workbench: the sidebar on the window's chrome, and the conversation on an inset canvas. */
function Shell() {
  return (
    <View style={{ flex: 1, flexDirection: "row", minHeight: 0, backgroundColor: token("color.surface.workbench") }}>
      <Sidebar />
      <WorkbenchCanvas floating insetTop={6} insetOutside={6} insetLeading={0} radius={12}
        fill={token("color.surface.scene")} border={token("color.border.subtle")} shadow={token("shadow.xs")}
        testID="canvas">
        <CanvasHeader />
        <If when={backendProblem()}>
          <View style={{ marginHorizontal: space(4), marginBottom: space(2), paddingHorizontal: space(3),
            paddingVertical: space(2), borderRadius: 8, backgroundColor: token("color.status.warning.surface") }}>
            <FlowBody tone="warning">{backendProblem()}</FlowBody>
          </View>
        </If>
        <ChatView />
      </WorkbenchCanvas>
    </View>
  );
}

function App() {
  cleanup(startFollowing());
  cleanup(followFront(agentWindows));
  // The app's windows, declared at the root itself as NSH wants them (a root that returns anything else also gets an
  // empty implicit window): the main one, and the bar a watch floats under the agent's window.
  return (
    <>
      <Window id="main" title="Agent Watch" titleBar={{ style: "hidden", height: TITLE_BAR }}
        defaultSize={{ width: 1200, height: 820 }} minSize={{ width: 800, height: 560 }} restoreBounds>
        <UiTheme.Provider value={appearance()}>
          <Shell />
        </UiTheme.Provider>
      </Window>
      <If when={isAvailable}>
        <WatchBar />
      </If>
    </>
  );
}

mount(App);
