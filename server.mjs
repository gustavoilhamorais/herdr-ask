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
import { answerForm } from "./form.mjs";
import { alone, configure, interval, match, message } from "./notify.mjs";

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
async function notify(question, notifier, remote) {
  const { name, label, send, replies } = notifier;
  const since = Date.now();
  const channel = remote.channels[name] = { state: "sending", nudge: new AbortController() };
  let ok = true;
  try {
    const id = await send(message(question, { context: config.context, replies: Boolean(replies), moved: question.moved === name }));
    channel.state = "sent";
    if (replies && mine.has(question.id)) listen(question, notifier, { id, since }, remote);
  } catch (e) {
    ok = false;
    channel.state = "failed";
    // The card comes back, so the question can still be answered.
    if (question.moved === name) question.moved = null;
    console.error(`herdr-ask: ${name} failed: ${e.code ?? e.name}`);
  }
  // Answered meanwhile: publishing again would bring the card back.
  if (!mine.has(question.id)) return;
  question.notices.push({ label, ok, at: Date.now() });
  try { publish(question); } catch (e) { console.error(`herdr-ask: ${e.message}`); }
}

// The person chose to answer from elsewhere: the card hides, and the question goes there now.
function move(question, to, remote) {
  const notifier = config.notifiers.find((n) => n.name === to && n.replies);
  if (!notifier) {
    question.notices.push({ label: String(to), ok: false, at: Date.now() });
    return publish(question);
  }
  question.moved = to;
  question.notified_at ??= Date.now();
  publish(question);
  const channel = remote.channels[to];
  if (!channel || channel.state === "failed") notify(question, notifier, remote);
  // Already there: don't send it twice, but check often again.
  else channel.nudge.abort();
}

// Looks for a reply until the question closes. Finding none and failing to look both slow it down.
async function listen(question, notifier, sent, remote) {
  const { name, replies } = notifier;
  const { signal } = remote.stop;
  const channel = remote.channels[name];
  const voice = { seen: new Set(), hinted: false };
  let reacted = false;
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      await sleep(interval(attempt), undefined, { signal: AbortSignal.any([signal, channel.nudge.signal]) }).catch(() => {});
      if (signal.aborted) return;
      if (channel.nudge.signal.aborted) {
        channel.nudge = new AbortController();
        attempt = 0;
      }
      for (const reply of await replies(sent.since, signal)) {
        if (signal.aborted) return;
        if (reply.reaction) {
          remote.answer ??= match(question, reply, sent);
          // Other reactions could mean anything: ask instead of guessing.
          if (!remote.answer && !reacted && sent.id && reply.quoted === sent.id) {
            reacted = true;
            tell(notifier, question.recommended?.length ? ONLY_THUMB : REACTION);
          }
        } else if (reply.audio) await hear(question, notifier, reply, sent, remote, voice);
        else remote.answer ??= match(question, reply, { ...sent, overlap: remote.overlap });
        if (remote.answer) {
          remote.answer.via = name;
          return;
        }
      }
    } catch (e) {
      if (!signal.aborted) console.error(`herdr-ask: reading ${name} replies failed: ${e.code ?? e.name}`);
    }
  }
}

const unusable = (question) => `I couldn't use your voice note. Reply in text${question.moved ? "" : " or answer in Herdr"}.`;
const REACTION = "A reaction doesn't count as an answer. Reply to the question with text or a letter.";
const ONLY_THUMB = "Only 👍 counts, for the recommended option. For anything else, reply to the question with text or a letter.";
const HINT = "To answer with a voice note, swipe the question and reply to it.";

const tell = ({ name, send }, text) => send(text).catch((e) => console.error(`herdr-ask: ${name} failed: ${e.code ?? e.name}`));

// Only voice notes that reply to the question are downloaded and transcribed. Others may be private.
async function hear(question, notifier, reply, sent, remote, voice) {
  if (voice.seen.has(reply.id)) return;
  voice.seen.add(reply.id);
  if (!reply.quoted || reply.quoted !== sent.id) {
    if (reply.quoted || voice.hinted || !alone(reply, { ...sent, overlap: remote.overlap })) return;
    voice.hinted = true;
    tell(notifier, config.transcribe ? HINT : unusable(question));
    return;
  }
  const { signal } = remote.stop;
  let text = "";
  try {
    if (config.transcribe) text = await config.transcribe(await notifier.audio(reply), signal);
  } catch (e) {
    if (!signal.aborted) console.error(`herdr-ask: transcribing failed: ${e.code ?? e.cause?.code ?? e.name}`);
  }
  // Answered in Herdr meanwhile.
  if (signal.aborted) return;
  if (text) remote.answer ??= { ...match(question, { ...reply, text }, sent), voice: true };
  tell(notifier, text ? `Got it: "${text}"` : unusable(question));
}

// Remembers when other questions, from any chat, were also waiting outside Herdr.
function trackOverlap(question, remote) {
  for (const name of fs.readdirSync(PENDING)) {
    if (!name.endsWith(".json") || name === `${question.id}.json`) continue;
    const other = readJson(join(PENDING, name));
    if (!other?.notified_at || !alive(other.pid)) continue;
    remote.overlap = { from: Math.min(remote.overlap?.from ?? Infinity, other.notified_at), to: Date.now() };
  }
}

// `previous` is the answer to the question before it in the same form: if it came from elsewhere, so should this one.
async function ask(input, signal, previous) {
  const id = randomUUID();
  const question = {
    id, ...input,
    terminal: process.env.HC_TERMINAL_ID ?? null,
    cwd: process.env.CLAUDE_PROJECT_DIR ?? process.cwd(),
    pid: process.pid,
    created_at: Date.now(),
    notices: [],
    places: config.places,
    moved: null,
  };
  mine.add(id);
  publish(question);
  const remote = { stop: new AbortController(), answer: null, overlap: null, channels: {} };
  let ignored = false;
  const after = previous?.via ? 0 : config.after;
  try {
    if (previous?.moved) move(question, previous.moved, remote);
    for (;;) {
      signal?.throwIfAborted();
      const answer = readJson(answerFile(id));
      if (answer?.status === "moved") {
        // The card stays hidden while either file says so, so publish before removing this one.
        move(question, answer.to, remote);
        fs.rmSync(answerFile(id), { force: true });
      } else if (answer) return answer;
      if (config.notifiers.length && !ignored && !question.moved && Date.now() - question.created_at >= after) {
        ignored = true;
        question.notified_at ??= Date.now();
        publish(question);
        for (const notifier of config.notifiers) if (!remote.channels[notifier.name]) notify(question, notifier, remote);
      }
      if (question.notified_at) trackOverlap(question, remote);
      if (remote.answer) return { ...remote.answer, moved: question.moved };
      await sleep(POLL_MS, undefined, { signal });
    }
  } finally {
    remote.stop.abort();
    forget(id);
  }
}

prepare();

const server = new McpServer({ name: "herdr-ask", version: "0.6.0" });
server.registerTool("ask_human", {
  title: "Ask the person",
  description:
    "Ask the person a question through a card in their Herdr sidebar and wait for the answer. " +
    "Use it when a decision is theirs to make. They can pick an option or type their own answer, " +
    "so don't add an \"Other\" option. With options, always say which one you recommend: a thumbs up picks it. The card is small and is read away from this chat: make the " +
    "question stand on its own, and put needed background in context. It may take a long time to be answered. " +
    "voice: true means the answer was spoken and transcribed, so it may contain mistakes: ask again if it's unclear.",
  inputSchema: {
    question: z.string().trim().min(1).max(1000).describe("One clear, self-contained question"),
    context: z.string().trim().max(4000).optional().describe("Short background needed to decide"),
    options: z.array(z.object({
      label: z.string().trim().min(1).max(120),
      description: z.string().trim().max(300).optional().describe("What picking this means"),
    })).max(6).optional().describe("Suggested answers, the recommended one first"),
    recommended: z.string().trim().optional().describe("Required with options: the exact label of the one you recommend"),
  },
}, async ({ recommended, ...input }, { signal }) => {
  if (input.options?.length && !input.options.some((o) => o.label === recommended)) {
    throw new Error("The person wasn't asked yet. Set `recommended` to the exact label of the option you recommend.");
  }
  const { status, choice, text, voice } = await ask({ ...input, recommended: input.options?.length ? [recommended] : undefined }, signal);
  return { content: [{ type: "text", text: JSON.stringify({ status, choice, text, voice }) }] };
});

// For the hook only: without "model" in its visibility, Claude Code doesn't offer it to Claude.
server.registerTool("answer_form", {
  title: "Answer a question form",
  description: "Called by a Claude Code hook, never directly. Asks an AskUserQuestion form's questions through herdr-ask.",
  inputSchema: { tool_input: z.union([z.string(), z.looseObject({})]) },
  _meta: { ui: { visibility: ["app"] } },
}, async ({ tool_input: form }, { signal }) => {
  const output = await answerForm(typeof form === "string" ? JSON.parse(form) : form, (question, previous) => ask(question, signal, previous));
  return { content: [{ type: "text", text: JSON.stringify(output) }] };
});

process.on("exit", () => { for (const id of [...mine]) forget(id); });
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => process.exit(0));
// The SDK doesn't notice when the client closes stdin.
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));

await server.connect(new StdioServerTransport());
