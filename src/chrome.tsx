// The window's own controls beside macOS's buttons: the sidebar's toggle, and a menu with New task and Settings.
// They sit in the sidebar's top row while it shows and at the start of the canvas's header while it's hidden; the
// menu bar has the same commands, with their shortcuts.
import { effect, signal, Storage, View } from "nsh";
import { Menu, MenuItem, MenuSeparator } from "nsh/base";
import { isAvailable, Menu as MenuBar } from "nsh/desktop";
import { sizeToken, space, TextLabel, token } from "./obf/appearance";
import { IconButton } from "./obf/controls";
import { Icon } from "./obf/icon";
import { overlayFrameStyle } from "./obf/surfaces";
import { pickNew } from "./store";

const SIDEBAR_KEY = "sidebar-open";

/** The sidebar of tasks and sessions shows; hidden, the conversation takes the window. Kept across launches. */
export const sidebarOpen = signal(true);

export function loadSidebar() {
  Storage.getItem(SIDEBAR_KEY).then((saved) => {
    if (saved === "false") sidebarOpen.set(false);
  }, () => {});
}

export function toggleSidebar() {
  const open = !sidebarOpen();
  sidebarOpen.set(open);
  Storage.setItem(SIDEBAR_KEY, String(open)).catch(() => {});
}

/** The Settings window shows. */
export const settingsOpen = signal(false);
export const openSettings = () => settingsOpen.set(true);

function MoreItem(props: { label: string; keys: string; testID: string; onSelect: () => void }) {
  const lit = { backgroundColor: token("color.action.quiet.hover") };
  return (
    <MenuItem testID={props.testID} onSelect={props.onSelect} hoverStyle={lit} focusStyle={lit}
      style={{ flexDirection: "row", alignItems: "center", gap: space(6), minHeight: 30, paddingHorizontal: 10, borderRadius: 8 }}>
      <TextLabel size={13.5} lineHeight={20} style={{ flex: 1 }}>{props.label}</TextLabel>
      <TextLabel size={12.5} lineHeight={20} tone="muted">{props.keys}</TextLabel>
    </MenuItem>
  );
}

/** The sidebar's toggle and the ⋯ menu, drawn as OpenBitFun's quiet icon buttons. */
export function WindowControls() {
  const box = () => sizeToken("control.height.sm");
  // The menu opens from a plain button view: its trigger takes the press itself.
  const more = (
    <View role="button" testID="more" accessibilityLabel="More" tooltip="New task and settings"
      style={{ width: box(), height: box(), flexShrink: 0, alignItems: "center", justifyContent: "center",
        borderRadius: sizeToken("radius.md"), borderCurve: "continuous", cursor: "pointer" }}
      hoverStyle={{ backgroundColor: token("color.action.neutral.surfaceHover") }}>
      <Icon name="more" size={14.5} tint={token("color.content.secondary")} />
    </View>
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space(1), flexShrink: 0 }}>
      <IconButton name="sidebar-left" testID="toggle-sidebar" label={sidebarOpen() ? "Hide sidebar" : "Show sidebar"}
        tooltip={sidebarOpen() ? "Hide sidebar  ⌃⌘S" : "Show sidebar  ⌃⌘S"} onPress={toggleSidebar} />
      <Menu placement="bottom" align="start" offset={4} trigger={more}
        popupStyle={[overlayFrameStyle("menu"), { minWidth: 200, padding: 6, gap: 2 }]}>
        <MoreItem label="New task" keys="⌘N" testID="menu-new-task" onSelect={pickNew} />
        <MenuSeparator style={{ height: sizeToken("border.width.default"), marginVertical: 4, marginHorizontal: 4,
          backgroundColor: token("color.border.subtle") }} />
        <MoreItem label="Settings…" keys="⌘," testID="menu-settings" onSelect={openSettings} />
      </Menu>
    </View>
  );
}

/** macOS's menu bar: the app's commands with their shortcuts, and the standard editing and window items. */
export function setUpMenuBar() {
  if (!isAvailable) return;
  effect(() => {
    MenuBar.setApplicationMenu([
      { label: "Deskmate", submenu: [
        { role: "about" },
        { type: "separator" },
        { label: "Settings…", shortcut: "mod+,", onSelect: openSettings },
        { type: "separator" },
        { role: "hide" }, { role: "hideOthers" }, { role: "showAll" },
        { type: "separator" },
        { role: "quit" },
      ] },
      { label: "File", submenu: [{ label: "New Task", shortcut: "mod+n", onSelect: pickNew }] },
      { label: "Edit", submenu: [
        { role: "undo" }, { role: "redo" },
        { type: "separator" },
        { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" },
      ] },
      { label: "View", submenu: [
        { label: sidebarOpen() ? "Hide Sidebar" : "Show Sidebar", shortcut: "ctrl+mod+s", onSelect: toggleSidebar },
        { type: "separator" },
        { role: "toggleFullScreen" },
      ] },
      { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }] },
    ]);
  });
}
