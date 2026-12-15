// The sidebar, as a Mac app's source list: the window's buttons in its top row with the sidebar's toggle and the ⋯ menu
// (New task, Settings), then the tasks the app started and the sessions the server reads from terminals. Each row has
// its kind's icon, and at its end what its agent is doing: a spinner, a dot when it needs the person, else how long ago.
import { signal, View, type JSX } from "nsh";
import { TitleBar } from "nsh/base";
import type { Agent } from "./api";
import { sessionState, taskState, withStatus, type AgentState } from "./AgentStatus";
import { sizeToken, space, TextLabel, token } from "./obf/appearance";
import { NumberBadge, ScrollArea } from "./obf/content";
import { Icon, type LibraryIconName } from "./obf/icon";
import { NavigationHeading, NavigationItem, NavigationLabel } from "./obf/navigation";
import { StatusDot } from "./obf/selection";
import { Spinner } from "./obf/spinner";
import { workbenchLayout } from "./obf/workbench";
import { afterWindowButtons, TOOLBAR, WindowControls } from "./chrome";
import { ago, agentName, sessionTitle } from "./format";
import {
  activeTasks, agentList, archivedTasks, currentSelection, localNow, pickAgent, pickTask, serverNow, shownAgent,
} from "./store";
import type { Task } from "./tasks";
import { openTaskMenu } from "./taskMenu";

export const SIDEBAR_WIDTH = workbenchLayout.navMediumWidth;
const inset = () => space(2);

/** The row's end: a spinner while its agent works, a dot while it needs the person, else how long ago. */
function RowEnd(props: { mark: AgentState; when: string }) {
  const m = () => props.mark;
  return (
    <View style={{ flexShrink: 0, minWidth: 14, alignItems: "flex-end", justifyContent: "center" }}>
      {m() === "working" || m() === "starting" ? <Spinner size={11} color={token("color.content.secondary")} />
        : m() === "asking" || m() === "paused" ? <StatusDot size={7} color={token("color.status.warning.content")} />
        : m() === "held" ? <StatusDot size={7} color={token("color.accent.default")} />
        : m() === "failed" ? <StatusDot size={7} color={token("color.status.danger.content")} />
        : <TextLabel size={sizeToken("type.flow.meta.fontSize")} tone="muted" style={{ fontVariant: ["tabular-nums"] }}>{props.when}</TextLabel>}
    </View>
  );
}

function Row(props: {
  label: string;
  state: string;
  mark: AgentState;
  icon: LibraryIconName;
  when: string;
  dim: boolean;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <NavigationItem
      label={props.state ? `${props.label}, ${props.state}` : props.label}
      tooltip={props.state ? `${props.label}\n${props.state}` : props.label}
      selected={props.selected}
      onPress={props.onPress}
      leading={<Icon name={props.icon} size="sm" tone="muted" />}
      endContent={<RowEnd mark={props.mark} when={props.when} />}
    >
      <NavigationLabel selected={props.selected} muted={props.dim}>{props.label}</NavigationLabel>
    </NavigationItem>
  );
}

function TaskRow(props: { task: () => Task }) {
  const t = () => props.task();
  const state = () => taskState(t());
  const selected = () => {
    const s = currentSelection();
    return s.kind === "task" && s.id === t().id;
  };
  // The same menu follows the task into Archived, where Unarchive brings it back.
  return (
    <View onContextMenu={(e) => openTaskMenu(t(), e.pagePosition, () => pickTask(t().id))}>
      <Row
        label={t().title()}
        state={withStatus(t().agentName, state())}
        mark={state()}
        icon="message-circle"
        when={state() === "working" || state() === "starting" ? "" : ago(localNow() - t().activeAt())}
        dim={state() === "ended" || state() === "failed"}
        selected={selected()}
        onPress={() => pickTask(t().id)}
      />
    </View>
  );
}

function AgentRow(props: { agent: () => Agent }) {
  const a = () => props.agent();
  const state = () => sessionState(a());
  return (
    <Row
      label={sessionTitle(a())}
      state={withStatus(agentName(a()), state())}
      mark={state()}
      icon="terminal"
      when={state() === "working" || !a().busy ? "" : ago(serverNow() - (a().busy ?? 0))}
      dim={state() === "ended"}
      selected={shownAgent() === a().id}
      onPress={() => pickAgent(a().id)}
    />
  );
}

function Section(props: { title: string; heading?: JSX.Element; children?: JSX.Element }) {
  return (
    <View role="group" accessibilityLabel={props.title} style={{ gap: sizeToken("layout.navigationPanel.scrollbarGap") }}>
      {props.heading ?? <NavigationHeading label={props.title} />}
      {props.children}
    </View>
  );
}

function Archived() {
  const expanded = signal(false);
  const count = () => archivedTasks().length;
  const heading = (
    <NavigationItem label={`Archived (${count()})`} expanded={expanded()} onPress={() => expanded.set(!expanded())}
      leading={<Icon name={expanded() ? "chevron-down" : "chevron-right"} size="xs" tone="muted" />}
      endContent={<NumberBadge value={count()} />}>
      <NavigationLabel muted>Archived</NavigationLabel>
    </NavigationItem>
  );
  return (
    <Section title="Archived" heading={heading}>
      <If when={expanded()}>
        <Each of={archivedTasks()} key={(t) => t.id}>
          {(t) => <TaskRow task={t} />}
        </Each>
      </If>
    </Section>
  );
}

export function Sidebar() {
  return (
    <View role="navigation" accessibilityLabel="Tasks and sessions"
      style={{ width: SIDEBAR_WIDTH, flexShrink: 0, minHeight: 0, backgroundColor: token("color.surface.workbench"),
        borderRightWidth: sizeToken("border.width.default"), borderRightColor: token("color.border.subtle") }}>
      {/* macOS's window buttons sit in this row, then ours; dragging it moves the window. */}
      <TitleBar style={{ height: TOOLBAR, flexShrink: 0, flexDirection: "row", alignItems: "center",
        paddingLeft: afterWindowButtons(), paddingRight: inset() }}>
        <WindowControls />
      </TitleBar>
      <ScrollArea style={{ flex: 1, minHeight: 0 }} scrollbarVisibility="hover"
        contentStyle={{ paddingHorizontal: inset(), paddingTop: space(1), paddingBottom: space(3), gap: space(3) }}>
        <If when={activeTasks().length > 0}>
          <Section title="Tasks">
            <Each of={activeTasks()} key={(t) => t.id}>
              {(t) => <TaskRow task={t} />}
            </Each>
          </Section>
        </If>
        <Section title="Terminal sessions">
          <Each of={agentList()} key={(a) => a.id}>
            {(a) => <AgentRow agent={a} />}
          </Each>
          <If when={agentList().length === 0}>
            <TextLabel size={sizeToken("type.flow.support.fontSize")} tone="muted" style={{ paddingHorizontal: space(2), paddingVertical: space(1) }}>
              No agent has worked in your apps in the last 3 hours
            </TextLabel>
          </If>
        </Section>
        <If when={archivedTasks().length > 0}>
          <Archived />
        </If>
      </ScrollArea>
    </View>
  );
}
