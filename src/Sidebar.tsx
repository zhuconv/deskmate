// The sidebar, laid out as OpenBitFun's: the window's controls in its top row, New task, the tasks the app
// started, the sessions the server reads from terminals, and this Mac at its foot.
import { View, type JSX } from "nsh";
import { TitleBar } from "nsh/base";
import type { Agent } from "./api";
import { space, TextLabel, token } from "./obf/appearance";
import { ScrollArea } from "./obf/content";
import { Icon } from "./obf/icon";
import { NavigationHeading, NavigationItem, NavigationLabel } from "./obf/navigation";
import { StatusDot } from "./obf/selection";
import { Spinner } from "./obf/spinner";
import { ago, agentName, sessionTitle } from "./format";
import {
  agentList, backendProblem, choosingNew, currentSelection, liveState, localNow, pickAgent, pickNew, pickTask, serverHeld,
  serverNow, shownAgent,
} from "./store";
import { taskList, type Task, type TaskState } from "./tasks";

export const SIDEBAR_WIDTH = 240;
const inset = () => space(2);

/** A terminal session's state: the one on show by its live state, as the composer's strip says it; the others by
 * their last activity, as the server lists them. */
function agentState(a: Agent, now: number): "busy" | "ended" | "idle" {
  if (a.ended) return "ended";
  if (shownAgent() === a.id) return liveState() ? "busy" : "idle";
  return a.busy && now - a.busy < 60 ? "busy" : "idle";
}

const TASK_WORDS: Record<TaskState, string> = {
  starting: "Starting", working: "Working", asking: "Needs approval", idle: "", failed: "Failed", ended: "Ended",
};

/** What a task's agent is doing, in a few words: nothing while it waits for the next message. */
export function taskStatus(t: Task): string {
  return t.held() ? "You have control" : TASK_WORDS[t.state()];
}

/** What a terminal session's agent is doing, the same way. */
export function sessionStatus(a: Agent, now: number): string {
  if (shownAgent() === a.id && serverHeld()) return "You have control";
  const state = agentState(a, now);
  return state === "busy" ? "Working" : state === "ended" ? "Ended" : "";
}

const withStatus = (name: string, status: string) => (status ? `${name} · ${status}` : name);

type Mark = "busy" | "asking" | "held" | "failed" | "rest";

/** A row's leading mark: a spinner while the agent works, a dot when it needs you, else the row's icon. */
function Leading(props: { mark: Mark; icon: string }) {
  return (
    <If when={props.mark === "busy"} else={
      <If when={props.mark === "rest"} else={
        <StatusDot size={7} pulse={props.mark === "asking"}
          color={token(props.mark === "failed" ? "color.status.danger.content" : "color.status.warning.content")} />
      }>
        <Icon name={props.icon} size={14} tone="muted" />
      </If>
    }>
      <Spinner size={12} />
    </If>
  );
}

function Row(props: {
  label: string;
  state: string;
  mark: Mark;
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
      leading={<Leading mark={props.mark} icon={props.icon} />}
      endContent={
        <If when={props.when}>
          <TextLabel size={11} tone="muted" style={{ flexShrink: 0, fontVariant: ["tabular-nums"] }}>{props.when}</TextLabel>
        </If>
      }
    >
      <NavigationLabel selected={props.selected} muted={props.dim}>{props.label}</NavigationLabel>
    </NavigationItem>
  );
}

function TaskRow(props: { task: () => Task }) {
  const t = () => props.task();
  const state = () => t().state();
  const mark = (): Mark => t().held() ? "held"
    : state() === "working" || state() === "starting" ? "busy"
    : state() === "asking" ? "asking"
    : state() === "failed" ? "failed" : "rest";
  const selected = () => {
    const s = currentSelection();
    return s.kind === "task" && s.id === t().id;
  };
  return (
    <Row
      label={t().title()}
      state={withStatus(t().agentName, taskStatus(t()))}
      mark={mark()}
      icon="message-circle"
      when={mark() === "busy" ? "" : ago(localNow() - t().activeAt())}
      dim={state() === "ended" || state() === "failed"}
      selected={selected()}
      onPress={() => pickTask(t().id)}
    />
  );
}

function AgentRow(props: { agent: () => Agent }) {
  const a = () => props.agent();
  const state = () => agentState(a(), serverNow());
  return (
    <Row
      label={sessionTitle(a())}
      state={withStatus(agentName(a()), sessionStatus(a(), serverNow()))}
      mark={shownAgent() === a().id && serverHeld() ? "held" : state() === "busy" ? "busy" : "rest"}
      icon="terminal"
      when={state() === "busy" || !a().busy ? "" : ago(serverNow() - (a().busy ?? 0))}
      dim={state() === "ended"}
      selected={shownAgent() === a().id}
      onPress={() => pickAgent(a().id)}
    />
  );
}

function Section(props: { title: string; children?: JSX.Element }) {
  return (
    <View role="group" accessibilityLabel={props.title} style={{ gap: 2 }}>
      <NavigationHeading label={props.title} />
      {props.children}
    </View>
  );
}

/** The foot: this Mac, and whether the local server that reads terminal sessions answers. */
function Foot() {
  const problem = () => backendProblem();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), height: 40, flexShrink: 0,
      marginHorizontal: inset(), paddingHorizontal: space(2), borderTopWidth: 1, borderTopColor: token("color.border.subtle") }}>
      <Icon name="monitor" size={14} tone="muted" />
      <NavigationLabel muted>This Mac</NavigationLabel>
      <View tooltip={problem() ?? "The local server is running"}
        accessibilityLabel={problem() ? "Local server not running" : "Local server running"}
        style={{ width: 16, height: 16, alignItems: "center", justifyContent: "center" }}>
        <StatusDot size={7} color={token(problem() ? "color.status.warning.content" : "color.status.success.content")} />
      </View>
    </View>
  );
}

export function Sidebar() {
  return (
    <View role="navigation" accessibilityLabel="Tasks and sessions"
      style={{ width: SIDEBAR_WIDTH, flexShrink: 0, minHeight: 0 }}>
      {/* The window's own controls sit in this row; dragging it moves the window. */}
      <TitleBar style={{ height: 44, flexShrink: 0 }} />
      <View style={{ paddingHorizontal: inset(), flexShrink: 0 }}>
        <NavigationItem label="New task" testID="new-task" selected={choosingNew()} onPress={pickNew}
          leading={<Icon name="edit" size={14} tone={choosingNew() ? "default" : "muted"} />} />
      </View>
      <View style={{ height: space(4), justifyContent: "center", marginHorizontal: inset() + space(2), flexShrink: 0 }}>
        <View style={{ height: 1, backgroundColor: token("color.border.subtle") }} />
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
            <TextLabel size={12} tone="muted" style={{ paddingHorizontal: space(2), paddingVertical: space(1) }}>
              No agent has used cua-driver in the last 3 hours
            </TextLabel>
          </If>
        </Section>
      </ScrollArea>
      <Foot />
    </View>
  );
}
