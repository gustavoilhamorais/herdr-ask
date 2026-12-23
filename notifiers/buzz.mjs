// Buzz, through the buzz command line program (crates/buzz-cli in https://github.com/block/buzz).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { signed } from "./nostr.mjs";

const run = promisify(execFile);
const MESSAGE = 9, REACTION = 7;

export const label = "Buzz";
// Buzz takes up to 64 KiB, and a character can take 4 bytes.
export const limit = 16_000;
// Replies are made in the message's thread, not by swiping.
export const swipe = false;

export const options = {
  "buzz-to": { type: "string" },
  "buzz-command": { type: "string", default: "buzz" },
};

// An event as the server wants a reply, or null if it can't be an answer.
function reply(dm, { id, kind, tags, content, created_at }) {
  const at = created_at * 1000;
  const refs = tags.filter(([name]) => name === "e");
  if (kind === REACTION) return refs.length && content ? { id, at, reaction: content, quoted: refs.at(-1)[1] } : null;
  // Attachments aren't answers.
  if (kind !== MESSAGE || !tags.some(([name, value]) => name === "h" && value === dm) || tags.some(([name]) => name === "imeta") || !content.trim()) return null;
  // The message replied to. Deeper in a thread, the first one is named too, marked "root".
  const parent = refs.find((ref) => ref[3] === "reply") ?? refs.at(-1);
  return { id, at, text: content.trim(), quoted: parent?.[1] ?? null };
}

export function create(values) {
  // A pubkey and not a channel: in a channel, everyone would read the commands being approved.
  const to = values["buzz-to"]?.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(to ?? "")) throw new Error("--notify buzz needs --buzz-to <your pubkey, 64 hex characters>");
  // Split on spaces and run without a shell, like --wacli-command.
  const [command, ...prefix] = values["buzz-command"].trim().split(/\s+/);
  if (!command) throw new Error("--buzz-command is empty");

  async function buzz(args, signal) {
    const { stdout } = await run(command, [...prefix, ...args], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, signal });
    return JSON.parse(stdout);
  }

  let opened;
  // The DM with that person. Opening it again returns the same one.
  function channel() {
    opened ??= buzz(["dms", "open", "--pubkey", to]).then((result) => {
      if (result.accepted !== true || !result.dm_id) throw new Error("buzz didn't open the DM");
      return result.dm_id;
    }).catch((e) => {
      opened = undefined;
      throw e;
    });
    return opened;
  }

  // Reactions are looked up by the message they're on.
  const sent = new Set();

  return {
    async send(text) {
      const tags = [["h", await channel()], ["p", to]].flatMap((tag) => ["--tag", JSON.stringify(tag)]);
      // Not `messages send`, which refuses text with an @word that isn't a member's name.
      const result = await buzz(["raw", "publish", "--kind", String(MESSAGE), ...tags, `--content=${text}`]);
      if (result.accepted !== true) throw new Error("buzz didn't confirm");
      sent.add(result.event_id);
      return result.event_id;
    },
    async replies(since, signal) {
      const dm = await channel();
      const from = { authors: [to], since: Math.floor(since / 1000) - 1, limit: 50 };
      const filters = [{ kinds: [MESSAGE], "#h": [dm], ...from }];
      if (sent.size) filters.push({ kinds: [REACTION], "#e": [...sent].slice(-200), ...from });
      // `raw query` because it returns signatures, for reactions too.
      const events = await buzz(["raw", "query", JSON.stringify(filters)], signal);
      // The relay only carries answers: each one must have the person's own signature.
      return events
        .filter((event) => event.pubkey === to && signed(event))
        .map((event) => reply(dm, event))
        .filter(Boolean)
        .sort((a, b) => a.at - b.at);
    },
  };
}
