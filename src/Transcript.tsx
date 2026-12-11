// The conversation: one virtualized list of rows (questions, answers, thoughts, steps).
import { computed, List, View } from "nsh";
import { TextView } from "nsh/base";
import type { Item } from "./api";
import { space, token } from "./obf/appearance";
import { FlowBody, TurnNotice, UserMessageSurface } from "./obf/conversation";
import { ExploreGroup, ThinkingBlock } from "./obf/flowChat";
import { ToolCard, toolGlyphs } from "./obf/toolCard";
import { outcome, secs, STATUS_WORDS, toolStatus } from "./format";
import { isOpen, rowNow, rows, toggleOpen, type Row } from "./store";

const COLUMN = 760;
// A recycled row can be asked for its old kind's fields for a moment while it changes kind.
const EMPTY: Item = { role: "note", text: "" };

function Step(props: { item: () => Item | undefined; rowKey: string }) {
  const it = () => props.item() ?? EMPTY;
  const failed = () => it().status === "failed";
  const details = () => [it().detail, it().tip && it().tip !== it().what ? it().tip : ""].filter(Boolean).join("\n");
  return (
    <ToolCard
      action={it().what || it().name || "?"}
      status={toolStatus(it().status)}
      statusLabel={it().status === "running" && it().time ? secs((rowNow() - (it().time ?? 0)) * 1000) : undefined}
      outcome={outcome(it().status)}
      glyph={it().cua ? toolGlyphs.window : toolGlyphs.terminal}
      trailing={<FlowBody tone="muted">{it().status === "running" || (it().ms ?? 0) < 100 ? "" : secs(it().ms)}</FlowBody>}
      detailsAvailable={!!details()}
      isExpanded={isOpen(props.rowKey)}
      onExpandedChange={() => toggleOpen(props.rowKey)}
      error={failed() && it().detail ? it().detail : undefined}
    >
      <If when={details() && !failed()}>
        <FlowBody tone="muted">{`${STATUS_WORDS[it().status ?? "done"]}${details() ? "\n" + details() : ""}`}</FlowBody>
      </If>
    </ToolCard>
  );
}

function Thought(props: { item: () => Item | undefined; rowKey: string }) {
  const it = () => props.item() ?? EMPTY;
  // A thought still being written counts on from its first words.
  const label = () => (it().open ? `Thinking ${secs((rowNow() - (it().time ?? rowNow())) * 1000)}`
    : (it().ms ?? 0) >= 100 ? `Thought for ${secs(it().ms)}` : "Thought");
  return (
    <ThinkingBlock
      label={label()}
      status={it().text ? it().title : "Only its time was recorded"}
      reasoningKind="summary"
      streaming={!!it().open}
      expanded={isOpen(props.rowKey) && !!it().text}
      onToggle={() => toggleOpen(props.rowKey)}
    >
      <FlowBody tone="secondary">{it().text}</FlowBody>
    </ThinkingBlock>
  );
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
  return (
    <View style={{ width: "100%", maxWidth: COLUMN, alignSelf: "center", paddingHorizontal: space(6), paddingVertical: space(1) }}>
      {kind() === "user" ? (
        <View style={{ paddingTop: space(4) }}>
          <UserMessageSurface>
            <FlowBody>{item().text}</FlowBody>
          </UserMessageSurface>
        </View>
      ) : kind() === "assistant" ? (
        <TextView markdown={item().text ?? ""} selectable styles={{ paragraph: { color: token("color.content.primary") } }} />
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
          <View style={{ gap: space(1) }}>
            <Each of={group()} key={(i) => i.id ?? i.time ?? 0}>
              {(i) => <Step item={i} rowKey={`${key()}:${i().id}`} />}
            </Each>
          </View>
        </ExploreGroup>
      ) : kind() === "live" ? (
        <ThinkingBlock
          label={`${liveLabel()} ${secs((rowNow() - since()) * 1000)}`}
          streaming
          mountContent={false}
        />
      ) : (
        <TurnNotice tone="muted" title={item().text ?? ""} />
      )}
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
      estimatedItemSize={40}
      contentStyle={{ paddingVertical: space(4) }}
      style={{ flex: 1, minHeight: 0 }}
      testID="transcript"
    >
      {(row) => <RowView row={row} />}
    </List>
  );
}
