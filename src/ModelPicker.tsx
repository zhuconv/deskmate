// The composer's agent, model and effort picker, as zenius's agent sidebar has it (panel.js: renderPicker, rowsOf,
// openFly, pickModel). The pick button names the model in use and its effort. Above it opens a search; a bar of
// model families, one per agent (Claude: Claude Code's models, GPT: Codex's, Gemini: agy's); the open family's
// newest models, each with the effort it runs with and a ✓ on the one in use; and the efforts in a flyout beside a
// row. The search keeps the focus: ↑ ↓ move, → opens the efforts and ← closes them, Enter picks, Esc closes, and
// typing filters. A new task starts on the family picked; a task keeps the agent it started with, and a model
// picked in it goes to its session, after the running turn when the agent is working.
import { computed, effect, keymap, Scroll, signal, View, type InputRef, type ViewRef } from "nsh";
import { Popover } from "nsh/base";
import { focusPaint, Glyph, sizeToken, space, token, TextLabel, textRecipe } from "./obf/appearance";
import { ComposerInput } from "./obf/composer";
import { Icon } from "./obf/icon";
import { SegmentedControl } from "./obf/segmented";
import { overlayFrameStyle } from "./obf/surfaces";
import { AGENT_LABELS, type AgentKind } from "./acp/agents";
import {
  cachedOptions, choicesOf, concreteModel, DEFAULT_MODEL, effortFor, effortOption, familyOf, learnOptions, loadPicks,
  modelGeneration, modelOption, nameOf, newestModels, optionValues, pickKind, pickModelFor, preferredModel,
  type ConfigOption,
} from "./acp/options";
import type { Task } from "./tasks";

interface Row {
  /** The model, "" for an agent that hasn't reported its models: its name stands for it. */
  value: string;
  name: string;
  /** The effort it runs with, "" when its agent has none. */
  effort: string;
  effortName: string;
  current: boolean;
  versioned: boolean;
}

/** A task's own settings: a task from before a hot update has none. */
const liveOptions = (task: Task | null, kind: AgentKind): ConfigOption[] | null =>
  task && task.kind === kind ? task.configOptions?.() ?? null : null;

/** An agent's settings as the picker shows them: the task's session's own, or before a session exists, the last ones
 * the agent reported with the person's picks in them. A pick the session hasn't taken yet shows at once. */
function settingsOf(kind: AgentKind, task: Task | null) {
  const live = liveOptions(task, kind);
  const picked = live ? task?.pickedModel?.() ?? null : null;
  const options = live ?? cachedOptions(kind) ?? [];
  const value = (option: ConfigOption, wanted: string) => (optionValues(option).includes(wanted) ? wanted : option.currentValue);
  const model = modelOption(options);
  const effort = effortOption(options);
  // Claude Code's "default" shows as the model it runs as.
  const modelValue = model
    ? concreteModel(model, picked ? value(model, picked) : live ? model.currentValue : value(model, preferredModel(kind)))
    : "";
  // Each model keeps its own effort.
  const effortValue = effort ? (live && !picked ? effort.currentValue : value(effort, effortFor(kind, modelValue))) : "";
  return { model, modelValue, effort, effortValue, live };
}

/** A family's rows: its newest models, each with the effort it runs with. */
function rowsOf(kind: AgentKind, own: AgentKind, task: Task | null): Row[] {
  const { model, modelValue, effort, effortValue, live } = settingsOf(kind, task);
  const mine = kind === own;
  const choices = newestModels(choicesOf(model).filter((c) => c.value !== DEFAULT_MODEL), mine ? modelValue : null);
  if (!choices.length) {
    return [{ value: "", name: AGENT_LABELS[kind], effort: "", effortName: "", current: mine, versioned: false }];
  }
  return choices.map((c) => {
    let value = "";
    if (effort) {
      value = mine && live && c.value === modelValue ? effortValue : effortFor(kind, c.value);
      if (!optionValues(effort).includes(value)) value = effort.currentValue;
    }
    return {
      value: c.value,
      name: c.name || c.value,
      effort: value,
      effortName: effort ? nameOf(effort, value) : "",
      current: mine && c.value === modelValue,
      versioned: modelGeneration(c) !== null,
    };
  });
}

export function ModelPicker(props: {
  /** The task shown, or null while a new one is being written. */
  task: () => Task | null;
  /** The agent a new task starts. */
  kind: () => AgentKind;
  onKind: (kind: AgentKind) => void;
  /** The agents offered. */
  kinds: AgentKind[];
  /** What the picker opens against (the composer), else the pick button: below a new task's composer, which stands
   * mid-page under the welcome, and above a task's, at the foot of its conversation (either flips when only the other
   * side has room). */
  anchor?: () => ViewRef | null;
}) {
  void loadPicks();
  const open = signal(false);
  const family = signal<AgentKind>(props.kind());
  const query = signal("");
  const active = signal<string | null>(null);
  const flyFor = signal<string | null>(null);
  const flyActive = signal<string | null>(null);
  const caret = signal(0);
  const rowRefs = new Map<string, ViewRef>();
  let search: InputRef | null = null;
  let hover: ReturnType<typeof setTimeout> | null = null;

  const own = () => props.task()?.kind ?? props.kind();
  /** A task keeps the agent it started with: a session can't move to another. */
  const locked = () => !!props.task();

  const current = computed(() => {
    const kind = own();
    const s = settingsOf(kind, props.task());
    const agent = AGENT_LABELS[kind];
    const model = s.model ? nameOf(s.model, s.modelValue) : "";
    const effort = s.effort ? nameOf(s.effort, s.effortValue) : "";
    const tip = `${agent}${model ? ` · ${model}` : ""}${effort ? ` · ${effort}` : ""}${locked() ? " (this task's agent)" : ""}`;
    return { model: model || agent, effort, tip };
  });

  /** The bar's families: every agent offered, and the task's own. Claude first, then GPT, the others after. */
  const families = computed(() => {
    const rank = (name: string) => ["Claude", "GPT"].indexOf(name) >>> 0;
    const kinds = props.kinds.includes(own()) ? props.kinds : [own(), ...props.kinds];
    const list = kinds.map((kind) => ({ kind, agent: AGENT_LABELS[kind], name: familyOf(kind) }))
      .sort((a, b) => rank(a.name) - rank(b.name));
    // Two agents of one family go by their own names.
    return list.map((f) => (list.filter((g) => g.name === f.name).length > 1 ? { ...f, name: f.agent } : f));
  });

  /** The open family's rows as the search leaves them: models without a version first, then a rule. */
  const shown = computed(() => {
    const words = query().trim().toLowerCase().split(/\s+/).filter(Boolean);
    const rows = rowsOf(family(), own(), props.task()).filter((r) => words.every((w) => r.name.toLowerCase().includes(w)));
    return [...rows.filter((r) => !r.versioned), ...rows.filter((r) => r.versioned)];
  });

  const activeRow = () => {
    const rows = shown();
    return rows.find((r) => r.value === active()) ?? rows.find((r) => r.current) ?? rows[0] ?? null;
  };
  /** The open family's efforts: the task's session's, or the last ones its agent reported. */
  const efforts = () => effortOption(liveOptions(props.task(), family()) ?? cachedOptions(family()));
  const flyRow = () => {
    const row = shown().find((r) => r.value === flyFor());
    return row && row.value && row.effort && efforts() ? row : null;
  };

  const clearHover = () => {
    if (hover) clearTimeout(hover);
    hover = null;
  };
  const closeFly = () => {
    flyFor.set(null);
    flyActive.set(null);
  };
  const openFly = (row: Row) => {
    if (!row.value || !row.effort || !efforts()) {
      closeFly();
      return;
    }
    if (flyFor() !== row.value) flyActive.set(row.effort);
    flyFor.set(row.value);
  };
  const openPicker = () => {
    family.set(own());
    active.set(null);
    query.set("");
    caret.set(0);
    closeFly();
    open.set(true);
  };
  const close = () => {
    clearHover();
    closeFly();
    open.set(false);
  };

  /** Picks a model of the open family, with an effort or with its own. For a new task, the family's agent starts it. */
  const pick = (value: string, effort: string | null = null) => {
    const kind = family();
    close();
    const task = props.task();
    if (task) {
      // A task from before a hot update can't take a pick.
      if (kind === task.kind && value) task.pickModel?.(value, effort);
      return;
    }
    props.onKind(kind);
    pickKind(kind);
    if (value) pickModelFor(kind, value, effort, cachedOptions(kind));
  };

  const choose = () => {
    if (!open()) return;
    const fly = flyRow();
    if (fly) {
      pick(fly.value, flyActive());
      return;
    }
    const row = activeRow();
    if (row) pick(row.value);
  };

  /** Moves through the rows, or through the efforts while the flyout is open. */
  const step = (by: number) => {
    if (flyRow()) {
      const values = optionValues(efforts());
      const i = values.indexOf(flyActive() ?? "");
      flyActive.set(values[Math.max(0, Math.min(values.length - 1, i + by))] ?? null);
      return;
    }
    const values = shown().map((r) => r.value);
    const i = values.indexOf(activeRow()?.value ?? "");
    const next = values[Math.max(0, Math.min(values.length - 1, i < 0 ? 0 : i + by))];
    if (next === undefined) return;
    active.set(next);
    rowRefs.get(next)?.reveal({ vertical: "nearest", animated: false });
  };

  const selectFamily = (kind: AgentKind) => {
    if (kind === family()) return;
    family.set(kind);
    active.set(null);
    closeFly();
    search?.focus();
  };

  // An agent that hasn't reported its models offers only its name: it is asked for them, and the picker redraws
  // when they come. Not a task's own agent, whose session reports them.
  effect(() => {
    if (!open()) return;
    const kind = family();
    if (props.task()?.kind === kind) return;
    if (!settingsOf(kind, null).model) learnOptions(kind);
  });

  // The keys work while the search has the focus, which an input keeps for itself otherwise.
  effect(() => {
    if (!open()) return;
    const off = keymap.bind({ up: () => step(-1), down: () => step(1) }, { when: "always", repeat: true });
    const offEnter = keymap.bind("enter", choose, { when: "always" });
    return () => {
      off();
      offEnter();
    };
  });
  effect(() => {
    if (!open() || flyRow()) return;
    const row = activeRow();
    // → moves the caret until it is at the end of the search.
    if (!row?.value || !row.effort || caret() < query().length) return;
    return keymap.bind("right", () => openFly(row), { when: "always" });
  });
  effect(() => {
    if (!open() || !flyRow()) return;
    return keymap.bind("left", closeFly, { when: "always" });
  });

  const trigger = (
    <View role="button" testID="model-pick" accessibilityLabel={`Agent and model: ${current().tip}`}
      accessibilityState={{ expanded: open() }}
      tooltip={open() ? undefined : current().tip}
      style={{ flexDirection: "row", alignItems: "center", gap: space(1), minWidth: 0,
        maxWidth: sizeToken("control.flowChat.capsuleInlineSize"), cursor: "pointer",
        minHeight: sizeToken("control.chatComposer.controlHeight"), paddingHorizontal: space(2),
        borderRadius: sizeToken("radius.sm"), borderWidth: sizeToken("border.width.default"),
        borderColor: token(open() ? "color.border.strong" : "color.border.default"),
        backgroundColor: token(open() ? "color.action.quiet.hover" : "color.surface.subtle") }}
      focusVisibleStyle={focusPaint()}
      hoverStyle={{ backgroundColor: token("color.action.quiet.hover"), borderColor: token("color.border.strong") }}>
      <TextLabel style={{ ...textRecipe("type.label.sm"), flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
        {current().model}
      </TextLabel>
      <If when={current().effort}>
        <TextLabel tone="muted" style={textRecipe("type.flow.support")}>{current().effort}</TextLabel>
      </If>
      <Icon name={open() ? "chevron-up" : "chevron-down"} size="xs" tone="secondary" />
    </View>
  );

  const effortRows = () => {
    const row = flyRow();
    const option = efforts();
    return row && option ? choicesOf(option).map((c) => ({ value: c.value, name: c.name || c.value, own: c.value === row.effort })) : [];
  };

  return (
    // Esc goes to the popover on top: the efforts' first, then the picker's.
    <Popover open={open()} placement={props.task() ? "top" : "bottom"} align="start" offset={6} margin={8} anchor={props.anchor?.() ?? null}
      onOpenChange={(event) => (event.open ? openPicker() : close())}
      trigger={trigger}
      popupStyle={[overlayFrameStyle("menu"), { width: 288, maxHeight: 440, padding: 0, overflow: "hidden" }]}>
      <View testID="model-picker" style={{ minHeight: 0, flexShrink: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 14, paddingVertical: 9,
          borderBottomWidth: 1, borderColor: token("color.border.subtle") }}>
          <Glyph paths="search" size={15} tone="muted" />
          <ComposerInput testID="model-search" accessibilityLabel="Search models" placeholder="Search models" autoFocus
            value={query()} ref={(view) => { search = view; }} submitBehavior="submit" onSubmit={choose}
            onChange={({ value }) => {
              query.set(value);
              caret.set(value.length);
              active.set(null);
              closeFly();
            }}
            onSelectionChange={({ end }) => caret.set(end)}
            style={{ flex: 1, minWidth: 0, fontSize: 13.5 }} />
        </View>
        <If when={families().length > 1}>
          <View style={{ paddingHorizontal: 10, paddingTop: 9, paddingBottom: 3 }}>
            <SegmentedControl<AgentKind> label="Model family" size="xs" fill value={family()}
              onValueChange={selectFamily}
              options={families().map((f) => ({
                value: f.kind,
                label: f.name,
                disabled: locked() && f.kind !== own(),
                ariaLabel: locked() && f.kind !== own() ? `${f.agent}: a task keeps the agent it started with` : f.agent,
              }))} />
          </View>
        </If>
        <Scroll scrollbar style={{ flexShrink: 1, minHeight: 0 }} contentStyle={{ paddingHorizontal: 6, paddingTop: 4, paddingBottom: 6 }}>
          <If when={shown().length > 0} else={<TextLabel size={13} tone="muted" style={{ padding: 10 }}>No models match</TextLabel>}>
            <Each of={shown()} key={(r) => `${family()}:${r.value}`}>
              {(row) => {
                const isActive = () => activeRow()?.value === row().value;
                // The first row with a version, after the ones without: a rule goes above it.
                const firstVersioned = () => {
                  const rows = shown();
                  const i = rows.findIndex((r) => r.value === row().value);
                  return row().versioned && i > 0 && !rows[i - 1].versioned;
                };
                let view: ViewRef | null = null;
                return (
                  <View>
                    <If when={firstVersioned()}>
                      <View style={{ height: 1, marginHorizontal: 10, marginVertical: 5, backgroundColor: token("color.border.subtle") }} />
                    </If>
                    <View role="option" testID={`model-row-${row().value || "agent"}`}
                      accessibilityLabel={`${row().name}${row().effortName ? `, ${row().effortName}` : ""}`}
                      accessibilityState={{ selected: row().current }}
                      ref={(next) => {
                        // Another family's row of the same model may have taken the key since.
                        const value = row().value;
                        if (next) rowRefs.set(value, next);
                        else if (rowRefs.get(value) === view) rowRefs.delete(value);
                        view = next;
                      }}
                      onPress={() => pick(row().value)}
                      onMouseEnter={() => {
                        const r = row();
                        active.set(r.value);
                        if (flyFor() === r.value) return;
                        clearHover();
                        // A row the pointer rests on opens its efforts.
                        hover = setTimeout(() => {
                          if (open() && activeRow()?.value === r.value) openFly(r);
                        }, 160);
                      }}
                      style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 33, paddingHorizontal: 10,
                        borderRadius: 8, backgroundColor: isActive() ? token("color.action.quiet.hover") : undefined }}>
                      <TextLabel size={13.5} lineHeight={20} style={{ flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
                        {row().name}
                      </TextLabel>
                      <If when={row().effortName}>
                        <TextLabel size={13.5} lineHeight={20} tone="muted">{row().effortName}</TextLabel>
                      </If>
                      <View style={{ marginLeft: "auto", flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        <If when={row().current}>
                          <Glyph paths="check" size={14} tone="muted" />
                        </If>
                        <If when={row().value && row().effort}>
                          <TextLabel size={15} lineHeight={18} tone="muted" style={{ opacity: isActive() ? 1 : 0 }}>›</TextLabel>
                        </If>
                      </View>
                    </View>
                  </View>
                );
              }}
            </Each>
          </If>
        </Scroll>
        <Popover open={!!flyRow()} anchor={rowRefs.get(flyFor() ?? "") ?? null} placement="right" align="start" offset={10}
          closeOnEscape={false} closeOnPressOutside={false} onCancel={closeFly}
          popupStyle={[overlayFrameStyle("menu"), { minWidth: 124, padding: 6 }]}>
          <View testID="effort-flyout" role="listbox" accessibilityLabel={`Effort for ${flyRow()?.name ?? ""}`} style={{ gap: 2 }}>
            <Each of={effortRows()} key={(e) => e.value}>
              {(e) => (
                <View role="option" testID={`effort-row-${e().value}`} accessibilityLabel={e().name}
                  accessibilityState={{ selected: e().own }}
                  onPress={() => pick(flyFor() ?? "", e().value)}
                  onMouseEnter={() => flyActive.set(e().value)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 30, paddingHorizontal: 10,
                    borderRadius: 8, backgroundColor: flyActive() === e().value ? token("color.action.quiet.hover") : undefined }}>
                  <TextLabel size={13.5} lineHeight={20}>{e().name}</TextLabel>
                  <If when={e().own}>
                    <View style={{ marginLeft: "auto" }}>
                      <Glyph paths="check" size={14} tone="muted" />
                    </View>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </Popover>
      </View>
    </Popover>
  );
}

