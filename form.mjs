// Answers Claude Code's built-in question form (AskUserQuestion) through herdr-ask, from a PreToolUse hook.
const MARK = /\s*\((?:recommended|recomendad[oa])\)\s*$/i;

const decide = (permissionDecision, more) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, ...more } });

/**
 * `input` is the form as Claude wrote it; `ask(question, previous)` asks one question and returns its answer.
 * Returns the hook's output. An empty one lets the normal form appear.
 */
export async function answerForm(input, ask) {
  const { questions } = input;
  // Previews need the terminal's width.
  if (!Array.isArray(questions) || !questions.length || questions.some((q) => q.options.some((o) => o.preview))) return {};
  const unmarked = questions.filter((q) => !q.options.some((o) => MARK.test(o.label)));
  if (unmarked.length) {
    return decide("deny", { permissionDecisionReason:
      `The person wasn't asked yet. End the label of the option you recommend with "(Recommended)" and ask again. Missing in: ${unmarked.map((q) => JSON.stringify(q.question)).join(", ")}` });
  }

  const answers = {};
  const spoken = [];
  let previous;
  // One at a time, so that a letter alone always means the question that's waiting.
  for (const [i, q] of questions.entries()) {
    const labels = new Map(q.options.map((o) => [o.label.replace(MARK, ""), o.label]));
    const answer = await ask({
      question: q.question,
      options: q.options.map((o) => ({ label: o.label.replace(MARK, ""), description: o.description })),
      recommended: q.options.filter((o) => MARK.test(o.label)).map((o) => o.label.replace(MARK, "")),
      multiple: Boolean(q.multiSelect),
      step: questions.length > 1 ? { number: i + 1, of: questions.length } : undefined,
    }, previous);
    if (answer.status !== "answered") {
      const given = Object.keys(answers).length ? ` Answered before that: ${JSON.stringify(answers)}` : "";
      return decide("deny", { permissionDecisionReason: `The person dismissed ${JSON.stringify(q.question)} without answering. Don't ask it again unless they bring it up.${given}` });
    }
    const chosen = (answer.choices ?? [answer.choice]).filter(Boolean).map((label) => labels.get(label) ?? label);
    answers[q.question] = [...chosen, answer.text].filter(Boolean).join(", ");
    if (answer.voice) spoken.push(q.question);
    previous = answer;
  }
  return decide("allow", {
    updatedInput: { ...input, answers },
    ...(spoken.length && { additionalContext: `These answers were spoken and transcribed, so they may contain mistakes: ${spoken.map((q) => JSON.stringify(q)).join(", ")}` }),
  });
}
