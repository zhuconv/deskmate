// The conversation: one virtualized list of rows (questions, answers, and each turn's work: its thoughts and steps
// in one box under a head row, open while the agent works and folded once the turn ends).
import { computed, List, View } from "nsh";
import { TextView } from "nsh/base";
import type { Item } from "./api";
import { AgentMark } from "./AgentStatus";
import { sizeToken, space, textRecipe, TextLabel, token } from "./obf/appearance";
import { ScrollArea } from "./obf/content";
import {
  FlowBody, FlowDisclosureRow, FlowRowIconSlot, flowSize, flowTranscriptRowStyle, ToolCardDetails, TurnNotice, UserMessageSurface,
} from "./obf/conversation";
import { ExploreGroup } from "./obf/flowChat";
import { Icon, type LibraryIconName } from "./obf/icon";
import { StatusPill } from "./obf/selection";
import { Spinner } from "./obf/spinner";
import { outcome, secs, STATUS_WORDS, toolStatus } from "./format";
import { isOpen, rowNow, rows, toggleActivity, toggleOpen, type Box, type Row } from "./store";

export const COLUMN = 680;
// A recycled row can be asked for its old kind's fields for a moment while it changes kind.
const EMPTY: Item = { role: "note", text: "" };

// Both session sources supply the short tool name. Never infer the action from its displayed text.
const stepIcons: Record<string, LibraryIconName> = {
  list_windows: "layers", list_apps: "layout-grid", launch_app: "external-link", bring_to_front: "floating-window",
  get_window_state: "eye", get_desktop_state: "monitor", get_browser_state: "eye", get_accessibility_tree: "list",
  browser_navigate: "globe", browser_prepare: "browser", page: "book-open", zoom: "search", verify_state: "check-circle",
  click: "mouse-pointer-click", double_click: "mouse-pointer-click", right_click: "mouse-pointer-click",
  browser_click: "mouse-pointer-click", move_cursor: "mouse-pointer", browser_pointer: "mouse-pointer", drag: "mouse-pointer",
  type_text: "keyboard", browser_type: "keyboard", set_value: "edit", hotkey: "command", press_key: "keyboard",
  invoke_menu: "menu", scroll: "swap", clipboard_read: "clipboard-paste", clipboard_write: "copy",
  run_script: "code", run_steps: "list-todo", check_permissions: "shield-check",
  Read: "file-text", view_file: "file-text", Edit: "edit", MultiEdit: "edit", Write: "edit",
  Grep: "search", Glob: "search", ToolSearch: "search", WebSearch: "search", WebFetch: "globe",
  LS: "folder", list_dir: "folder", grep_search: "search", find_by_name: "search",
};

function Chevron(props: { expanded: boolean }) {
  return <Icon name={props.expanded ? "chevron-down" : "chevron-right"} size="xs" tone="muted" />;
}

// A new event can arrive just before the next clock tick.
const elapsed = (since: number) => secs(Math.max(0, rowNow() - since) * 1000);

function Step(props: { item: () => Item | undefined; rowKey: string }) {
  const it = () => props.item() ?? EMPTY;
  const label = () => it().what || it().name || "?";
  const failed = () => toolStatus(it().status) === "error";
  const running = () => toolStatus(it().status) === "running";
  const duration = () => {
    const { time, ms } = it();
    if (running()) return time ? elapsed(time) : "";
    return (ms ?? 0) < 100 ? "" : secs(ms);
  };
  const details = computed(() => {
    const { detail, tip, what } = it();
    return [detail, tip !== what ? tip : ""].filter(Boolean).join("\n");
  });
  const expanded = () => !!details() && isOpen(props.rowKey);
  return (
    <View>
      <FlowDisclosureRow label={label()} expanded={expanded()}
        onPress={details() ? () => toggleOpen(props.rowKey) : undefined}
        style={flowTranscriptRowStyle(space(6), !!details())}>
        <If when={running() || failed()} else={
          <Icon name={stepIcons[it().name ?? ""] ?? (it().cua ? "floating-window" : "terminal")} size="sm" tone="muted"
            style={{ transform: it().name === "scroll" ? [{ rotate: "90deg" }] : undefined }} />
        }>
          <AgentMark state={running() ? "working" : "failed"} />
        </If>
        <TextLabel tone={failed() ? "danger" : "default"}
          style={{ ...textRecipe("type.flow.control"), minWidth: 0, flexShrink: 1 }}>{label()}</TextLabel>
        <If when={duration()}>
          <TextLabel tone="muted" style={{ ...textRecipe("type.flow.meta"), fontVariant: ["tabular-nums"] }}>
            {duration()}
          </TextLabel>
        </If>
        <If when={outcome(it().status)}>
          {(result) => <StatusPill label={result().label} tone={result().tone} style={{ alignSelf: "center" }} />}
        </If>
        <If when={details()}><Chevron expanded={expanded()} /></If>
      </FlowDisclosureRow>
      <If when={expanded()}>
        <ToolCardDetails style={{ marginLeft: flowSize("rowIconSize") + space(2), marginVertical: space(1) }}>
          <FlowBody tone={failed() ? "danger" : "secondary"}>
            {failed() ? details() : `${STATUS_WORDS[it().status ?? "done"]}\n${details()}`}
          </FlowBody>
        </ToolCardDetails>
      </If>
    </View>
  );
}

function Thought(props: { item: () => Item | undefined; rowKey: string; liveLabel?: string }) {
  const it = () => props.item() ?? EMPTY;
  const streaming = () => !!props.liveLabel || !!it().open;
  const label = () => props.liveLabel ?? (it().open ? `Thinking ${elapsed(it().time ?? rowNow())}`
    : (it().ms ?? 0) >= 100 ? `Thought for ${secs(it().ms)}` : "Thought");
  const summary = () => props.liveLabel ? "" : it().text ? it().title : "Only its time was recorded";
  const expanded = () => !!it().text && isOpen(props.rowKey);
  return (
    <View>
      <FlowDisclosureRow label={label()} accessibilityHint={summary()} expanded={expanded()}
        onPress={it().text ? () => toggleOpen(props.rowKey) : undefined}
        style={flowTranscriptRowStyle(sizeToken("control.iconButton.xsSize"), !!it().text)}>
        <FlowRowIconSlot size={flowSize("rowIconSize")}>
          <If when={streaming()} else={<If when={it().text}><Chevron expanded={expanded()} /></If>}>
            <AgentMark state="working" />
          </If>
        </FlowRowIconSlot>
        <TextLabel tone="secondary" style={{ ...textRecipe("type.label.sm"), fontVariant: ["tabular-nums"] }}>
          {label()}
        </TextLabel>
        <If when={summary()}>
          <TextLabel style={{ ...textRecipe("type.flow.support"), color: token("color.content.caption"),
            minWidth: 0, flexShrink: 1, numberOfLines: 1, textOverflow: "ellipsis" }}>{summary()}</TextLabel>
        </If>
        <If when={streaming() && it().text}><Chevron expanded={expanded()} /></If>
      </FlowDisclosureRow>
      <If when={expanded()}>
        <ToolCardDetails style={{ marginLeft: flowSize("rowIconSize") + space(2), marginVertical: space(1) }}>
          <If when={streaming()} else={<FlowBody tone="secondary">{it().text}</FlowBody>}>
            <ScrollArea edgeFade style={{ maxHeight: flowSize("rowIconSize") * 9 }}>
              <FlowBody tone="secondary">{it().text}</FlowBody>
            </ScrollArea>
          </If>
        </ToolCardDetails>
      </If>
    </View>
  );
}

function Answer(props: { markdown: string }) {
  return (
    <TextView markdown={props.markdown} selectable styles={{
      paragraph: { ...textRecipe("type.flow.body"), color: token("color.content.primary") },
      // NSH draws top/left on the grid and right/bottom on each cell. Keep only the row separators.
      tableGrid: { width: "fit-content", maxWidth: "100%", borderTopWidth: 0, borderLeftWidth: 0 },
      tableHead: { backgroundColor: token("color.surface.subtle") },
      tableCell: { ...textRecipe("type.body.sm"), color: token("color.content.primary"),
        paddingHorizontal: space(2), paddingVertical: space(1), borderRightWidth: 0,
        borderBottomWidth: sizeToken("border.width.default"), borderBottomColor: token("color.border.subtle") },
      tableHeaderCell: { ...textRecipe("type.label.sm"), color: token("color.content.secondary") },
    }} />
  );
}

/** A turn's work, folded to one line: "Working · 7 steps", or "Worked for 9s · 12 steps" once the turn ends. */
function ActivityHead(props: { row: () => Row }) {
  const a = () => {
    const r = props.row();
    return r.kind === "activity" ? r : null;
  };
  const label = () => {
    const r = a();
    if (!r) return "";
    return r.live ? "Working" : r.steps ? `Worked for ${secs(r.ms)}` : `Thought for ${secs(r.ms)}`;
  };
  const steps = () => (a()?.steps ? `${a()!.steps} step${a()!.steps === 1 ? "" : "s"}` : "");
  const flag = () => {
    const r = a();
    return !r ? "" : r.failed ? `${r.failed} failed` : r.flagged ? `${r.flagged} unconfirmed` : "";
  };
  const radius = () => sizeToken("radius.lg");
  return (
    <View role="button" accessibilityLabel={[label(), steps(), flag()].filter(Boolean).join(", ")}
      accessibilityState={{ expanded: !!a()?.open }}
      onPress={() => { const r = a(); if (r) toggleActivity(r.key, r.open); }}
      style={{ flexDirection: "row", alignItems: "center", gap: space(2), minHeight: space(8) + 2, paddingHorizontal: space(3),
        cursor: "pointer", borderWidth: sizeToken("border.width.default"), borderColor: token("color.border.subtle"),
        borderTopLeftRadius: radius(), borderTopRightRadius: radius(),
        borderBottomLeftRadius: a()?.open ? 0 : radius(), borderBottomRightRadius: a()?.open ? 0 : radius() }}
      hoverStyle={{ backgroundColor: token("color.action.quiet.hover") }}>
      {a()?.live ? <Spinner size={12} color={token("color.accent.default")} /> : <Chevron expanded={!!a()?.open} />}
      <TextLabel style={{ ...textRecipe("type.flow.support"), fontWeight: "500", color: token("color.content.primary") }}>{label()}</TextLabel>
      <If when={steps()}>
        <TextLabel tone="secondary" style={textRecipe("type.flow.support")}>{`· ${steps()}`}</TextLabel>
      </If>
      <If when={flag()}>
        <TextLabel style={{ ...textRecipe("type.flow.support"),
          color: token(a()?.failed ? "color.status.danger.content" : "color.status.warning.content") }}>{`· ${flag()}`}</TextLabel>
      </If>
    </View>
  );
}

/** The sides of an open turn's box, and its bottom on the box's last row. */
function boxStyle(box: Box | undefined) {
  if (!box) return undefined;
  const width = sizeToken("border.width.default");
  const sides = { borderLeftWidth: width, borderRightWidth: width, borderColor: token("color.border.subtle"), paddingHorizontal: space(2) };
  if (box === "mid") return sides;
  const radius = sizeToken("radius.lg");
  return { ...sides, borderBottomWidth: width, borderBottomLeftRadius: radius, borderBottomRightRadius: radius, paddingBottom: space(2) };
}

function RowView(props: { row: () => Row }) {
  const kind = computed(() => props.row().kind);
  const item = () => {
    const row = props.row();
    return "item" in row ? row.item : EMPTY;
  };
  const group = () => {
    const row = props.row();
    return row.kind === "group" ? row.items : [];
  };
  const since = () => {
    const row = props.row();
    return row.kind === "live" ? row.since : rowNow();
  };
  const liveLabel = () => {
    const row = props.row();
    return (row.kind === "live" && row.label) || "Thinking";
  };
  const key = () => props.row().key;
  const box = () => {
    const row = props.row();
    return "box" in row ? row.box : undefined;
  };
  return (
    <View style={{ width: "100%", maxWidth: COLUMN, alignSelf: "center", paddingHorizontal: space(6),
      paddingTop: kind() === "activity" ? space(3) : kind() === "assistant" || kind() === "user" || kind() === "note" ? space(2) : 0,
      paddingBottom: kind() === "assistant" || kind() === "user" || kind() === "note" ? space(2) : 0 }}>
      <View style={boxStyle(box())}>
      {kind() === "activity" ? (
        <ActivityHead row={props.row} />
      ) : kind() === "user" ? (
        <View style={{ paddingTop: space(4) }}>
          <UserMessageSurface>
            <FlowBody>{item().text}</FlowBody>
          </UserMessageSurface>
        </View>
      ) : kind() === "assistant" ? (
        <Answer markdown={item().text ?? ""} />
      ) : kind() === "thinking" ? (
        <Thought item={item} rowKey={key()} />
      ) : kind() === "tool" ? (
        <Step item={item} rowKey={key()} />
      ) : kind() === "group" ? (
        <ExploreGroup
          summary={`Looked at ${group().length} things`}
          expanded={isOpen(key())}
          onExpandedChange={() => toggleOpen(key())}
          streaming={group().some((i) => i.status === "running")}
        >
          <View>
            <Each of={group()} key={(i) => i.id ?? i.time ?? 0}>
              {(i) => <Step item={i} rowKey={`${key()}:${i().id}`} />}
            </Each>
          </View>
        </ExploreGroup>
      ) : kind() === "live" ? (
        <Thought item={item} rowKey={key()} liveLabel={`${liveLabel()} ${elapsed(since())}`} />
      ) : (
        <TurnNotice tone="muted" title={item().text ?? ""} />
      )}
      </View>
    </View>
  );
}

export function Transcript() {
  return (
    <List
      each={rows()}
      keyExtractor={(row) => row.key}
      initialScrollAtEnd
      maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 120 }}
      estimatedItemSize={space(8)}
      contentStyle={{ paddingVertical: space(4) }}
      style={{ flex: 1, minHeight: 0 }}
      testID="transcript"
    >
      {(row) => <RowView row={row} />}
    </List>
  );
}
