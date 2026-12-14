// A task's own actions, from its context menu (a right click on the toolbar's title or on its row in the sidebar):
// rename it, and copy its title or its agent's session id (`claude --resume <id>` goes on with it in a terminal).
import { Clipboard, signal } from "nsh";
import { isAvailable, Menu } from "nsh/desktop";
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

/** The menu's items; `show` puts the task on show first, where the toolbar renames it. */
export function taskMenu(task: Task, show: () => void) {
  const session = task.agentSession();
  return [
    { label: "Rename…", onSelect: () => { show(); renaming.set(task.id); } },
    { type: "separator" as const },
    { label: "Copy Title", onSelect: () => void copyFor(task, task.title(), "title") },
    { label: "Copy Session ID", disabled: !session, onSelect: () => { if (session) void copyFor(task, session, "session ID"); } },
  ];
}

export function openTaskMenu(task: Task, at: { x: number; y: number } | undefined, show: () => void) {
  if (!isAvailable) return;
  void Menu.popup(taskMenu(task, show), at);
}
