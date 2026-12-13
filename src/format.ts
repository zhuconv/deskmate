import type { Agent, StepStatus } from "./api";
import type { FlowChatToolStatus } from "./obf/toolCard";

/** A duration as people say it: 0.8s, 12s, 2m 5s. */
export function secs(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return "";
  if (ms < 10_000) return `${(ms / 1000).toFixed(ms < 1000 ? 1 : 0)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** How long ago, as a list shows it: now, 4m, 2h, 3d. */
export function ago(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return "";
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

const AGENT_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", agy: "agy", gemini: "Gemini", cua: "Agent" };

export const agentName = (a: Agent | null) => (a ? AGENT_NAMES[a.agent ?? ""] ?? a.agent ?? "Agent" : "");

/** A terminal session's name, without the agent the backend's label may start with ("Claude · anarlog-…"). */
export function sessionTitle(a: Agent): string {
  const name = agentName(a);
  return a.label.startsWith(`${name} · `) ? a.label.slice(name.length + 3) : a.label;
}

/** The backend's step states on the copied tool card's scale. */
export function toolStatus(status: StepStatus | undefined): FlowChatToolStatus {
  switch (status) {
    case "running": return "running";
    case "failed": return "error";
    case "stopped": return "cancelled";
    default: return "completed";
  }
}

/** A step the driver couldn't confirm, or that seemed to do nothing, is the agent's to settle: it looks again when the
 * next step depends on it, and asks before a step that can't be undone. The person can't act on the doubt, so they
 * see the step as done, without the driver's hint to the agent. */
export const doubted = (status: StepStatus | undefined) => status === "unconfirmed" || status === "noop";

export const STATUS_WORDS: Record<StepStatus, string> = {
  running: "Running", done: "Done", unconfirmed: "Done", noop: "Done", failed: "Failed", stopped: "Stopped",
};
