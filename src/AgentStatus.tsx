// Presentation only. A temporary pause after window input is different from an approval request.
import type { Agent } from "./api";
import type { Task, TaskState } from "./tasks";
import { heldOn, liveState, serverHeld, serverNow, shownAgent } from "./store";
import { sizeToken, space, token } from "./obf/appearance";
import { FlowRowIconSlot } from "./obf/conversation";
import { Icon } from "./obf/icon";
import { StatusDot } from "./obf/selection";
import { Spinner } from "./obf/spinner";

export type AgentState = TaskState | "held" | "paused";

const words: Record<AgentState, string> = {
  starting: "Starting", working: "Working", asking: "Needs approval", idle: "", failed: "Failed", ended: "Ended",
  held: "You have control", paused: "Paused",
};

export function withStatus(name: string, state: AgentState) {
  return words[state] ? `${name} · ${words[state]}` : name;
}

export function taskState(task: Task): AgentState {
  if (task.held()) return "held";
  const state = task.state();
  const w = task.window();
  if ((state === "working" || state === "starting") && w && heldOn(w.pid, w.windowId)?.state === "asking") return "paused";
  return state;
}

/** Only the selected terminal session has a live transcript. The others report their last activity. */
export function sessionState(agent: Agent): AgentState {
  const here = shownAgent() === agent.id;
  if (here && serverHeld()) return "held";
  if (agent.ended) return "ended";
  const busy = here ? !!liveState() : agent.busy && serverNow() - agent.busy < 60;
  if (!busy) return "idle";
  const w = agent.window;
  return w && heldOn(w.pid, w.window_id)?.state === "asking" ? "paused" : "working";
}

export function AgentMark(props: { state: AgentState; idleIcon?: string }) {
  const idle = () => props.state === "idle" || props.state === "ended";
  return (
    <If when={!idle() || props.idleIcon}>
      <FlowRowIconSlot size={sizeToken("control.icon.sizeSm")}>
        {idle() ? <Icon name={props.idleIcon} size="sm" tone="muted" />
          : props.state === "paused" ? <Icon name="pause" size="sm" tone="muted" />
          : props.state === "starting" || props.state === "working" ? <Spinner size={sizeToken("control.icon.sizeXs")} />
          : <StatusDot size={space(2)} pulse={props.state === "asking"}
              color={token(props.state === "failed" ? "color.status.danger.content" : "color.status.warning.content")} />}
      </FlowRowIconSlot>
    </If>
  );
}
