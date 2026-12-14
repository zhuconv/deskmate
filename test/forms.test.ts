// The questions of the forms an agent sends (ACP elicitation/create), without starting an agent.
import { expect, test } from "nsh/test";
import { formQuestions } from "../src/acp/forms";

const other = { type: "string", title: "Other", description: "Type your own answer (optional)." };

test("one AskUserQuestion question: the form's message is its text, its free-text Other is left out", () => {
  const questions = formQuestions({
    properties: {
      question_0: { type: "string", title: "Send message", oneOf: [
        { const: "Send", title: "Send", description: "Alex gets it now" }, { const: "Don't send", title: "Don't send" }] },
      question_0_custom: other,
    },
  }, "Send “Hi” to Alex in Messages?");
  expect(questions).toEqual([{ key: "question_0", text: "Send “Hi” to Alex in Messages?",
    choices: [{ label: "Send", value: "Send" }, { label: "Don't send", value: "Don't send" }] }]);
});

test("several questions each carry their own text; a pick of several is answered with one", () => {
  const questions = formQuestions({
    properties: {
      question_0: { type: "string", title: "Folder", description: "Which folder?", oneOf: [{ const: "Work", title: "Work" }] },
      question_0_custom: other,
      question_1: { type: "array", title: "Tags", description: "Which tags?", items: { anyOf: [{ const: "a", title: "A" }] } },
      question_1_custom: other,
    },
  }, "Please answer the following questions.");
  expect(questions.map((q) => q.text)).toEqual(["Which folder?", "Which tags?"]);
  expect(questions[1].choices).toEqual([{ label: "A", value: ["a"] }]);
});

test("yes or no, bare enums, and forms no button can answer", () => {
  expect(formQuestions({ properties: { ok: { type: "boolean", title: "Go ahead?" } } }, "Continue?")[0].choices.map((c) => c.label))
    .toEqual(["Yes", "No"]);
  expect(formQuestions({ properties: { pick: { type: "string", enum: ["x", "y"] } } }, "Pick one")[0])
    .toEqual({ key: "pick", text: "Pick one", choices: [{ label: "x", value: "x" }, { label: "y", value: "y" }] });
  expect(formQuestions({ properties: { name: { type: "string", title: "Name" } } }, "Your name?")).toEqual([]);
  expect(formQuestions(null, "Nothing")).toEqual([]);
});

test("Codex's and agy's lone question is its field's title: their message is a line of their own", () => {
  // As codex-acp 2.6.0 sends Codex's request_user_input_async (seen 12-13).
  const codex = formQuestions({
    properties: {
      question_0: { type: "string", title: "Red or blue?", _meta: { codex: { isOther: true, isSecret: false } }, oneOf: [
        { const: "Red", title: "Red" }, { const: "Blue", title: "Blue" },
        { const: "None of the above", title: "None of the above", description: "Provide a different answer in the note field." }] },
      question_0_note: { type: "string" },
    },
  }, "Codex keeps working while you answer. An answer sent after it finishes is not delivered.", "title");
  expect(codex.map((q) => q.text)).toEqual(["Red or blue?"]);
  expect(codex[0].choices.map((c) => c.label)).toEqual(["Red", "Blue", "None of the above"]);
  // As agy 1.5.29 sends its ask_question: an answer's value is its number.
  const agy = formQuestions({
    properties: {
      q1: { type: "string", title: "Red or blue?", oneOf: [{ const: "1", title: "Red" }, { const: "2", title: "Blue" }] },
      q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Red or blue?" },
    },
  }, "The agent has a question.", "title");
  expect(agy).toEqual([{ key: "q1", text: "Red or blue?",
    choices: [{ label: "Red", value: "1" }, { label: "Blue", value: "2" }] }]);
});
