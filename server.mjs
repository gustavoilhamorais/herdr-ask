// MCP server: ask_human puts a question in a folder that Herdr's `ask` mod watches,
// and waits for the answer file the mod writes.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { configure, message } from "./notify.mjs";

const ROOT = process.env.HERDR_ASK_DIR ?? join(homedir(), ".config/herdr-app/data/ask");
const PENDING = join(ROOT, "pending");
const ANSWERS = join(ROOT, "answers");
const POLL_MS = 300;
const mine = new Set();

let config;
try {
  config = configure(process.argv.slice(2));
} catch (e) {
  console.error(`herdr-ask: ${e.message}`);
  process.exit(1);
}

const pendingFile = (id) => join(PENDING, `${id}.json`);
const answerFile = (id) => join(ANSWERS, `${id}.json`);

function readJson(path) {
  // Null while absent or half written; the caller tries again.
  try { return JSON.parse(fs.readFileSync(path, "utf8")); } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function forget(id) {
  fs.rmSync(pendingFile(id), { force: true });
  fs.rmSync(answerFile(id), { force: true });
  mine.delete(id);
}

function prepare() {
  for (const dir of [ROOT, PENDING, ANSWERS]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  // Questions whose chat died without cleaning up: nobody is waiting for them.
  for (const name of fs.readdirSync(PENDING)) {
    if (!name.endsWith(".json")) continue;
    const q = readJson(join(PENDING, name));
    if (q && !alive(q.pid)) forget(name.slice(0, -5));
  }
  for (const name of fs.readdirSync(ANSWERS)) {
    if (name.endsWith(".json") && !fs.existsSync(join(PENDING, name))) fs.rmSync(join(ANSWERS, name), { force: true });
  }
}

// Temp file, then rename: the mod never sees half a question.
function publish(question) {
  const temp = join(ROOT, `.${question.id}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(question), { mode: 0o600 });
  fs.renameSync(temp, pendingFile(question.id));
}

// Never throws and never retries: a send that timed out may have been delivered.
async function notify(question, { name, label, send }) {
  let ok = true;
  try {
    await send(message(question, config));
  } catch (e) {
    ok = false;
    console.error(`herdr-ask: ${name} failed: ${e.code ?? e.name}`);
  }
  // Answered meanwhile: publishing again would bring the card back.
  if (!mine.has(question.id)) return;
  question.notices.push({ label, ok, at: Date.now() });
  try { publish(question); } catch (e) { console.error(`herdr-ask: ${e.message}`); }
}

async function ask(input, signal) {
  const id = randomUUID();
  const question = {
    id, ...input,
    terminal: process.env.HC_TERMINAL_ID ?? null,
    cwd: process.env.CLAUDE_PROJECT_DIR ?? process.cwd(),
    pid: process.pid,
    created_at: Date.now(),
    notices: [],
  };
  mine.add(id);
  publish(question);
  let notified = false;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const answer = readJson(answerFile(id));
      if (answer) return answer;
      if (!notified && Date.now() - question.created_at >= config.after) {
        notified = true;
        for (const notifier of config.notifiers) notify(question, notifier);
      }
      await sleep(POLL_MS, undefined, { signal });
    }
  } finally {
    forget(id);
  }
}

prepare();

const server = new McpServer({ name: "herdr-ask", version: "0.2.0" });
server.registerTool("ask_human", {
  title: "Ask the person",
  description:
    "Ask the person a question through a card in their Herdr sidebar and wait for the answer. " +
    "Use it when a decision is theirs to make. They can pick an option or type their own answer, " +
    "so don't add an \"Other\" option. The card is small and is read away from this chat: make the " +
    "question stand on its own, and put needed background in context. It may take a long time to be answered.",
  inputSchema: {
    question: z.string().trim().min(1).max(1000).describe("One clear, self-contained question"),
    context: z.string().trim().max(4000).optional().describe("Short background needed to decide"),
    options: z.array(z.object({
      label: z.string().trim().min(1).max(120),
      description: z.string().trim().max(300).optional().describe("What picking this means"),
    })).max(6).optional().describe("Suggested answers, the recommended one first"),
  },
}, async (input, { signal }) => {
  const { status, choice, text } = await ask(input, signal);
  return { content: [{ type: "text", text: JSON.stringify({ status, choice, text }) }] };
});

process.on("exit", () => { for (const id of [...mine]) forget(id); });
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => process.exit(0));
// The SDK doesn't notice when the client closes stdin.
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));

await server.connect(new StdioServerTransport());
