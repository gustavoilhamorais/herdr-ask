// WhatsApp, through the wacli command line program.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { format as whatsapp } from "./whatsapp.mjs";

const run = promisify(execFile);
const MAX_AUDIO = 25 * 1024 * 1024;

export const label = "WhatsApp";
export const format = whatsapp;
// WhatsApp takes more, but folds long messages.
export const limit = 4000;

export const options = {
  "wacli-to": { type: "string" },
  "wacli-command": { type: "string", default: "wacli" },
};

export function create(values) {
  const to = values["wacli-to"]?.trim();
  if (!to) throw new Error("--notify wacli needs --wacli-to <phone number or JID>");
  // One person only: in a group, anyone could answer the agent. Names could resolve to a group.
  if (values["notify-replies"] && !/^(\+?[\d\s().-]+|\S+@(s\.whatsapp\.net|lid))$/.test(to)) {
    throw new Error("--notify-replies needs --wacli-to to be one person's phone number or JID");
  }
  // Split on spaces and run without a shell, e.g. "docker exec my-container wacli".
  const words = values["wacli-command"].trim().split(/\s+/);
  const [command, ...prefix] = words;
  if (!command) throw new Error("--wacli-command is empty");

  async function wacli(args, signal) {
    const { stdout } = await run(command, [...prefix, "--json", ...args], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, signal });
    // A notice line may come before the JSON.
    const result = JSON.parse(stdout.slice(stdout.indexOf("{")));
    if (result.success !== true) throw new Error(result.error ?? "wacli didn't confirm");
    return result.data;
  }

  // With "docker exec my-container wacli", downloads land in the container, so `cat` and `rm` run there too.
  const wrapper = words.length > 1 && basename(words.at(-1)) === "wacli" ? words.slice(0, -1) : null;
  const inside = (...args) => run(wrapper[0], [...wrapper.slice(1), ...args], { timeout: 60_000, maxBuffer: MAX_AUDIO + 1, encoding: "buffer" });

  return {
    async send(text) {
      const data = await wacli(["send", "text", "--to", to, "--no-preview", `--message=${text}`]);
      return data?.id;
    },
    async replies(since, signal) {
      const chat = to.includes("@") ? to : to.replace(/\D/g, "");
      const after = new Date(since - 1000).toISOString().replace(/\.\d+Z$/, "Z");
      const data = await wacli(["--read-only", "messages", "list", "--chat", chat, "--from-them", "--after", after, "--limit", "50"], signal);
      return (data?.messages ?? [])
        .filter((m) => !m.FromMe && !m.Revoked && (m.ReactionToID ? m.ReactionEmoji : m.MediaType === "audio" || (!m.MediaType && m.Text?.trim())))
        .map((m) => m.ReactionToID ? { id: m.MsgID, reaction: m.ReactionEmoji, quoted: m.ReactionToID, at: Date.parse(m.Timestamp) } : ({
          id: m.MsgID, quoted: m.quoted_msg_id || null, at: Date.parse(m.Timestamp),
          ...(m.MediaType ? { audio: { chat: m.ChatJID, type: m.MimeType || "audio/ogg" } } : { text: m.Text.trim() }),
        }))
        .sort((a, b) => a.at - b.at);
    },
    // Not cancellable: stopping halfway could leave the file behind.
    async audio({ id, audio: { chat, type } }) {
      const dir = wrapper ? "/tmp" : await mkdtemp(join(tmpdir(), "herdr-ask-"));
      const file = join(dir, `herdr-ask-${randomUUID()}`);
      try {
        const data = await wacli(["--read-only", "media", "download", "--chat", chat, "--id", id, "--output", file]);
        if (data?.bytes > MAX_AUDIO) throw new Error("the voice note is too large");
        return { bytes: wrapper ? (await inside("cat", file)).stdout : await readFile(file), type };
      } finally {
        await (wrapper ? inside("rm", "-f", file) : rm(dir, { recursive: true, force: true }));
      }
    },
  };
}
