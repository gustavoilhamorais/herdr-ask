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
  // Split on spaces and run without a shell, e.g. "docker exec my-container wacli".
  const [command, ...prefix] = values["wacli-command"].trim().split(/\s+/);
  if (!command) throw new Error("--wacli-command is empty");

  return async function send(text) {
    const args = [...prefix, "--json", "send", "text", "--to", to, "--no-preview", `--message=${text}`];
    const { stdout } = await run(command, args, { timeout: 60_000 });
    // A notice line may come before the JSON.
    const result = JSON.parse(stdout.slice(stdout.indexOf("{")));
    if (result.success !== true) throw new Error(result.error ?? "wacli didn't confirm the message");
  };
}
