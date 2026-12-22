// WhatsApp, through the wacli command line program.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export const label = "WhatsApp";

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
  const [command, ...prefix] = values["wacli-command"].trim().split(/\s+/);
  if (!command) throw new Error("--wacli-command is empty");

  async function wacli(args, signal) {
    const { stdout } = await run(command, [...prefix, "--json", ...args], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, signal });
    // A notice line may come before the JSON.
    const result = JSON.parse(stdout.slice(stdout.indexOf("{")));
    if (result.success !== true) throw new Error(result.error ?? "wacli didn't confirm");
    return result.data;
  }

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
        .filter((m) => m.Text?.trim() && !m.FromMe && !m.MediaType && !m.ReactionToID && !m.Revoked)
        .map((m) => ({ id: m.MsgID, text: m.Text.trim(), quoted: m.quoted_msg_id || null, at: Date.parse(m.Timestamp) }))
        .sort((a, b) => a.at - b.at);
    },
  };
}
