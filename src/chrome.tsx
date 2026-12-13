// The window's own controls beside macOS's buttons: the sidebar's toggle, and a menu with New task and Settings.
// They sit in the sidebar's top row while it shows and at the start of the canvas's header while it's hidden; the
// menu bar has the same commands, with their shortcuts.
import { effect, signal, Storage, View, type ViewRef } from "nsh";
import { Popover } from "nsh/base";
import { Application, isAvailable, Menu as MenuBar, titleBar } from "nsh/desktop";
import { sizeToken, space, TextLabel, token } from "./obf/appearance";
import { IconButton } from "./obf/controls";
import { overlayFrameStyle } from "./obf/surfaces";
import { pickNew } from "./store";

const SIDEBAR_KEY = "sidebar-open";

/** The height of the window's top row: macOS's unified toolbar, with its window buttons centered in it. */
export const TOOLBAR = 52;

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

/** The main window shows. ⌘W closes it and the app stays in the Dock, its agents at work; the Dock's icon, opening
 * Deskmate again, Window › Deskmate (⌘0) and New Task bring it back. */
export const mainOpen = signal(true);
export const showMain = () => mainOpen.set(true);

/** Where the window's own row starts: after macOS's window buttons when it runs along the window's left edge. */
export const afterWindowButtons = () => titleBar().left + space(1);

/** The ⋯ menu shows: one for the window, whichever row its button is in. */
const moreOpen = signal(false);
let moreClosedAt = 0;

function MoreItem(props: { label: string; keys: string; testID: string; onPress: () => void }) {
  return (
    <View role="menuitem" testID={props.testID} accessibilityLabel={props.label}
      onPress={() => { moreOpen.set(false); props.onPress(); }}
      style={{ flexDirection: "row", alignItems: "center", gap: space(6), minHeight: 30, paddingHorizontal: 10, borderRadius: 8,
        cursor: "pointer" }}
      hoverStyle={{ backgroundColor: token("color.action.quiet.hover") }}>
      <TextLabel size={13.5} lineHeight={20} style={{ flex: 1 }}>{props.label}</TextLabel>
      <TextLabel size={12.5} lineHeight={20} tone="muted">{props.keys}</TextLabel>
    </View>
  );
}

/** The sidebar's toggle and the ⋯ menu, as OpenBitFun's quiet icon buttons. The menu is drawn in the window, as the
 * model picker is, and opens from a real button: the window's top row lets its controls take presses. */
export function WindowControls() {
  const anchor = signal<ViewRef | null>(null);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space(1), flexShrink: 0 }}>
      <IconButton name="sidebar-left" testID="toggle-sidebar" label={sidebarOpen() ? "Hide sidebar" : "Show sidebar"}
        tooltip={sidebarOpen() ? "Hide sidebar  ⌃⌘S" : "Show sidebar  ⌃⌘S"} onPress={toggleSidebar} />
      <IconButton name="more" testID="more" label="More" tooltip="New task and settings" expanded={moreOpen()}
        buttonRef={(node) => anchor.set(node)}
        // A press on the button while the menu shows closes it first (a press outside); don't open it again.
        onPress={() => { if (Date.now() - moreClosedAt > 250) moreOpen.set(!moreOpen()); }} />
      <Popover open={moreOpen()} anchor={anchor()} placement="bottom" align="start" offset={4} margin={8}
        onOpenChange={(event) => { if (!event.open) moreClosedAt = Date.now(); moreOpen.set(event.open); }}
        popupStyle={[overlayFrameStyle("menu"), { minWidth: 210, padding: 6 }]}>
        <View role="menu" accessibilityLabel="More" style={{ gap: 2 }}>
          <MoreItem label="New task" keys="⌘N" testID="menu-new-task" onPress={pickNew} />
          <View accessibilityElementsHidden style={{ height: sizeToken("border.width.default"), marginVertical: 4, marginHorizontal: 4,
            backgroundColor: token("color.border.subtle") }} />
          <MoreItem label="Settings…" keys="⌘," testID="menu-settings" onPress={openSettings} />
        </View>
      </Popover>
    </View>
  );
}

/** macOS's menu bar: the app's commands with their shortcuts, and the standard editing and window items. */
export function setUpMenuBar(): () => void {
  if (!isAvailable) return () => {};
  // macOS keeps the app in the Dock once its last window closes ("platform" quit mode): its icon brings it back.
  const offReopen = Application.on("reopen", showMain);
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
      { label: "File", submenu: [
        { label: "New Task", shortcut: "mod+n", onSelect: () => { showMain(); pickNew(); } },
        { type: "separator" },
        { role: "close" },
      ] },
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
      { label: "Window", submenu: [
        { role: "minimize" }, { role: "zoom" },
        { type: "separator" },
        { label: "Deskmate", shortcut: "mod+0", checked: mainOpen(), onSelect: showMain },
      ] },
    ]);
  });
  return offReopen;
}
