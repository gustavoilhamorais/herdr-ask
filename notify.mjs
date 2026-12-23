// Notifiers: where a question goes when nobody answers it in Herdr.
// To add one, create notifiers/<name>.mjs (see the README) and list it here.
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { openFence, split } from "./markdown.mjs";
import * as buzz from "./notifiers/buzz.mjs";
import * as wacli from "./notifiers/wacli.mjs";
import * as transcription from "./transcribe.mjs";

const NOTIFIERS = { wacli, buzz };
// Shown on the card as not set up. Move one to NOTIFIERS when it exists.
const PLANNED = ["Telegram", "Slack", "Discord", "Email"];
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
      ...transcription.options,
      ...Object.assign({}, ...Object.values(NOTIFIERS).map((n) => n.options)),
    },
  });
  const notifiers = [...new Set(values.notify)].map((name) => {
    if (!Object.hasOwn(NOTIFIERS, name)) throw new Error(`unknown notifier "${name}" (available: ${Object.keys(NOTIFIERS).join(", ")})`);
    const { send, replies, audio } = NOTIFIERS[name].create(values);
    const { label, limit = Infinity, format = (text) => text, swipe = true } = NOTIFIERS[name];
    return { name, label, limit, swipe, send: (markdown) => send(format(markdown)), audio, replies: values["notify-replies"] ? replies : undefined };
  });
  if (values["notify-replies"] && !notifiers.some((n) => n.replies)) {
    throw new Error("--notify-replies needs a notifier that can read replies, such as --notify wacli");
  }
  return {
    after: parseDelay(values["notify-after"]),
    context: values["notify-context"],
    transcribe: transcription.create(values),
    notifiers,
    // Where the person can choose to answer from. `ready` means it's set up and its replies are read.
    places: [
      ...Object.entries(NOTIFIERS).map(([name, { label }]) => ({ name, label, ready: notifiers.some((n) => n.name === name && Boolean(n.replies)) })),
      ...PLANNED.map((label) => ({ name: label.toLowerCase(), label, ready: false })),
    ],
  };
}

const letter = (index) => String.fromCharCode(65 + index);

/** The question as Markdown messages of up to `limit` characters. The last one has the options and how to answer. */
export function messages(question, { context, replies, moved, limit = Infinity, swipe = true }) {
  const here = moved ? "." : ", or answer in Herdr.";
  const step = question.step ? `, question ${question.step.number} of ${question.step.of}` : "";
  const start = [`**An agent is waiting for you** (\`${basename(question.cwd)}\`${step})`];
  if (question.detail) {
    // A block left open would swallow the options.
    const open = openFence(question.detail);
    start.push(open ? `${question.detail}\n${open.mark}` : question.detail);
  }
  // Bold can't hold markup of its own, or more than one line.
  const end = [/[*`\n]/.test(question.question) ? question.question : `**${question.question}**`];
  if (context && question.context) end.push(question.context);
  if (question.options?.length) {
    end.push(question.options.map((o, i) => `${replies ? `**${letter(i)})**` : "-"} ${o.label}${!question.kind && question.recommended?.includes(o.label) ? " _(recommended)_" : ""}${o.description ? `: ${o.description}` : ""}`).join("\n"));
  }
  if (!replies) end.push("_Answer in Herdr. Replies here aren't read._");
  else if (question.kind) {
    end.push(`_${swipe ? "Swipe this message and reply" : "Reply to this message"} with a letter${here} Any other answer is a no, and tells the agent why. React with 👍 to ${question.kind === "plan" ? "approve, with edits still asking" : "allow it once"}._`);
  } else if (question.options?.length) {
    const letters = question.multiple ? "one or more letters (like A, B)" : "a letter";
    const thumb = question.recommended?.length ? " React with 👍 to pick the recommended." : "";
    end.push(`_Reply to this message with ${letters} or your own answer${here}${thumb}_`);
  }
  else end.push(`_Reply to this message with your answer${here}_`);

  const whole = [...start, ...end].join("\n\n");
  if (whole.length <= limit) return [whole];
  // Leaves space for the numbers.
  const parts = [start, end].flatMap((part) => split(part.join("\n\n"), limit - 20));
  return parts.map((part, i) => `_(${i + 1}/${parts.length})_\n${part}`);
}

/** Milliseconds to wait before check number `attempt` (from 1): 5 s, doubling every 10 checks, up to 5 min. */
export const interval = (attempt) => Math.min(5000 * 2 ** Math.floor((attempt - 1) / 10), 300_000);

// "B", "b)", "letra B", "a opção B", "option B"
const LETTER = /^(?:(?:(?:a|the) )?(?:letra|opção|opcao|letter|option) )?\(?([a-z])\)?$/i;
export const plain = (text) => text.normalize("NFC").trim().replace(/[\s.,;:!?…]+$/, "").toLowerCase();

/** Whether this was the only question waiting when the reply was written. */
export function alone(reply, { since, overlap }) {
  // Message times are in whole seconds.
  const end = reply.at + 999;
  return end >= since && !(overlap && end >= overlap.from && reply.at <= overlap.to);
}

// 👍 in any skin tone
const THUMB = /^👍[\u{1F3FB}-\u{1F3FF}]?\uFE0F?$/u;

// Every option named in "A, C", "a e c" or "Lint, Tests", or null if anything else is in there.
function several(options, text) {
  const byLabel = (part) => options.find((o) => plain(o.label) === plain(part));
  const byLetter = (part) => options[LETTER.exec(plain(part))?.[1].toUpperCase().charCodeAt(0) - 65];
  const read = (parts, find) => {
    const found = parts.filter((p) => plain(p)).map((p) => find(p) ?? (/^(e|and)$/i.test(plain(p)) ? "and" : null));
    const picked = options.filter((o) => found.includes(o));
    return picked.length && !found.includes(null) ? picked : null;
  };
  return read([text], byLabel) ?? read(text.split(/[,;\n]+/), byLabel) ?? read(text.split(/[\s,;+&]+/), byLetter) ?? read([text], byLetter);
}

/**
 * The answer a reply gives to a question, or null if it isn't one.
 * `sent` is the question's messages: their `ids`, when they were sent (`since`), and `overlap`, the time
 * in which other questions were waiting too, when a letter alone could mean any of them.
 */
export function match(question, reply, sent) {
  const text = (reply.reaction ?? reply.text).trim();
  const options = question.options ?? [];
  const pick = (labels) => ({ status: "answered", ...(question.multiple ? { choices: labels } : { choice: labels[0] }) });
  const quotes = Boolean(reply.quoted) && sent.ids.includes(reply.quoted);
  // Only on the last message: the earlier ones are just parts of what's being asked.
  if (THUMB.test(text) && question.recommended?.length) return quotes && reply.quoted === sent.ids.at(-1) ? pick(question.recommended) : null;
  if (reply.reaction) return null;
  // Approvals take a deliberate reply, never a stray letter.
  if (question.kind && !quotes) return null;
  if (question.multiple) {
    const picked = several(options, text)?.map((o) => o.label);
    if (reply.quoted) return quotes ? (picked ? pick(picked) : { status: "answered", text }) : null;
    return picked && alone(reply, sent) ? pick(picked) : null;
  }
  const byLabel = options.find((o) => plain(o.label) === plain(text));
  const byLetter = options[LETTER.exec(plain(text))?.[1].toUpperCase().charCodeAt(0) - 65];
  // An option called "B" that is listed as A: don't guess.
  const option = byLabel && byLetter && byLabel !== byLetter ? undefined : byLabel ?? byLetter;
  const answer = option ? { status: "answered", choice: option.label } : { status: "answered", text };

  if (reply.quoted) return quotes ? answer : null;
  return option && alone(reply, sent) ? answer : null;
}
