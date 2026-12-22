import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(import.meta.dirname, "server.mjs");

async function setup(t, before, args = []) {
  const dir = fs.mkdtempSync(join(tmpdir(), "herdr-ask-"));
  before?.(dir);
  const transport = new StdioClientTransport({
    command: process.execPath, args: [SERVER, ...args],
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

// A stand-in for wacli: records its arguments, then behaves as told.
function fakeWacli(t, behaviour = `console.log('{"success":true}')`) {
  const dir = fs.mkdtempSync(join(tmpdir(), "fake-wacli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "log");
  fs.writeFileSync(log, "");
  fs.writeFileSync(join(dir, "wacli.mjs"),
    `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n"); ${behaviour}`);
  return {
    args: ["--notify", "wacli", "--notify-after", "1s", "--wacli-to", "15550100", "--wacli-command", `${process.execPath} ${join(dir, "wacli.mjs")}`],
    calls: () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
  };
}
const TRICKY = `--help "quotes" 'single' $(id) ; \`x\``;

test("an ignored question is sent once and can still be answered", async (t) => {
  const w = fakeWacli(t);
  const s = await setup(t, undefined, w.args);
  const call = s.ask({ question: TRICKY, context: "secret", options: [{ label: "Yes", description: "do it" }] });
  await until(() => s.questions()[0]?.notices.length === 1);
  assert.equal(s.questions()[0].notices[0].ok, true);
  await sleep(1000);
  assert.equal(w.calls().length, 1);
  const args = w.calls()[0];
  assert.deepEqual(args.slice(0, -1), ["--json", "send", "text", "--to", "15550100", "--no-preview"]);
  assert.ok(args.at(-1).startsWith("--message=") && args.at(-1).includes(TRICKY));
  assert.ok(args.at(-1).includes("- Yes: do it"));
  assert.ok(!args.at(-1).includes("secret"));
  s.answer(s.questions()[0].id, { status: "answered", choice: "Yes" });
  assert.equal(parse(await call).choice, "Yes");
});

test("--notify-context includes the context", async (t) => {
  const w = fakeWacli(t);
  const s = await setup(t, undefined, [...w.args, "--notify-context"]);
  s.ask({ question: "A", context: "background" }).catch(() => {});
  await until(() => w.calls().length === 1);
  assert.ok(w.calls()[0].at(-1).includes("background"));
});

test("answered, dismissed or cancelled in time: nothing is sent", async (t) => {
  const w = fakeWacli(t);
  const s = await setup(t, undefined, w.args);
  const stop = new AbortController();
  const a = s.ask({ question: "A" }), b = s.ask({ question: "B" });
  const c = assert.rejects(s.ask({ question: "C" }, { signal: stop.signal }));
  await until(() => s.list("pending").length === 3);
  for (const q of s.questions()) {
    if (q.question === "A") s.answer(q.id, { status: "answered", text: "x" });
    if (q.question === "B") s.answer(q.id, { status: "dismissed" });
  }
  stop.abort();
  await Promise.all([a, b, c]);
  await sleep(1500);
  assert.deepEqual(w.calls(), []);
});

for (const [name, behaviour] of [["exits with an error", "process.exit(1)"], ["reports failure", `console.log('{"success":false}')`]]) {
  test(`wacli ${name}: the card says so and still works`, async (t) => {
    const w = fakeWacli(t, behaviour);
    const s = await setup(t, undefined, w.args);
    const call = s.ask({ question: "A" });
    await until(() => s.questions()[0]?.notices.length === 1);
    assert.equal(s.questions()[0].notices[0].ok, false);
    s.answer(s.questions()[0].id, { status: "answered", text: "x" });
    assert.equal(parse(await call).text, "x");
  });
}

test("answering during a slow send works and the card doesn't come back", async (t) => {
  const w = fakeWacli(t, `setTimeout(() => console.log('{"success":true}'), 1500)`);
  const s = await setup(t, undefined, w.args);
  const call = s.ask({ question: "A" });
  await until(() => w.calls().length === 1);
  s.answer(s.questions()[0].id, { status: "answered", text: "x" });
  assert.equal(parse(await call).text, "x");
  await sleep(2000);
  assert.deepEqual(s.list("pending"), []);
});

test("a bad config stops the server", () => {
  for (const [args, error] of [
    [["--notify", "pigeon"], /unknown notifier/],
    [["--notify", "wacli"], /--wacli-to/],
    [["--notify-after", "soon"], /--notify-after/],
    [["--notfy", "wacli"], /notfy/],
  ]) {
    const r = spawnSync(process.execPath, [SERVER, ...args], { encoding: "utf8", timeout: 5000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, error);
  }
});
