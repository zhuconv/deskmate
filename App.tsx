import { cleanup, mount, signal, View, type Signal, type ViewRef } from "nsh";
import { TitleBar } from "nsh/base";
import { isAvailable, Window } from "nsh/desktop";
import { sizeToken, space, TextLabel, textRecipe, token, UiTheme } from "./src/obf/appearance";
import { Composer, ComposerInput } from "./src/obf/composer";
import { Button, IconButton } from "./src/obf/controls";
import { FlowBody, flowSize, ToolCardSurface } from "./src/obf/conversation";
import { ChatComposerQueue, ChatComposerQueueItem } from "./src/obf/flowChat";
import { Icon } from "./src/obf/icon";
import { IconCircleButton } from "./src/obf/iconCircleButton";
import { WorkbenchCanvas, workbenchLayout } from "./src/obf/workbench";
import { AGENT_LABELS, offeredKinds, type AgentKind } from "./src/acp/agents";
import { LiveStrip } from "./src/LiveCard";
import { ModelPicker } from "./src/ModelPicker";
import { pickedKind } from "./src/acp/options";
import { AgentMark, sessionState, taskState, withStatus, type AgentState } from "./src/AgentStatus";
import { loadSidebar, setUpMenuBar, sidebarOpen, WindowControls } from "./src/chrome";
import { SettingsWindow } from "./src/Settings";
import { Sidebar } from "./src/Sidebar";
import { COLUMN, Transcript } from "./src/Transcript";
import { agentName, sessionTitle } from "./src/format";
import { appearance } from "./src/theme";
import {
  agentWindows, backendProblem, chatNote, choosingNew, currentAgent, newTask, shownAgent, shownTask, startFollowing,
} from "./src/store";
import { followFront } from "./src/watch";
import type { Approval } from "./src/tasks";
import { WatchBar } from "./src/WatchBar";

const TITLE_BAR = workbenchLayout.topBarHeight;

/** The canvas's title row: what is shown, and what its agent is doing. */
function heading(): { title: string; detail: string; state: AgentState } {
  const task = shownTask();
  if (task) {
    const state = taskState(task);
    return { title: task.title(), detail: withStatus(task.agentName, state), state };
  }
  const agent = currentAgent();
  if (!agent) return { title: choosingNew() ? "New task" : "Deskmate", detail: "", state: "idle" };
  const state = sessionState(agent);
  return { title: sessionTitle(agent), detail: withStatus(agentName(agent), state), state };
}

function CanvasHeader() {
  return (
    <TitleBar style={{ height: TITLE_BAR, flexShrink: 0, alignItems: "center", gap: space(3), paddingHorizontal: space(4),
      backgroundColor: token("color.surface.scene"), borderBottomWidth: workbenchLayout.chromeBorderWidth,
      borderBottomColor: token("color.border.subtle") }}>
      {/* With the sidebar hidden, its toggle and the ⋯ menu move here, after macOS's window buttons. */}
      <If when={!sidebarOpen()}>
        <WindowControls />
      </If>
      <TextLabel style={{ ...textRecipe("type.heading.card"), flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
        {heading().title}
      </TextLabel>
      <If when={heading().detail}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(1), flexShrink: 0 }}>
          <AgentMark state={heading().state} />
          <TextLabel tone="secondary" style={textRecipe("type.flow.support")}>{heading().detail}</TextLabel>
        </View>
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
    <ToolCardSurface appearance="prominent">
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
        <AgentMark state="asking" />
        <TextLabel style={{ ...textRecipe("type.flow.control"), flex: 1, minWidth: 0 }}>
          {`Needs your approval: ${props.approval().what}`}
        </TextLabel>
      </View>
      <If when={props.approval().detail}>
        <TextLabel tone="secondary" style={textRecipe("type.flow.support")}>{props.approval().detail}</TextLabel>
      </If>
      <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: space(2) }}>
        <If when={options().length} else={<Button label="Deny" size="sm" onPress={() => props.onAnswer(null)} />}>
          <Each of={options()} key={(option) => option.optionId}>
            {(option) => (
              <Button label={OPTION_WORDS[option().kind] ?? option().name} size="sm"
                variant={option().kind === "allow_once" ? "primary" : "outline"}
                leadingIcon={option().kind === "allow_once" ? "check" : undefined}
                onPress={() => props.onAnswer(option().optionId)} />
            )}
          </Each>
        </If>
      </View>
    </ToolCardSurface>
  );
}

function TerminalFooter() {
  return (
    <View style={{ gap: space(2) }}>
      <View style={{ borderRadius: sizeToken("radius.lg"), backgroundColor: token("color.action.neutral.surface") }}>
        <LiveStrip />
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space(1) }}>
        <Icon name="terminal" size="xs" tone="muted" />
        <TextLabel tone="muted" style={textRecipe("type.flow.meta")}>Terminal session · View only</TextLabel>
      </View>
    </View>
  );
}

function TaskComposer(props: { draft: Signal<string>; kind: Signal<AgentKind | null> }) {
  const { draft, kind } = props;
  const kinds = offeredKinds();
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
    <ModelPicker task={() => (choosingNew() ? null : task())} kind={newKind} onKind={(next) => kind.set(next)} kinds={kinds}
      anchor={composerBox} />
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
      size={flowSize("metadataActionSize")}
      iconSize={sizeToken("control.chatComposer.actionIconSize")}
      disabled={!stopping() && !canSend()}
      accessibilityLabel={stopping() ? "Stop" : "Send"}
      tooltip={stopping() ? "Stop this turn" : "Send"}
      onPress={() => (stopping() ? task()?.stop() : submit())}
    />
  );
  return (
    <View ref={(view) => composerBox.set(view)}>
      {/* A new task has no agent or window yet, so nothing for the strip to say. */}
      <Composer variant="chat" queue={queue} contextBar={choosingNew() ? undefined : strip} startActions={agentChoice} editor={editor}
        endActions={sendOrStop} />
    </View>
  );
}

// Keep the draft and agent choice when switching to a terminal, but unmount the input and picker.
function ConversationFooter() {
  const draft = signal("");
  const kind = signal<AgentKind | null>(null);
  return (
    <View style={{ width: "100%", maxWidth: COLUMN, alignSelf: "center", gap: space(2), flexShrink: 0,
      paddingHorizontal: space(6), paddingBottom: space(5) }}>
      <If when={shownTask()?.approval()}>
        {(approval) => <ApprovalCard approval={approval} onAnswer={(id) => shownTask()?.answer(id)} />}
      </If>
      <If when={choosingNew() || !!shownTask()} else={<If when={shownAgent()}><TerminalFooter /></If>}>
        <TaskComposer draft={draft} kind={kind} />
      </If>
    </View>
  );
}

function Welcome() {
  return (
    <View style={{ alignItems: "center", gap: space(2), paddingHorizontal: space(6), paddingBottom: space(6) }}>
      <TextLabel heading={1} style={{ ...textRecipe("type.flow.pageTitle"), textAlign: "center" }}>Give an agent a task</TextLabel>
      <TextLabel tone="secondary" style={{ ...textRecipe("type.body.sm"), textAlign: "center",
        maxWidth: sizeToken("control.askUser.descriptionMaxWidth") }}>
        {"The agent works in the background on this Mac.\nUse Watch to follow along or Take over to pause it."}
      </TextLabel>
    </View>
  );
}

function ChatView() {
  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column",
      justifyContent: choosingNew() ? "center" : "flex-start" }}>
      <If when={!shownTask() && !choosingNew() && chatNote()}>
        <View style={{ maxWidth: COLUMN, width: "100%", alignSelf: "center", paddingHorizontal: space(6), paddingTop: space(2) }}>
          <FlowBody tone="muted">{chatNote()}</FlowBody>
        </View>
      </If>
      <If when={choosingNew()} else={<Transcript />}>
        <Welcome />
      </If>
      <ConversationFooter />
    </View>
  );
}

/** OpenBitFun's workbench: the sidebar on the window's chrome, and the conversation on an inset canvas. */
function Shell() {
  return (
    <View style={{ flex: 1, flexDirection: "row", minHeight: 0, backgroundColor: token("color.surface.workbench") }}>
      <If when={sidebarOpen()}>
        <Sidebar />
      </If>
      <WorkbenchCanvas floating insetTop={workbenchLayout.canvasInset} insetOutside={workbenchLayout.canvasInset}
        insetLeading={sidebarOpen() ? 0 : workbenchLayout.canvasInset} radius={sizeToken("radius.lg")}
        fill={token("color.surface.scene")} border={token("color.border.subtle")} shadow={token("shadow.xs")}
        testID="canvas">
        <CanvasHeader />
        <If when={backendProblem()}>
          <View style={{ marginHorizontal: space(4), marginBottom: space(2), paddingHorizontal: space(3),
            paddingVertical: space(2), borderRadius: sizeToken("radius.md"), backgroundColor: token("color.status.warning.surface") }}>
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
  loadSidebar();
  setUpMenuBar();
  // The app's windows, declared at the root itself as NSH wants them (a root that returns anything else also gets an
  // empty implicit window): the main one, and the bar a watch floats under the agent's window.
  return (
    <>
      <Window id="main" title="Deskmate" titleBar={{ style: "hidden", height: TITLE_BAR }}
        defaultSize={{ width: 1200, height: 820 }} minSize={{ width: 800, height: 560 }} restoreBounds>
        <UiTheme.Provider value={appearance()}>
          <Shell />
        </UiTheme.Provider>
      </Window>
      <SettingsWindow />
      <If when={isAvailable}>
        <WatchBar />
      </If>
    </>
  );
}

mount(App);
