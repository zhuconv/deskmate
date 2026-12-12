// The strip on top of the composer, where OpenBitFun keeps its context bar: which window the agent works in,
// Watch to bring that window to the front, and Take over / Resume agent to hold the agent back and give it back.
import { effect, signal, View } from "nsh";
import * as api from "./api";
import { AgentMark, sessionState, taskState, withStatus, type AgentState } from "./AgentStatus";
import { sizeToken, space, TextLabel } from "./obf/appearance";
import { ComposerContextBar } from "./obf/composer";
import { Button } from "./obf/controls";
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

const stripInset = () => space(3);

/** The strip before the agent has used a window: the agent and what it is doing. */
function PlainStrip(props: { who: string; state: AgentState }) {
  return (
    <ComposerContextBar style={{ paddingHorizontal: stripInset() }}>
      <AgentMark state={props.state} idleIcon="monitor" />
      <TextLabel size={sizeToken("type.flow.support.fontSize")} tone="secondary" style={{ flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
        {props.who ? withStatus(props.who, props.state) : ""}
      </TextLabel>
    </ComposerContextBar>
  );
}

export function LiveStrip() {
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
  // A task the app started can always be held back; a terminal's agent only on the patched driver.
  const canTakeOver = () => (task() ? working() : !!currentControl() && working());
  const windowName = () => {
    const i = info();
    if (!i?.app) return i?.title ?? "";
    return i.title ? `${i.app} · “${i.title}”` : i.app;
  };
  const line = () => {
    const pause = ask();
    const where = windowName();
    if (pause) return `${who()} paused: you used ${where || "its window"}. It goes on in ${asksFor(pause)} s unless you take over.`;
    if (held()) return where ? `You have control of ${where}` : "You have control";
    if (state() === "failed") return where ? `Task failed · ${where}` : "Task failed";
    if (!working()) return where ? `Last window · ${where}` : `Last window used by ${who()}`;
    const status = state() === "asking" ? "needs approval" : "is working";
    return `${who()} ${status}${where ? " in " + where : ""}`;
  };
  // Watch is for an agent at work; for one that stopped, the button only brings its last window forward.
  const watchLabel = () => (!working() && !held() ? "Show window" : isWatching(key()!) ? "Watching" : "Watch");
  const takeOverNow = () => {
    const t = task();
    if (t) return t.takeOver();
    const h = ask();
    void (h ? actOnHeld(h, "take") : takeOver("take"));
  };
  const resumeNow = () => (task() ? task()!.resume() : void takeOver("release"));
  const problem = () => watchProblem(key()!);
  return (
    <If when={key() && target()} else={<PlainStrip state={state()} who={task() || currentAgent() ? who() : ""} />}>
      <ComposerContextBar testID="live-card" label="The agent's window"
        style={{ paddingHorizontal: stripInset(), paddingVertical: space(1), flexDirection: ask() ? "column" : "row",
          alignItems: ask() ? "stretch" : "center", gap: space(1) }}>
        <View tooltip={problem() ?? line()} style={{ flexDirection: "row", alignItems: "center", minWidth: 0,
          flex: ask() ? undefined : 1, gap: space(2) }}>
          <AgentMark state={state()} idleIcon="monitor" />
          <TextLabel size={sizeToken("type.flow.support.fontSize")} tone={problem() ? "danger" : "secondary"}
            style={{ flex: 1, minWidth: 0, numberOfLines: 2, textOverflow: "ellipsis" }}>
            {problem() ?? line()}
          </TextLabel>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", flexShrink: 0, gap: space(1) }}>
          <Button label={watchLabel()} leadingIcon="eye" variant="quiet" size="xs"
            disabled={watchPending(key()!)} onPress={() => { const k = key()!; void watch(k, () => windowOfKey(k)); }} />
          <If when={held()} else={
            <If when={ask()} else={
              <If when={canTakeOver()}>
                <Button label="Take over" leadingIcon="mouse-pointer-click" variant="quiet" size="xs" onPress={takeOverNow} />
              </If>
            }>
              <Button testID="ask-take-over" label="Take over" leadingIcon="mouse-pointer-click" variant="primary" size="xs" onPress={takeOverNow} />
              <Button testID="ask-continue" label="Let it continue" leadingIcon="play" variant="quiet" size="xs"
                onPress={() => { const h = ask(); if (h) void actOnHeld(h, "continue"); }} />
            </If>
          }>
            <Button label="Resume agent" leadingIcon="play" variant="primary" size="xs" onPress={resumeNow} />
          </If>
        </View>
      </ComposerContextBar>
    </If>
  );
}
