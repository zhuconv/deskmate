// The forms an agent sends the person (ACP elicitation/create): claude-agent-acp sends Claude's AskUserQuestion so,
// a question_<n> field per question and a free-text question_<n>_custom beside each; codex-acp and agy send their
// own question tools' questions so, a field per question with a free-text field beside it too.
import { oneLine } from "../labels";

/** One question of a form, as the approval sheet asks it: its field, its text and its answers with their values. */
export interface FormQuestion {
  key: string;
  text: string;
  choices: { label: string; value: unknown }[];
}

export type FormSchema = { properties?: Record<string, unknown> } | null | undefined;

/** Where a form puts the text of a lone question: in its message, or in its field's title (see QUESTION_IN). */
export type QuestionIn = "message" | "title";

/** The questions of a form (ACP elicitation/create) that buttons can answer: a pick of one (`oneOf` or `enum`), a
 * pick of several (taken as one pick) and yes or no. Fields without choices, such as the free-text "Other" that
 * claude-agent-acp adds to each question, are left empty. */
export function formQuestions(schema: FormSchema, message: string, questionIn: QuestionIn = "message"): FormQuestion[] {
  const asked: { key: string; field: Field; choices: FormQuestion["choices"] }[] = [];
  for (const [key, raw] of Object.entries(schema?.properties ?? {})) {
    const field = (raw ?? {}) as Field;
    const many = field.type === "array";
    const listed = many ? field.items?.anyOf ?? field.items?.enum : field.oneOf ?? field.enum;
    let choices = Array.isArray(listed) ? listed.map(choiceOf) : [];
    if (field.type === "boolean") choices = [{ label: "Yes", value: true }, { label: "No", value: false }];
    choices = choices.filter((c) => c.label);
    if (choices.length) asked.push({ key, field, choices: many ? choices.map((c) => ({ ...c, value: [c.value] })) : choices });
  }
  // One question's text is where its agent puts it; each of several carries its own.
  const lone = asked.length === 1 && questionIn === "message";
  return asked.map(({ key, field, choices }) => ({
    key,
    text: oneLine(field.description || (lone ? message : field.title) || message, 400),
    choices,
  }));
}

type Field = { type?: string; title?: string; description?: string; oneOf?: unknown[]; enum?: unknown[];
  items?: { anyOf?: unknown[]; enum?: unknown[] } };

/** An answer as the form lists it: `{const, title}` (its title shown, its const sent back) or a bare value. */
function choiceOf(option: unknown): { label: string; value: unknown } {
  if (!option || typeof option !== "object") return { label: String(option ?? ""), value: option };
  const { const: value, title } = option as { const?: unknown; title?: unknown };
  return { label: String(title ?? value ?? ""), value };
}
