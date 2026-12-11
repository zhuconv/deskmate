// While the person watches, a small bar floats under the agent's window, as zenius's "Watching <task>" strip:
// what the agent is doing now, Take over / Resume agent, and Back to Agent Watch. It never takes the focus,
// so the agent's window stays the one in front.
import { effect, View } from "nsh";
import { displays, Window, type WindowRef } from "nsh/desktop";
import type * as api from "./api";
import { space, TextLabel, token, UiTheme } from "./obf/appearance";
import { Button } from "./obf/controls";
import { Icon } from "./obf/icon";
import { StatusDot } from "./obf/selection";
import { Spinner } from "./obf/spinner";
import { agentName, secs, sessionTitle } from "./format";
import { appearance } from "./theme";
import {
  actOnHeld, agentList, asksFor, currentControl, heldOn, liveState, localNow, serverHeld, serverNow, shownKey, takeOver,
} from "./store";
import { findTask } from "./tasks";
import { back, currentWatch, type Watching } from "./watch";

const BAR = { width: 620, height: 52 };

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

/** Under the window, centered, on its display; inside its bottom edge when the display ends there. */
function place(b: api.Bounds | null | undefined): { x: number; y: number } {
  const all = displays();
  const cx = b ? b.x + b.width / 2 : 0;
  const cy = b ? b.y + b.height / 2 : 0;
  const on = all.find((d) => cx >= d.bounds.origin.x && cx < d.bounds.origin.x + d.bounds.size.width
    && cy >= d.bounds.origin.y && cy < d.bounds.origin.y + d.bounds.size.height);
  const d = (b && on) || all.find((x) => x.primary) || all[0];
  const v = d ? { x: d.visibleBounds.origin.x, y: d.visibleBounds.origin.y, w: d.visibleBounds.size.width, h: d.visibleBounds.size.height }
    : { x: 0, y: 0, w: 1440, h: 900 };
  if (!b) return { x: v.x + (v.w - BAR.width) / 2, y: v.y + v.h - BAR.height - 16 };
  let y = b.y + b.height + 8;
  if (y + BAR.height > v.y + v.h - 8) y = b.y + b.height - BAR.height - 12;
  return {
    x: Math.round(clamp(b.x + b.width / 2 - BAR.width / 2, v.x + 8, v.x + v.w - BAR.width - 8)),
    y: Math.round(clamp(y, v.y + 8, v.y + v.h - BAR.height - 8)),
  };
}

interface Seen {
  name: string;
  agent: string;
  now: string;
  working: boolean;
  held: boolean;
  canTakeOver: boolean;
  /** The person used the window while the agent worked: it waits for their answer. */
  ask: api.Held | null;
  takeOver: () => void;
  resume: () => void;
}

/** What the bar says of the watched task or session. */
function seen(w: Watching): Seen | null {
  const split = w.key.indexOf(":");
  const kind = w.key.slice(0, split);
  const id = w.key.slice(split + 1);
  if (kind === "task") {
    const t = findTask(id);
    if (!t) return null;
    const state = t.state();
    const working = state === "working" || state === "asking" || state === "starting";
    const h = heldOn(w.pid, w.windowId);
    return {
      name: t.title(), agent: t.agentName, working, held: t.held(), canTakeOver: working,
      ask: working && !t.held() && h?.state === "asking" ? h : null,
      now: t.held() ? `You have control. ${t.agentName} waits.`
        : working ? doing(t.live(), localNow(), lastThoughtTitle(t.items())) : stopped(t.agentName),
      takeOver: () => t.takeOver(), resume: () => t.resume(),
    };
  }
  const a = agentList().find((x) => x.id === id);
  if (!a) return null;
  // The server reads the conversation of the session on show only.
  const here = shownKey() === w.key;
  const live = here ? liveState() : null;
  const h = heldOn(w.pid, w.windowId);
  const held = h?.state === "person" || h?.state === "handed_off" || (here && serverHeld());
  const ask = !held && h?.state === "asking" ? h : null;
  return {
    name: sessionTitle(a), agent: agentName(a), working: !!live, held, canTakeOver: here && !!live && !!currentControl(), ask,
    now: held ? `You have control. ${agentName(a)} waits.` : !here ? "" : live ? doing(live, serverNow(), null) : stopped(agentName(a)),
    takeOver: () => void (ask ? actOnHeld(ask, "take") : takeOver("take")),
    resume: () => void (h && !here ? actOnHeld(h, "release") : takeOver("release")),
  };
}

function lastThoughtTitle(items: readonly api.Item[]): string | null {
  const last = items[items.length - 1];
  return last?.role === "thinking" && last.open && last.title ? last.title : null;
}

/** An agent that isn't working: no cursor moves here, so the bar says so. */
function stopped(agent: string): string {
  return `${agent} isn't working now. This is the window it last used.`;
}

function doing(live: api.Live | null, now: number, thought: string | null): string {
  if (!live) return "Idle";
  const time = live.since ? ` ${secs(Math.max(0, now - live.since) * 1000)}` : "";
  if (live.phase === "tool") return live.label ?? "Working";
  if (live.phase === "write") return "Writing the answer";
  return `${live.label ?? "Thinking"}${time}${thought ? `, ${thought}` : ""}`;
}

function Bar(props: { watch: () => Watching }) {
  const s = () => seen(props.watch());
  return (
    <If when={s()?.ask} else={<WatchingStrip s={s} />}>
      {(ask) => <Asking s={s} ask={ask} />}
    </If>
  );
}

/** The person used the agent's window while it worked: it waits for their answer, and goes on by itself once they
 * stop using the window for a few seconds. */
function Asking(props: { s: () => Seen | null; ask: () => api.Held }) {
  return (
    <View style={{
      flex: 1, flexDirection: "row", alignItems: "center", gap: space(3), paddingLeft: space(4), paddingRight: space(2),
      borderRadius: 12, borderWidth: 1, borderColor: token("color.border.subtle"), backgroundColor: token("color.surface.scene"),
    }}>
      <View style={{ width: 14, height: 14, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <Icon name="pause" size={14} tone="muted" />
      </View>
      <View testID="watch-ask" style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <TextLabel size={12} weight="600" style={{ numberOfLines: 1, textOverflow: "ellipsis" }}>
          {`${props.s()?.agent ?? "The agent"} paused: you used its window`}
        </TextLabel>
        <TextLabel size={11} tone="muted" style={{ numberOfLines: 1, textOverflow: "ellipsis" }}>
          {`It goes on in ${asksFor(props.ask())} s unless you take over`}
        </TextLabel>
      </View>
      <Button label="Take over" leadingIcon="mouse-pointer-click" variant="primary" size="sm" onPress={() => props.s()?.takeOver()} />
      <Button label="Let it continue" leadingIcon="play" variant="quiet" size="sm" onPress={() => void actOnHeld(props.ask(), "continue")} />
      <View accessibilityElementsHidden style={{ width: 1, height: 20, flexShrink: 0, backgroundColor: token("color.border.subtle") }} />
      <Button label="Back" leadingIcon="arrow-left" variant="quiet" size="sm" onPress={back} />
    </View>
  );
}

function WatchingStrip(props: { s: () => Seen | null }) {
  const s = props.s;
  return (
    <View style={{
      flex: 1, flexDirection: "row", alignItems: "center", gap: space(3), paddingLeft: space(4), paddingRight: space(2),
      borderRadius: 12, borderWidth: 1, borderColor: token("color.border.subtle"), backgroundColor: token("color.surface.scene"),
    }}>
      {/* The same marks as the sidebar and the composer's strip: working, held by you, or stopped. */}
      <View style={{ width: 14, height: 14, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <If when={s()?.held} else={
          <If when={s()?.working} else={<Icon name="monitor" size={14} tone="muted" />}>
            <Spinner size={12} />
          </If>
        }>
          <StatusDot size={7} color={token("color.status.warning.content")} />
        </If>
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <TextLabel size={12} weight="600" style={{ numberOfLines: 1, textOverflow: "ellipsis" }}>
          {`Watching ${s()?.name ?? ""}`}
        </TextLabel>
        <TextLabel size={11} tone="muted" style={{ numberOfLines: 1, textOverflow: "ellipsis" }}>{s()?.now ?? ""}</TextLabel>
      </View>
      <If when={s()?.held} else={
        <If when={s()?.canTakeOver}>
          <Button label="Take over" leadingIcon="mouse-pointer-click" variant="quiet" size="sm" onPress={() => s()?.takeOver()} />
        </If>
      }>
        <Button label="Resume agent" leadingIcon="play" variant="primary" size="sm" onPress={() => s()?.resume()} />
      </If>
      <View accessibilityElementsHidden style={{ width: 1, height: 20, flexShrink: 0, backgroundColor: token("color.border.subtle") }} />
      <Button label="Back" leadingIcon="arrow-left" variant="quiet" size="sm" onPress={back} />
    </View>
  );
}

export function WatchBar() {
  let ref: WindowRef | null = null;
  // Under the window it watches, again whenever that window changes.
  effect(() => {
    const w = currentWatch();
    if (w && ref) {
      const at = place(w.bounds);
      ref.setBounds({ origin: at, size: BAR });
    }
  });
  return (
    <Window
      id="watch-bar"
      open={!!currentWatch()}
      kind="panel"
      level="floating"
      activate={false}
      focusable={false}
      frame="none"
      transparent
      shadow
      taskbar={false}
      resizable={false}
      minimizable={false}
      maximizable={false}
      closable={false}
      closeOnEscape={false}
      title="Watching"
      defaultSize={BAR}
      defaultPosition={place(currentWatch()?.bounds)}
      ref={(r) => {
        ref = r;
        const w = currentWatch();
        if (w) r.setBounds({ origin: place(w.bounds), size: BAR });
      }}
    >
      <UiTheme.Provider value={appearance()}>
        <If when={currentWatch()}>
          {(w) => <Bar watch={w} />}
        </If>
      </UiTheme.Provider>
    </Window>
  );
}
