import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(import.meta.dirname, "server.mjs");

async function setup(t, before) {
  const dir = fs.mkdtempSync(join(tmpdir(), "herdr-ask-"));
  before?.(dir);
  const transport = new StdioClientTransport({
    command: process.execPath, args: [SERVER],
    env: { ...process.env, HERDR_ASK_DIR: dir, HC_TERMINAL_ID: "t99" },
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  t.after(async () => { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const list = (sub) => fs.readdirSync(join(dir, sub));
  return {
    dir, client, transport, list,
    ask: (args, opts) => client.callTool({ name: "ask_human", arguments: args }, undefined, opts),
    questions: () => list("pending").map((n) => JSON.parse(fs.readFileSync(join(dir, "pending", n), "utf8"))),
    answer: (id, a) => fs.writeFileSync(join(dir, "answers", `${id}.json`), JSON.stringify(a)),
  };
}

async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await sleep(50); }
  assert.fail("timed out");
}
const parse = (r) => JSON.parse(r.content[0].text);

test("returns the picked option and cleans up", async (t) => {
  const s = await setup(t);
  const call = s.ask({ question: "Merge?", options: [{ label: "Yes" }, { label: "No" }] });
  await until(() => s.list("pending").length === 1);
  const [q] = s.questions();
  assert.equal(q.terminal, "t99");
  assert.equal(q.options.length, 2);
  assert.equal(fs.statSync(join(s.dir, "pending", `${q.id}.json`)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(s.dir).mode & 0o777, 0o700);
  s.answer(q.id, { status: "answered", choice: "Yes" });
  assert.deepEqual(parse(await call), { status: "answered", choice: "Yes" });
  assert.deepEqual([s.list("pending"), s.list("answers")], [[], []]);
});

test("returns a dismissal", async (t) => {
  const s = await setup(t);
  const call = s.ask({ question: "Merge?" });
  await until(() => s.list("pending").length === 1);
  s.answer(s.questions()[0].id, { status: "dismissed" });
  assert.deepEqual(parse(await call), { status: "dismissed" });
});

test("two questions at once get their own answers", async (t) => {
  const s = await setup(t);
  const a = s.ask({ question: "A" }), b = s.ask({ question: "B" });
  await until(() => s.list("pending").length === 2);
  for (const q of s.questions()) s.answer(q.id, { status: "answered", text: `re ${q.question}` });
  assert.equal(parse(await a).text, "re A");
  assert.equal(parse(await b).text, "re B");
});

test("cancelling withdraws the question", async (t) => {
  const s = await setup(t);
  const stop = new AbortController();
  const call = s.ask({ question: "A" }, { signal: stop.signal });
  const rejected = assert.rejects(call);
  await until(() => s.list("pending").length === 1);
  stop.abort();
  await rejected;
  await until(() => s.list("pending").length === 0);
});

test("closing the chat withdraws the question", async (t) => {
  const s = await setup(t);
  const rejected = assert.rejects(s.ask({ question: "A" }));
  await until(() => s.list("pending").length === 1);
  await s.client.close();
  await rejected;
  await until(() => s.list("pending").length === 0);
});

test("start removes questions of dead servers only", async (t) => {
  const s = await setup(t, (dir) => {
    fs.mkdirSync(join(dir, "pending"));
    fs.writeFileSync(join(dir, "pending", "dead.json"), JSON.stringify({ id: "dead", pid: 2 ** 30 }));
    fs.writeFileSync(join(dir, "pending", "live.json"), JSON.stringify({ id: "live", pid: process.pid }));
  });
  assert.deepEqual(s.list("pending"), ["live.json"]);
});
