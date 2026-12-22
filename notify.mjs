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
      ...Object.assign({}, ...Object.values(NOTIFIERS).map((n) => n.options)),
    },
  });
  const names = [...new Set(values.notify)];
  return {
    after: parseDelay(values["notify-after"]),
    context: values["notify-context"],
    notifiers: names.map((name) => {
      if (!Object.hasOwn(NOTIFIERS, name)) throw new Error(`unknown notifier "${name}" (available: ${Object.keys(NOTIFIERS).join(", ")})`);
      return { name, label: NOTIFIERS[name].label, send: NOTIFIERS[name].create(values) };
    }),
  };
}

export function message(question, { context }) {
  const parts = [`An agent is waiting for you (${basename(question.cwd)})`, question.question];
  if (context && question.context) parts.push(question.context);
  if (question.options?.length) {
    parts.push(question.options.map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ""}`).join("\n"));
  }
  parts.push("Answer in Herdr. Replies here aren't read.");
  return parts.join("\n\n");
}
