// Notifiers: where a question goes when nobody answers it in Herdr.
// To add one, create notifiers/<name>.mjs with `label`, `options` and `create`, and list it here.
import { basename } from "node:path";
import { parseArgs } from "node:util";
import * as wacli from "./notifiers/wacli.mjs";

const NOTIFIERS = { wacli };
const UNITS = { s: 1000, m: 60_000, h: 3_600_000 };

function parseDelay(text) {
  const [, amount, unit] = /^(\d+)([smh])$/.exec(text) ?? [];
  if (!Number(amount)) throw new Error(`--notify-after "${text}" should look like 30s, 10m or 1h`);
  return Number(amount) * UNITS[unit];
}

/** Reads the command line. Throws on anything that would leave a notifier silently off. */
export function configure(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      notify: { type: "string", multiple: true, default: [] },
      "notify-after": { type: "string", default: "10m" },
      "notify-context": { type: "boolean", default: false },
      "notify-replies": { type: "boolean", default: false },
      ...Object.assign({}, ...Object.values(NOTIFIERS).map((n) => n.options)),
    },
  });
  const notifiers = [...new Set(values.notify)].map((name) => {
    if (!Object.hasOwn(NOTIFIERS, name)) throw new Error(`unknown notifier "${name}" (available: ${Object.keys(NOTIFIERS).join(", ")})`);
    const { send, replies } = NOTIFIERS[name].create(values);
    return { name, label: NOTIFIERS[name].label, send, replies: values["notify-replies"] ? replies : undefined };
  });
  if (values["notify-replies"] && !notifiers.some((n) => n.replies)) {
    throw new Error("--notify-replies needs a notifier that can read replies, such as --notify wacli");
  }
  return { after: parseDelay(values["notify-after"]), context: values["notify-context"], notifiers };
}

const letter = (index) => String.fromCharCode(65 + index);

export function message(question, { context, replies }) {
  const parts = [`An agent is waiting for you (${basename(question.cwd)})`, question.question];
  if (context && question.context) parts.push(question.context);
  if (question.options?.length) {
    parts.push(question.options.map((o, i) => `${replies ? `${letter(i)})` : "-"} ${o.label}${o.description ? `: ${o.description}` : ""}`).join("\n"));
  }
  if (!replies) parts.push("Answer in Herdr. Replies here aren't read.");
  else if (question.options?.length) parts.push("Reply to this message with a letter or your own answer, or answer in Herdr.");
  else parts.push("Reply to this message with your answer, or answer in Herdr.");
  return parts.join("\n\n");
}

/** Milliseconds to wait before check number `attempt` (from 1): 5 s, doubling every 10 checks, up to 5 min. */
export const interval = (attempt) => Math.min(5000 * 2 ** Math.floor((attempt - 1) / 10), 300_000);

/**
 * The answer a reply gives to a question, or null if it isn't one.
 * `sent` is the question's message: its `id`, when it was sent (`since`), and `overlap`, the time
 * in which other questions were waiting too, when a letter alone could mean any of them.
 */
export function match(question, reply, { id, since, overlap }) {
  const text = reply.text.trim();
  const options = question.options ?? [];
  const byLabel = options.find((o) => o.label.toLowerCase() === text.toLowerCase());
  const byLetter = options[/^\(?([a-z])[).]?$/i.exec(text)?.[1].toUpperCase().charCodeAt(0) - 65];
  // An option called "B" that is listed as A: don't guess.
  const option = byLabel && byLetter && byLabel !== byLetter ? undefined : byLabel ?? byLetter;
  const answer = option ? { status: "answered", choice: option.label } : { status: "answered", text };

  if (reply.quoted) return id && reply.quoted === id ? answer : null;
  // Message times are in whole seconds.
  const end = reply.at + 999;
  if (!option || end < since) return null;
  return overlap && end >= overlap.from && reply.at <= overlap.to ? null : answer;
}
