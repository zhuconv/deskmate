import { cleanup, effect, mount, signal, untracked, View, type InputRef, type PressEvent, type Signal, type ViewRef } from "nsh";
import { TitleBar } from "nsh/base";
import { isAvailable, Window } from "nsh/desktop";
import { sizeToken, space, TextLabel, textRecipe, token, UiTheme } from "./src/obf/appearance";
import { Composer, ComposerInput } from "./src/obf/composer";
import { Button, IconButton } from "./src/obf/controls";
import { FlowBody, flowSize } from "./src/obf/conversation";
import { ChatComposerQueue, ChatComposerQueueItem } from "./src/obf/flowChat";
import { Icon } from "./src/obf/icon";
import { IconCircleButton } from "./src/obf/iconCircleButton";
import { AGENT_LABELS, offeredKinds, type AgentKind } from "./src/acp/agents";
import { LiveBanner, ToolbarLive, useLive, type Live } from "./src/LiveCard";
import { Input } from "./src/obf/forms";
import { notice, renaming } from "./src/taskMenu";
import { ModelPicker } from "./src/ModelPicker";
import { pickedKind } from "./src/acp/options";
import { afterWindowButtons, loadSidebar, mainOpen, setUpMenuBar, sidebarOpen, TOOLBAR, WindowControls } from "./src/chrome";
import { SettingsWindow } from "./src/Settings";
import { Sidebar } from "./src/Sidebar";
import { COLUMN, Transcript } from "./src/Transcript";
import { sessionTitle } from "./src/format";
import { appearance } from "./src/theme";
import {
  agentWindows, backendProblem, chatNote, choosingNew, currentAgent, newTask, shownAgent, shownTask, startFollowing,
} from "./src/store";
import { followFront } from "./src/watch";
import type { Approval } from "./src/tasks";
import { WatchBar } from "./src/WatchBar";

/** The toolbar over the conversation, as a macOS app's: what is shown and where its agent works, then the agent's
 * state and the controls for its window. Dragging it moves the window. */
function Toolbar(props: { live: Live }) {
  const task = () => shownTask();
  const agent = () => currentAgent();
  // Renaming the task on show: its name in a field, Return keeps it, leaving the field drops it.
  const editing = () => !!task() && renaming() === task()!.id;
  const draft = signal("");
  let nameField: InputRef | null = null;
  // The title is kept out of the title bar's window drag, so its presses are its own: a press the system counts as
  // a double click renames the task. Told on the press going down: a double click's second press never ends in
  // onPress. A drag still selects the title: in a selectable view, a press that moves past 10 points selects text.
  const renameOnDoubleClick = (e: PressEvent) => {
    const t = task();
    if (t && !editing() && e.clickCount >= 2) renaming.set(t.id);
  };
  effect(() => {
    if (!editing()) return;
    draft.set(untracked(() => task()!.title()));
    // The field takes the keyboard once it is in the window, its name selected to type over.
    setTimeout(() => nameField?.focus(), 50);
  });
  const title = () => {
    const t = task();
    if (t) return t.title();
    const a = agent();
    return a ? sessionTitle(a) : choosingNew() ? "New task" : "Deskmate";
  };
  const subtitle = () => {
    const said = notice();
    if (said && said.id === task()?.id) return said.text;
    if (!task() && !agent()) return choosingNew() ? "Pick an agent and say what to do" : "";
    const where = props.live.where();
    return [props.live.who(), task() ? "" : "terminal session", where ? `in ${where}` : ""].filter(Boolean).join(" · ");
  };
  return (
    <TitleBar style={{ height: TOOLBAR, flexShrink: 0, alignItems: "center", gap: space(3), paddingRight: space(4),
      paddingLeft: sidebarOpen() ? space(4) : afterWindowButtons(),
      borderBottomWidth: sizeToken("border.width.default"), borderBottomColor: token("color.border.subtle") }}>
      {/* With the sidebar hidden, its toggle and the ⋯ menu move here, after macOS's window buttons. */}
      <If when={!sidebarOpen()}>
        <WindowControls />
      </If>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        {/* The title, as a file's name in the Finder: a drag across it selects it to copy, a double click renames
            the task (its row in the sidebar has the menu that renames it or copies its title or session id). As
            wide as its text, so the rest of the bar still drags the window. */}
        <View testID="task-title" selectable desktop={{ windowDrag: false }} onPressDown={renameOnDoubleClick}
          style={{ alignSelf: editing() ? "stretch" : "flex-start", maxWidth: "100%" }}>
          <If when={editing()} else={
            <TextLabel style={{ ...textRecipe("type.flow.control"), fontWeight: "600", numberOfLines: 1, textOverflow: "ellipsis" }}>
              {title()}
            </TextLabel>
          }>
            <Input testID="rename-task" label="Task name" size="sm" autoFocus value={draft()}
              inputRef={(ref) => { nameField = ref; }}
              selectTextOnFocus
              onValueChange={(value) => draft.set(value)}
              onSubmit={() => { task()?.rename(draft()); renaming.set(null); }}
              onBlur={() => renaming.set(null)} />
          </If>
        </View>
        <If when={subtitle()}>
          <TextLabel tone="secondary" style={{ ...textRecipe("type.flow.meta"), numberOfLines: 1, textOverflow: "ellipsis" }}>
            {subtitle()}
          </TextLabel>
        </If>
      </View>
      <If when={task() || agent()}>
        <ToolbarLive live={props.live} />
      </If>
    </TitleBar>
  );
}

const OPTION_WORDS: Record<string, string> = {
  allow_once: "Allow", allow_always: "Always allow", reject_once: "Deny", reject_always: "Always deny",
};
// macOS puts the default button last: refusals first, then Always allow, then Allow.
const OPTION_ORDER: Record<string, number> = { reject_always: 0, reject_once: 1, allow_always: 2, allow_once: 3 };

/** The agent asks before a step: a sheet that slides down from the toolbar, with the agent's own options. Or it asks
 * the person a question (before a step that can't be undone, say): the question and its answers, and Skip. */
function ApprovalSheet(props: {
  approval: () => Approval; who: string; onAnswer: (optionId: string | null) => void; onChoose: (index: number | null) => void;
}) {
  const options = () => props.approval().options.slice().sort((a, b) => (OPTION_ORDER[a.kind] ?? 1.5) - (OPTION_ORDER[b.kind] ?? 1.5));
  const choices = () => props.approval().choices;
  const heading = () => (choices()
    ? `${props.who} asks: ${props.approval().what}`
    : `${props.who} asks to ${props.approval().what.replace(/^./, (c) => c.toLowerCase())}`);
  return (
    <View style={{ position: "absolute", top: TOOLBAR, left: 0, right: 0, alignItems: "center", zIndex: 10 }}>
      <View role="alertdialog" accessibilityLabel="Approval" testID="approval"
        style={{ width: 460, maxWidth: "90%", gap: space(2), paddingHorizontal: space(5), paddingTop: space(4), paddingBottom: space(4),
          backgroundColor: token("color.surface.raised"), borderWidth: sizeToken("border.width.default"), borderTopWidth: 0,
          borderColor: token("color.border.default"), borderBottomLeftRadius: sizeToken("radius.lg"),
          borderBottomRightRadius: sizeToken("radius.lg"), boxShadow: token("shadow.overlay") }}>
        <TextLabel style={{ ...textRecipe("type.flow.control"), fontWeight: "600" }}>{heading()}</TextLabel>
        <If when={props.approval().detail}>
          <TextLabel tone="secondary" style={textRecipe("type.flow.support")}>{props.approval().detail}</TextLabel>
        </If>
        <If when={choices()} else={
          <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: space(2), paddingTop: space(1) }}>
            <If when={options().length} else={<Button label="Deny" size="sm" onPress={() => props.onAnswer(null)} />}>
              <Each of={options()} key={(option) => option.optionId}>
                {(option) => (
                  <Button label={OPTION_WORDS[option().kind] ?? option().name} size="sm"
                    variant={option().kind === "allow_once" ? "primary" : "outline"}
                    onPress={() => props.onAnswer(option().optionId)} />
                )}
              </Each>
            </If>
          </View>
        }>
          {(list) => (
            // The agent's answers in its own order, none made the default: going ahead is the person's call.
            <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: space(2), paddingTop: space(1) }}>
              <Button label="Skip" size="sm" variant="ghost" onPress={() => props.onChoose(null)} />
              <Each of={list().map((label, index) => ({ label, index }))} key={(c) => `${c.index}:${c.label}`}>
                {(c) => <Button label={c().label} size="sm" variant="outline" onPress={() => props.onChoose(c().index)} />}
              </Each>
            </View>
          )}
        </If>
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
    return working() ? `Reply… ${task()!.agentName} reads it after this turn` : `Message ${task()?.agentName ?? "the agent"}`;
  };
  // Each slot is made once and handed over as it is: OpenBitFun's composer reads its slots more than once, and a
  // slot written inline would make a new button on every read, so a press could land on a stale one.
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
  // The agent, model and effort: a new task's agent, or the task's model and effort.
  const composerBox = signal<ViewRef | null>(null);
  const agentChoice = (
    <ModelPicker task={() => (choosingNew() ? null : task())} kind={newKind} onKind={(next) => kind.set(next)} kinds={kinds}
      anchor={composerBox} />
  );
  let field: InputRef | null = null;
  const editor = (
    <ComposerInput ref={(node) => { field = node; }} value={draft()} onChange={({ value }) => draft.set(value)} multiline
      submitBehavior="submit" readonly={!canWrite()} onSubmit={submit} placeholder={placeholder()}
      accessibilityLabel="Task for the agent" testID="composer" />
  );
  // New task gives the box the keyboard, to type the task straight away. Coming from a task it is the same box, so
  // nothing focuses it by itself; the moment's wait lets a menu that chose New task give the window back the keyboard.
  effect(() => {
    if (choosingNew()) setTimeout(() => field?.focus(), 50);
  });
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
      <Composer variant="chat" queue={queue} startActions={agentChoice} editor={editor} endActions={sendOrStop} />
    </View>
  );
}

/** The message box may grow wider than the conversation's column, so it sits close to the window's edges. */
const COMPOSER = 800;

const SUGGESTIONS = ["Fill in the expense form in Expenses", "Tidy up my Downloads folder", "Check whether Bluetooth is on"];

// Keep the draft and agent choice when switching to a terminal session, but unmount the input and picker.
function ConversationFooter() {
  const draft = signal("");
  const kind = signal<AgentKind | null>(null);
  return (
    <View style={{ width: "100%", maxWidth: COMPOSER, alignSelf: "center", gap: space(3), flexShrink: 0,
      paddingHorizontal: space(3), paddingBottom: space(3) }}>
      <If when={choosingNew() || !!shownTask()} else={
        <If when={shownAgent()}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), paddingTop: space(3),
            borderTopWidth: sizeToken("border.width.default"), borderTopColor: token("color.border.subtle") }}>
            <Icon name="terminal" size="sm" tone="muted" />
            <TextLabel tone="secondary" style={textRecipe("type.flow.support")}>Started in a terminal · view only</TextLabel>
          </View>
        </If>
      }>
        <TaskComposer draft={draft} kind={kind} />
      </If>
      <If when={choosingNew()}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space(2) }}>
          <Each of={SUGGESTIONS} key={(s) => s}>
            {(s) => (
              <View role="button" accessibilityLabel={s()} onPress={() => draft.set(s())}
                style={{ paddingHorizontal: space(3), height: space(6) + 2, justifyContent: "center", cursor: "pointer",
                  borderRadius: sizeToken("radius.pill"), borderWidth: sizeToken("border.width.default"),
                  borderColor: token("color.border.subtle") }}
                hoverStyle={{ backgroundColor: token("color.action.quiet.hover") }}>
                <TextLabel tone="secondary" style={textRecipe("type.flow.meta")}>{s()}</TextLabel>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function Welcome() {
  return (
    <View style={{ alignItems: "center", gap: space(2), paddingHorizontal: space(6), paddingBottom: space(5) }}>
      <TextLabel heading={1} style={{ ...textRecipe("type.flow.pageTitle"), textAlign: "center" }}>What should an agent do?</TextLabel>
      <TextLabel tone="secondary" style={{ ...textRecipe("type.body.sm"), textAlign: "center",
        maxWidth: sizeToken("control.askUser.descriptionMaxWidth") }}>
        It works in the background on this Mac. Watch it any time, or take over.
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

/** The main area beside the sidebar: the toolbar, a banner while the person has the agent's window, the
 * conversation, and the agent's question as a sheet under the toolbar. */
function Main() {
  const live = useLive();
  return (
    <View testID="canvas" style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: token("color.surface.scene") }}>
      <Toolbar live={live} />
      <If when={backendProblem()}>
        <View style={{ flexShrink: 0, paddingHorizontal: space(4), paddingVertical: space(2), backgroundColor: token("color.status.warning.surface"),
          borderBottomWidth: sizeToken("border.width.default"), borderBottomColor: token("color.border.subtle") }}>
          <FlowBody tone="warning">{backendProblem()}</FlowBody>
        </View>
      </If>
      <LiveBanner live={live} />
      <ChatView />
      <If when={shownTask()?.approval()}>
        {(approval) => <ApprovalSheet approval={approval} who={shownTask()?.agentName ?? "The agent"}
          onAnswer={(id) => shownTask()?.answer(id)} onChoose={(index) => shownTask()?.choose(index)} />}
      </If>
    </View>
  );
}

/** A Mac app's layout: the sidebar of tasks and sessions on the window's chrome, the conversation beside it. */
function Shell() {
  return (
    <View style={{ flex: 1, flexDirection: "row", minHeight: 0, backgroundColor: token("color.surface.scene") }}>
      <If when={sidebarOpen()}>
        <Sidebar />
      </If>
      <Main />
    </View>
  );
}

function App() {
  cleanup(startFollowing());
  cleanup(followFront(agentWindows));
  loadSidebar();
  cleanup(setUpMenuBar());
  // The app's windows, declared at the root itself as NSH wants them (a root that returns anything else also gets an
  // empty implicit window): the main one, Settings, and the bar a watch floats under the agent's window.
  return (
    <>
      <Window id="main" title="Deskmate" open={mainOpen()} onOpenChange={(event) => mainOpen.set(event.open)}
        titleBar={{ style: "hidden", height: TOOLBAR }}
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
