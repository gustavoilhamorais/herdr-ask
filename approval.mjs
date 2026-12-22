// Answers Claude Code's permission prompts and plan approvals through herdr-ask, from a PermissionRequest hook.
import { plain } from "./notify.mjs";

const PLAN = "ExitPlanMode";
// AskUserQuestion has a hook of its own, and asking whether herdr-ask may ask would go in circles.
const SKIP = /^(AskUserQuestion|mcp__(plugin_.+_)?herdr-ask__.+)$/;
const TITLES = { Bash: "Run this command?", Edit: "Make this edit?", Write: "Write this file?", [PLAN]: "Approve this plan?" };
const YES = /^(yes|ok|okay|sim)$/, NO = /^(no|não|nao)$/;
const PLACES = {
  session: "until this chat ends",
  localSettings: "in this project, for you",
  projectSettings: "in this project, for everyone",
  userSettings: "in all your projects",
};

/** Hooks send objects as JSON text, and missing values as "". */
export const read = (value) => typeof value !== "string" ? value : value ? JSON.parse(value) : undefined;

// Control, invisible and text-direction characters could make a command look like another one.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu;
const visible = (text) => String(text).replace(HIDDEN, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

// A fence longer than any run of backticks inside, so that the text can't close it.
const fence = (text, least) => "`".repeat(Math.max(least, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)));
function block(value, language = "") {
  const text = visible(value), mark = fence(text, 3);
  return `${mark}${language}\n${text}\n${mark}`;
}
function code(value) {
  const text = visible(value).replace(/\n/g, "\\n"), mark = fence(text, 1);
  return mark.length > 1 ? `${mark} ${text} ${mark}` : `${mark}${text}${mark}`;
}
const prefixed = (sign, text) => String(text).split("\n").map((line) => `${sign} ${line}`).join("\n");

/** Everything the tool would do, as Markdown. What isn't laid out nicely still shows as JSON. */
function describe(name, input) {
  if (name === PLAN) return visible(input.plan);
  const parts = [], { ...rest } = input;
  const take = (key) => { const value = rest[key]; delete rest[key]; return value; };
  if (name === "Bash" && typeof input.command === "string") {
    const description = take("description");
    if (description) parts.push(visible(description));
    parts.push(block(take("command"), "sh"));
  } else if (name === "Edit" && typeof input.old_string === "string" && typeof input.new_string === "string") {
    parts.push(code(take("file_path")), block([prefixed("-", take("old_string")), prefixed("+", take("new_string"))].join("\n"), "diff"));
  } else if (name === "Write" && typeof input.content === "string") {
    parts.push(code(take("file_path")), block(take("content")));
  }
  if (Object.keys(rest).length) parts.push(block(JSON.stringify(rest, null, 2), "json"));
  return parts.join("\n\n");
}

/** What "don't ask again" would change, in words, or null if any of it shouldn't be offered. */
function lasting(updates) {
  if (!Array.isArray(updates) || !updates.length) return null;
  const words = updates.map((u) => {
    const place = Object.hasOwn(PLACES, u?.destination) && PLACES[u.destination];
    if (!place) return null;
    if (u.type === "addRules" && u.behavior === "allow" && u.rules?.length) {
      return `allows ${u.rules.map((r) => code(r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(", ")} ${place}`;
    }
    if (u.type === "addDirectories" && u.directories?.length) return `gives access to ${u.directories.map(code).join(", ")} ${place}`;
    if (u.type === "setMode" && u.mode === "acceptEdits") return `accepts all file edits ${place}`;
    return null;
  });
  return words.includes(null) ? null : words.join("; ");
}

const decide = (decision) => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });

/** The option an answer picks, by name or with a plain yes (the first) or no (the second). */
export function chosen(options, answer) {
  const text = plain(answer.text ?? "");
  return options.find((o) => o.label === answer.choice) ?? (YES.test(text) ? options[0] : NO.test(text) ? options[1] : undefined);
}

/**
 * `request` is the hook's input; `ask(question)` asks it and returns the answer.
 * Returns the hook's output. An empty one leaves the decision to the terminal.
 */
export async function answerPermission(request, ask) {
  const { tool_name: name } = request;
  if (SKIP.test(name)) return {};
  let input, updates;
  try {
    input = read(request.tool_input) ?? {};
    updates = read(request.permission_suggestions);
  } catch { return {}; }
  const isPlan = name === PLAN;
  if (typeof input !== "object" || (isPlan && !input.plan)) return {};

  // The "no" is always B, so that a letter never denies in one place and allows for good in another.
  const mode = (mode) => ({ behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] });
  const again = isPlan ? null : lasting(updates);
  const choices = isPlan ? [
    { label: "Approve, edits still ask", decision: mode("default") },
    { label: "Keep planning", decision: { behavior: "deny", message: "The person read the plan and wants to keep planning. Ask them what to change." } },
    { label: "Approve, accept edits", description: "File edits won't ask in this chat", decision: mode("acceptEdits") },
  ] : [
    { label: "Allow once", decision: { behavior: "allow" } },
    { label: "Deny", decision: { behavior: "deny", message: "The person denied this. Don't try to get the same result another way." } },
    ...(again ? [{ label: "Allow, and don't ask again", description: again, decision: { behavior: "allow", updatedPermissions: updates } }] : []),
  ];

  const answer = await ask({
    kind: isPlan ? "plan" : "permission",
    question: TITLES[name] ?? `Use ${visible(name)}?`,
    detail: describe(name, input),
    options: choices.map(({ label, description }) => ({ label, description })),
    recommended: [choices[0].label],
  });
  if (answer.status !== "answered") return {};
  const text = answer.text ?? "";
  const choice = chosen(choices, answer);
  if (choice) return decide(choice.decision);
  if (!text) return {};
  return decide({ behavior: "deny", message:
    `The person ${isPlan ? "wants changes to the plan" : "denied this"} and answered, in their own words${answer.voice ? " (spoken and transcribed, so it may contain mistakes)" : ""}: ${text}` });
}

const sorted = (value) => JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v);

/** Whether `event`, a tool that ran or a turn that ended, means that `request` was decided in the terminal. */
export function settled(request, event) {
  if ((request.agent_id || "") !== (event.agent_id || "")) return false;
  if (!event.tool_name) return true;
  if (request.tool_name !== event.tool_name) return false;
  // A plan that was approved comes back without its input.
  try { return event.tool_name === PLAN || sorted(read(request.tool_input)) === sorted(read(event.tool_input)); } catch { return false; }
}
