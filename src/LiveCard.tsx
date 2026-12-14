// What the agent on show is doing, kept in the toolbar as macOS apps keep it: a status capsule, then Watch (or Show
// window), Take over and Resume agent; and a banner under the toolbar while the person has the agent's window or the
// agent waits for them after they used it.
import { effect, signal, View, type JSX } from "nsh";
import * as api from "./api";
import { sessionState, taskState, type AgentState } from "./AgentStatus";
import { sizeToken, space, TextLabel, textRecipe, token } from "./obf/appearance";
import { Button } from "./obf/controls";
import { Icon, type LibraryIconName } from "./obf/icon";
import { StatusDot } from "./obf/selection";
import { Spinner } from "./obf/spinner";
import { agentName } from "./format";
import {
  actOnHeld, asksFor, currentAgent, currentControl, heldOn, liveState, serverHeld, shownKey, shownTask, takeOver, windowOfKey,
} from "./store";
import { isWatching, watch, watchPending, watchProblem } from "./watch";

// What each window is (its app and title), once asked: windows keep their app, and Watch asks again anyway.
const known = signal<Record<string, api.WindowInfo | null>>({});

function useWindowInfo(target: () => { pid: number; windowId: number } | null) {
  effect(() => {
    const t = target();
    if (!t) return;
    const id = `${t.pid}:${t.windowId}`;
    if (id in known()) return;
    const abort = new AbortController();
    api.windowInfo(t.pid, t.windowId, abort.signal)
      .then((r) => known.update((k) => ({ ...k, [id]: r.window })))
      .catch(() => undefined);
    return () => abort.abort();
  });
  return () => {
    const t = target();
    return t ? known()[`${t.pid}:${t.windowId}`] ?? null : null;
  };
}

/** The task or session on show and its agent's window: read once, for the toolbar and the banner. */
export function useLive() {
  const key = () => shownKey();
  const target = () => (key() ? windowOfKey(key()!) : null);
  const info = useWindowInfo(target);
  const task = () => shownTask();
  const who = () => {
    const t = task();
    if (t) return t.agentName;
    const a = currentAgent();
    return a ? agentName(a) : "The agent";
  };
  const state = (): AgentState => {
    const t = task();
    const agent = currentAgent();
    return t ? taskState(t) : agent ? sessionState(agent) : "idle";
  };
  const working = () => {
    const t = task();
    if (t) return t.state() === "working" || t.state() === "asking" || t.state() === "starting";
    return !!liveState();
  };
  const held = () => (task() ? task()!.held() : serverHeld());
  // The person used the agent's window while it worked: it waits for their answer (see the watch bar).
  const ask = () => {
    const w = target();
    const h = w && working() && !held() ? heldOn(w.pid, w.windowId) : null;
    return h?.state === "asking" ? h : null;
  };
  // The agent handed its window to the person: to work in front of its app (they allow it or not), or for a step
  // only they can do. Only an app task's agent hears the answer.
  const handed = () => {
    const w = target();
    const h = w && task() && !held() ? heldOn(w.pid, w.windowId) : null;
    return h?.state === "handed_off" ? h : null;
  };
  // A task the app started can always be held back; a terminal's agent only on our driver.
  const canTakeOver = () => (task() ? working() : !!currentControl() && working());
  const where = () => {
    const i = info();
    if (!i?.app) return i?.title ?? "";
    return i.title ? `${i.app} · “${i.title}”` : i.app;
  };
  return {
    key, target, task, who, state, working, held, ask, handed, canTakeOver, where,
    // Watch is for an agent at work; for one that stopped, the button only brings its last window forward.
    watchLabel: () => (!working() && !held() ? "Show window" : isWatching(key()!) ? "Watching" : "Watch"),
    watchBusy: () => watchPending(key()!),
    watchNow: () => { const k = key()!; void watch(k, () => windowOfKey(k)); },
    takeOverNow: () => {
      const t = task();
      if (t) return t.takeOver();
      const h = ask();
      void (h ? actOnHeld(h, "take") : takeOver("take"));
    },
    resumeNow: () => (task() ? task()!.resume() : void takeOver("release")),
    letContinue: () => { const h = ask(); if (h) void actOnHeld(h, "continue"); },
    answerHandOff: (answer: "allow" | "deny" | "done") => { const h = handed(); const t = task(); if (h && t) t.answerHandOff(h, answer); },
    problem: () => (key() ? watchProblem(key()!) : null),
  };
}
export type Live = ReturnType<typeof useLive>;

type Look = { label: string; surface: string; content: string; mark: "pulse" | "spin" | "dot" | "none" };

function look(state: AgentState): Look {
  const neutral = { surface: "color.action.neutral.surface", content: "color.content.secondary" };
  switch (state) {
    case "starting": return { label: "Starting", ...neutral, mark: "spin" };
    case "working": return { label: "Working", ...neutral, mark: "pulse" };
    case "asking": return { label: "Needs approval", surface: "color.status.warning.surface", content: "color.status.warning.content", mark: "dot" };
    case "paused": return { label: "Paused", surface: "color.status.warning.surface", content: "color.status.warning.content", mark: "dot" };
    case "held": return { label: "You have control", surface: "color.accent.surface", content: "color.accent.default", mark: "dot" };
    case "failed": return { label: "Failed", surface: "color.status.danger.surface", content: "color.status.danger.content", mark: "dot" };
    case "ended": return { label: "Ended", ...neutral, mark: "none" };
    default: return { label: "Done", ...neutral, mark: "none" };
  }
}

/** The toolbar's right end: the agent's state, then the controls for its window. */
export function ToolbarLive(props: { live: Live }) {
  const l = props.live;
  const s = () => look(l.ask() ? "paused" : l.state());
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), flexShrink: 0 }}>
      <View accessibilityLabel={s().label} style={{ flexDirection: "row", alignItems: "center", gap: 6, height: space(6),
        paddingHorizontal: 10, borderRadius: sizeToken("radius.pill"), backgroundColor: token(s().surface) }}>
        {s().mark === "pulse" ? <StatusDot size={7} pulse color={token("color.status.success.content")} />
          : s().mark === "spin" ? <Spinner size={11} color={token(s().content)} />
          : s().mark === "dot" ? <StatusDot size={7} color={token(s().content)} /> : null}
        <TextLabel style={{ ...textRecipe("type.flow.meta"), color: token(s().content), fontVariant: ["tabular-nums"] }}>{s().label}</TextLabel>
      </View>
      <If when={l.key() && l.target()}>
        <View testID="live-card" accessibilityLabel="The agent's window" tooltip={l.where() || undefined}
          style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Button label={l.watchLabel()} leadingIcon="eye" variant="outline" size="sm" disabled={l.watchBusy()} onPress={l.watchNow} />
          <If when={l.held()} else={
            <If when={l.canTakeOver() && !l.ask()}>
              <Button label="Take over" leadingIcon="mouse-pointer-click" variant="outline" size="sm" onPress={l.takeOverNow} />
            </If>
          }>
            <Button label="Resume agent" leadingIcon="play" variant="primary" size="sm" onPress={l.resumeNow} />
          </If>
        </View>
      </If>
    </View>
  );
}

function Banner(props: { icon: LibraryIconName; surface: string; content: string; text: string; children?: JSX.Element }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexShrink: 0, minHeight: space(10),
      paddingHorizontal: space(4), paddingVertical: 6, backgroundColor: token(props.surface),
      borderBottomWidth: sizeToken("border.width.default"), borderBottomColor: token("color.border.subtle") }}>
      <Icon name={props.icon} size="sm" tint={token(props.content)} />
      <TextLabel style={{ ...textRecipe("type.flow.support"), color: token("color.content.primary"), flex: 1, minWidth: 0 }}>
        {props.text}
      </TextLabel>
      {props.children}
    </View>
  );
}

/** Under the toolbar: the person has the agent's window, or the agent waits after they used it; or Watch failed. */
export function LiveBanner(props: { live: Live }) {
  const l = props.live;
  return (
    <>
      <If when={l.ask()} else={
        <If when={l.held()}>
          <Banner icon="mouse-pointer-click" surface="color.accent.surface" content="color.accent.default"
            text={`You have control of ${l.where() || "the agent's window"}. ${l.who()} waits until you press Resume agent.`} />
        </If>
      }>
        {(pause) => (
          <Banner icon="pause" surface="color.status.warning.surface" content="color.status.warning.content"
            text={`${l.who()} paused: you used ${l.where() || "its window"}. It goes on in ${asksFor(pause())} s unless you take over.`}>
            <Button testID="ask-take-over" label="Take over" leadingIcon="mouse-pointer-click" variant="primary" size="xs" onPress={l.takeOverNow} />
            <Button testID="ask-continue" label="Let it continue" leadingIcon="play" variant="quiet" size="xs" onPress={l.letContinue} />
          </Banner>
        )}
      </If>
      <If when={l.handed()}>
        {(h) => (
          <If when={h().reason === "foreground"} else={
            <Banner icon="user" surface="color.accent.surface" content="color.accent.default"
              text={`${l.who()} handed you ${l.where() || "its window"}${h().message ? `: “${h().message}”` : "."}`}>
              <Button testID="hand-off-done" label="Hand back" leadingIcon="play" variant="primary" size="xs" onPress={() => l.answerHandOff("done")} />
            </Banner>
          }>
            <Banner icon="mouse-pointer-click" surface="color.status.warning.surface" content="color.status.warning.content"
              text={`${l.who()} asks to work in front of ${l.where() || "its window"}, which moves your pointer or brings the window forward${h().message ? `: “${h().message}”` : "."}`}>
              <Button testID="foreground-allow" label="Allow" variant="primary" size="xs" onPress={() => l.answerHandOff("allow")} />
              <Button testID="foreground-deny" label="Don't allow" variant="quiet" size="xs" onPress={() => l.answerHandOff("deny")} />
            </Banner>
          </If>
        )}
      </If>
      <If when={l.problem()}>
        {(problem) => <Banner icon="warning" surface="color.status.danger.surface" content="color.status.danger.content" text={problem()} />}
      </If>
    </>
  );
}
