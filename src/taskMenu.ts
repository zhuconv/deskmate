// A right click on a task's row lets the person rename or archive it, or copy its title or its agent's session id
// (`claude --resume <id>` goes on with it in a terminal). A double click on the toolbar's title renames it too.
import { Clipboard, signal } from "nsh";
import { isAvailable, Menu } from "nsh/desktop";
import { canArchive, isArchived, setArchived } from "./store";
import type { Task } from "./tasks";

/** The task whose title the toolbar is editing now. */
export const renaming = signal<string | null>(null);
/** What a copy just did: it shows under the task's title for a moment. */
export const notice = signal<{ id: string; text: string } | null>(null);

/** Puts `text` on the clipboard and says so under the task's title. */
export async function copyFor(task: Task, text: string, what: string) {
  const result = await Clipboard.writeText(text).catch(() => "failed" as const);
  const shown = { id: task.id, text: result === "failed" ? `Couldn't copy the ${what}` : `Copied the ${what}` };
  notice.set(shown);
  setTimeout(() => {
    if (notice() === shown) notice.set(null);
  }, 2500);
}

/** The menu's items; `rename` starts renaming the task (once the menu has closed). */
export function taskMenu(task: Task, rename: () => void) {
  const session = task.agentSession();
  const archived = isArchived(task);
  return [
    { label: "Rename…", onSelect: rename },
    { type: "separator" as const },
    { label: "Copy Title", onSelect: () => void copyFor(task, task.title(), "title") },
    { label: "Copy Session ID", disabled: !session, onSelect: () => { if (session) void copyFor(task, session, "session ID"); } },
    { type: "separator" as const },
    { label: archived ? "Unarchive" : "Archive", disabled: !archived && !canArchive(task),
      onSelect: () => setArchived(task, !archived) },
  ];
}

/** Opens the menu at `at`; `show` puts the task on show, where the toolbar renames it. The name field comes a moment
 * after Rename is chosen: while macOS still closes the menu, the window can't give the field the keyboard. */
export function openTaskMenu(task: Task, at: { x: number; y: number } | undefined, show: () => void) {
  if (!isAvailable) return;
  const rename = () => setTimeout(() => {
    show();
    renaming.set(task.id);
  }, 100);
  void Menu.popup(taskMenu(task, rename), at);
}
