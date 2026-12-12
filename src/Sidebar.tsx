// The sidebar, laid out as OpenBitFun's: the window's controls in its top row, New task, the tasks the app
// started, the sessions the server reads from terminals, and this Mac at its foot.
import { View, type JSX } from "nsh";
import { TitleBar } from "nsh/base";
import type { Agent } from "./api";
import { AgentMark, sessionState, taskState, withStatus, type AgentState } from "./AgentStatus";
import { sizeToken, space, TextLabel, token } from "./obf/appearance";
import { ScrollArea } from "./obf/content";
import { Icon } from "./obf/icon";
import { NavigationHeading, NavigationItem, NavigationLabel } from "./obf/navigation";
import { StatusDot } from "./obf/selection";
import { workbenchLayout } from "./obf/workbench";
import { ago, agentName, sessionTitle } from "./format";
import {
  agentList, backendProblem, choosingNew, currentSelection, localNow, pickAgent, pickNew, pickTask, serverNow, shownAgent,
} from "./store";
import { taskList, type Task } from "./tasks";

export const SIDEBAR_WIDTH = workbenchLayout.navMediumWidth;
const inset = () => space(2);

function Row(props: {
  label: string;
  state: string;
  mark: AgentState;
  icon: string;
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
      leading={<AgentMark state={props.mark} idleIcon={props.icon} />}
      endContent={
        <If when={props.when}>
          <TextLabel size={sizeToken("type.flow.meta.fontSize")} tone="muted" style={{ flexShrink: 0, fontVariant: ["tabular-nums"] }}>{props.when}</TextLabel>
        </If>
      }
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
  return (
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

function Section(props: { title: string; children?: JSX.Element }) {
  return (
    <View role="group" accessibilityLabel={props.title} style={{ gap: sizeToken("layout.navigationPanel.scrollbarGap") }}>
      <NavigationHeading label={props.title} />
      {props.children}
    </View>
  );
}

/** The foot: this Mac, and whether the local server that reads terminal sessions answers. */
function Foot() {
  const problem = () => backendProblem();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), height: sizeToken("layout.navigationPanel.footerHeight"), flexShrink: 0,
      marginHorizontal: inset(), paddingHorizontal: space(2), borderTopWidth: sizeToken("border.width.default"), borderTopColor: token("color.border.subtle") }}>
      <Icon name="monitor" size="sm" tone="muted" />
      <NavigationLabel muted>This Mac</NavigationLabel>
      <View tooltip={problem() ?? "The local server is running"}
        accessibilityLabel={problem() ? "Local server not running" : "Local server running"}
        style={{ width: space(4), height: space(4), alignItems: "center", justifyContent: "center" }}>
        <StatusDot size={space(2)} color={token(problem() ? "color.status.warning.content" : "color.status.success.content")} />
      </View>
    </View>
  );
}

export function Sidebar() {
  return (
    <View role="navigation" accessibilityLabel="Tasks and sessions"
      style={{ width: SIDEBAR_WIDTH, flexShrink: 0, minHeight: 0 }}>
      {/* The window's own controls sit in this row; dragging it moves the window. */}
      <TitleBar style={{ height: workbenchLayout.topBarHeight, flexShrink: 0 }} />
      <View style={{ paddingHorizontal: inset(), flexShrink: 0 }}>
        <NavigationItem label="New task" testID="new-task" selected={choosingNew()} onPress={pickNew}
          leading={<Icon name="edit" size="sm" tone={choosingNew() ? "default" : "muted"} />} />
      </View>
      <View style={{ height: space(4), justifyContent: "center", marginHorizontal: inset() + space(2), flexShrink: 0 }}>
        <View style={{ height: sizeToken("border.width.default"), backgroundColor: token("color.border.subtle") }} />
      </View>
      <ScrollArea style={{ flex: 1, minHeight: 0 }} scrollbarVisibility="hover"
        contentStyle={{ paddingHorizontal: inset(), paddingBottom: space(3), gap: space(4) }}>
        <If when={taskList().length > 0}>
          <Section title="Tasks">
            <Each of={taskList()} key={(t) => t.id}>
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
              No agent has used cua-driver in the last 3 hours
            </TextLabel>
          </If>
        </Section>
      </ScrollArea>
      <Foot />
    </View>
  );
}
