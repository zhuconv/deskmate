// Settings, from the ⋯ menu or ⌘,: the computer the agents work on, whether Deskmate's local server answers, and the
// app's version.
import { View, type JSX } from "nsh";
import { Window } from "nsh/desktop";
import manifest from "../nsh.json";
import { openSettings, settingsOpen } from "./chrome";
import { sizeToken, space, TextLabel, textRecipe, token, UiTheme } from "./obf/appearance";
import { Icon } from "./obf/icon";
import { StatusDot } from "./obf/selection";
import { backendProblem } from "./store";
import { appearance } from "./theme";

function Group(props: { title: string; children?: JSX.Element }) {
  return (
    <View role="group" accessibilityLabel={props.title} style={{ gap: space(2) }}>
      <TextLabel tone="secondary" style={textRecipe("type.flow.support")}>{props.title}</TextLabel>
      <View style={{ paddingHorizontal: space(4), paddingVertical: space(3), gap: space(1), borderRadius: sizeToken("radius.lg"),
        borderWidth: sizeToken("border.width.default"), borderColor: token("color.border.subtle"),
        backgroundColor: token("color.surface.raised") }}>
        {props.children}
      </View>
    </View>
  );
}

function Shortcut(props: { label: string; keys: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 2 }}>
      <TextLabel style={textRecipe("type.body.sm")}>{props.label}</TextLabel>
      <TextLabel tone="secondary" style={{ ...textRecipe("type.flow.meta"), fontVariant: ["tabular-nums"] }}>{props.keys}</TextLabel>
    </View>
  );
}

function SettingsPage() {
  const problem = () => backendProblem();
  return (
    <View testID="settings" style={{ flex: 1, gap: space(5), paddingHorizontal: space(6), paddingVertical: space(5),
      backgroundColor: token("color.surface.scene") }}>
      <Group title="Computer">
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(3) }}>
          <Icon name="monitor" size="sm" tone="muted" />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <TextLabel style={textRecipe("type.body.sm")}>This Mac</TextLabel>
            <TextLabel tone="muted" style={{ ...textRecipe("type.flow.support"), numberOfLines: 2 }}>
              {problem() ?? "Agents work here. Deskmate's local server is running."}
            </TextLabel>
          </View>
          <StatusDot size={space(2)} color={token(problem() ? "color.status.warning.content" : "color.status.success.content")} />
        </View>
      </Group>
      <Group title="Shortcuts">
        <Shortcut label="New task" keys="⌘N" />
        <Shortcut label="Show or hide the sidebar" keys="⌃⌘S" />
        <Shortcut label="Settings" keys="⌘," />
      </Group>
      <Group title="About">
        <TextLabel style={textRecipe("type.body.sm")}>{`Deskmate ${manifest.version}`}</TextLabel>
      </Group>
    </View>
  );
}

export function SettingsWindow() {
  return (
    <Window id="settings" title="Settings" open={settingsOpen()}
      onOpenChange={(event) => (event.open ? openSettings() : settingsOpen.set(false))}
      defaultSize={{ width: 440, height: 400 }} resizable={false} minimizable={false} maximizable={false}>
      <UiTheme.Provider value={appearance()}>
        <SettingsPage />
      </UiTheme.Provider>
    </Window>
  );
}
