import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { interval, match, message } from "./notify.mjs";
import { create as createTranscriber } from "./transcribe.mjs";

const SERVER = join(import.meta.dirname, "server.mjs");

async function setup(t, before, args = [], dir = fs.mkdtempSync(join(tmpdir(), "herdr-ask-")), env = {}) {
  before?.(dir);
  const transport = new StdioClientTransport({
    command: process.execPath, args: [SERVER, ...args],
    env: { ...process.env, HERDR_ASK_DIR: dir, HC_TERMINAL_ID: "t99", ...env },
    stderr: "pipe",
  });
  let errors = "";
  transport.stderr.on("data", (d) => { errors += d; });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  t.after(async () => { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const list = (sub) => fs.readdirSync(join(dir, sub));
  return {
    dir, client, transport, list,
    errors: () => errors,
    ask: (args, opts) => client.callTool({ name: "ask_human", arguments: args.options ? { recommended: args.options[0].label, ...args } : args }, undefined, opts),
    form: (tool_input, opts) => client.callTool({ name: "answer_form", arguments: { tool_input } }, undefined, opts),
    questions: () => list("pending").map((n) => JSON.parse(fs.readFileSync(join(dir, "pending", n), "utf8"))),
    answer: (id, a) => fs.writeFileSync(join(dir, "answers", `${id}.json`), JSON.stringify(a)),
  };
}

async function until(check, ms = 5000) {
  for (let i = 0; i < ms / 50; i++) { if (check()) return; await sleep(50); }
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
    `import fs from "node:fs"; const log = ${JSON.stringify(log)}; fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\\n"); ${behaviour}`);
  return {
    log,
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
  assert.ok(args.at(-1).includes("- Yes (recommended): do it"));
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
    [["--notify-replies"], /--notify-replies/],
    [["--notify", "wacli", "--notify-replies", "--wacli-to", "123@g.us"], /one person/],
    [["--notify", "wacli", "--notify-replies", "--wacli-to", "Family"], /one person/],
    [["--notify", "wacli", "--wacli-to", "1", "--notify-replies", "--transcribe-url", "http://x/v1"], /--transcribe-model/],
    [["--notify", "wacli", "--wacli-to", "1", "--notify-replies", "--transcribe-url", "x", "--transcribe-model", "m"], /should look like/],
    [["--notify", "wacli", "--wacli-to", "1", "--transcribe-url", "http://x/v1", "--transcribe-model", "m"], /--notify-replies/],
    [["--transcribe-model", "m"], /--transcribe-url/],
  ]) {
    const r = spawnSync(process.execPath, [SERVER, ...args], { encoding: "utf8", timeout: 5000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, error);
  }
});

test("checks for replies slow down from 5 s to 5 min", () => {
  assert.deepEqual([1, 10, 11, 20, 21, 31, 41, 51, 60, 61, 5000].map((n) => interval(n) / 1000),
    [5, 5, 10, 10, 20, 40, 80, 160, 160, 300, 300]);
});

test("which replies count as an answer", () => {
  const q = { question: "Merge?", cwd: "/x/app", options: [{ label: "Merge" }, { label: "Wait" }] };
  const sent = { id: "Q", since: 10_500 };
  const reply = (text, quoted = null, at = 20_000) => ({ text, quoted, at });
  const merge = { status: "answered", choice: "Merge" }, wait = { status: "answered", choice: "Wait" };
  for (const [text, expected] of [["a", merge], ["B", wait], ["b)", wait], ["(A)", merge], ["wait", wait],
    ["B.", wait], ["Letra B.", wait], ["a opção b", wait], ["Option A!", merge], ["Wait.", wait], ["be careful", { status: "answered", text: "be careful" }],
    ["C", { status: "answered", text: "C" }], ["after 6pm", { status: "answered", text: "after 6pm" }]]) {
    assert.deepEqual(match(q, reply(text, "Q"), sent), expected, text);
  }
  assert.deepEqual(match(q, reply("b"), sent), wait);
  assert.deepEqual(match(q, reply("Merge"), sent), merge);
  assert.equal(match(q, reply("after 6pm"), sent), null);
  assert.equal(match(q, reply("C"), sent), null);
  assert.equal(match(q, reply("b", "OTHER"), sent), null);
  assert.equal(match(q, reply("b", null, 9_000), sent), null);
  assert.equal(match({ ...q, options: undefined }, reply("a"), sent), null);

  const overlap = { from: 15_200, to: 25_000 };
  assert.equal(match(q, reply("b"), { ...sent, overlap }), null);
  assert.deepEqual(match(q, reply("b", "Q"), { ...sent, overlap }), wait);
  assert.deepEqual(match(q, reply("b", null, 12_000), { ...sent, overlap }), wait);
  assert.deepEqual(match(q, reply("b", null, 26_000), { ...sent, overlap }), wait);

  const swapped = { ...q, options: [{ label: "B" }, { label: "A" }] };
  assert.deepEqual(match(swapped, reply("b", "Q"), sent), { status: "answered", text: "b" });
  assert.equal(match(swapped, reply("b"), sent), null);
  assert.match(message(q, { replies: true }), /A\) Merge\nB\) Wait\n\nReply to this message/);
});

// Sends get the ids M1, M2...; reads return what the test put in `inbox`.
function fakeChat(t) {
  const w = fakeWacli(t, `
    const lines = fs.readFileSync(log, "utf8").split("\\n").filter(Boolean).map((l) => JSON.parse(l));
    if (process.argv.includes("send")) console.log(JSON.stringify({ success: true, data: { sent: true, id: "M" + lines.filter((l) => l.includes("send")).length } }));
    else if (process.argv.includes("download")) {
      const file = process.argv[process.argv.indexOf("--output") + 1];
      fs.appendFileSync(log + ".files", file + "\\n");
      fs.writeFileSync(file, "OggS fake");
      console.log(JSON.stringify({ success: true, data: { bytes: 9 } }));
    } else { const inbox = fs.readFileSync(log + ".inbox", "utf8"); if (inbox === "fail") process.exit(1); console.log("notice\\n" + JSON.stringify({ success: true, data: { messages: JSON.parse(inbox) } })); }`);
  const inbox = (messages) => fs.writeFileSync(`${w.log}.inbox`, typeof messages === "string" ? messages
    : JSON.stringify(messages.map((m) => ({ Timestamp: new Date().toISOString().replace(/\.\d+/, ""), FromMe: false, MediaType: "", ReactionToID: "", ...m }))));
  inbox([]);
  const files = () => fs.existsSync(`${w.log}.files`) ? fs.readFileSync(`${w.log}.files`, "utf8").split("\n").filter(Boolean) : [];
  return { ...w, inbox, files, texts: () => w.calls().filter((c) => c.includes("send")).map((c) => c.at(-1).slice("--message=".length)), reads: () => w.calls().filter((c) => c.includes("list")), sends: () => w.calls().filter((c) => c.includes("send")) };
}
const OPTIONS = [{ label: "Yes" }, { label: "No" }];

describe("replies", { concurrency: true }, () => {
  test("a letter answers, after a failed check and unrelated messages", async (t) => {
    const w = fakeChat(t);
    const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
    w.inbox("fail");
    const call = s.ask({ question: "A", options: OPTIONS });
    await until(() => w.reads().length === 1, 20_000);
    w.inbox([{ Text: "good morning" }, { Text: "a", MediaType: "audio" }, { Text: "a", ReactionToID: "M1" }]);
    await until(() => w.reads().length === 2, 20_000);
    assert.equal(s.questions().length, 1);
    w.inbox([{ Text: "good morning" }, { Text: "b" }]);
    assert.deepEqual(parse(await call), { status: "answered", choice: "No" });
    assert.deepEqual(s.list("pending"), []);
    assert.deepEqual(w.reads()[0].slice(0, 7), ["--json", "--read-only", "messages", "list", "--chat", "15550100", "--from-them"]);
  });

  test("with two questions waiting, only a quoting reply counts", async (t) => {
    const w = fakeChat(t);
    const args = [...w.args, "--notify-replies"];
    // Two chats: two servers sharing one folder.
    const s = await setup(t, undefined, args);
    const other = await setup(t, undefined, args, s.dir);
    const a = s.ask({ question: "A", options: OPTIONS });
    await until(() => s.questions()[0]?.notices.length === 1);
    const b = other.ask({ question: "B", options: OPTIONS });
    await until(() => s.questions().every((q) => q.notices.length === 1) && s.questions().length === 2);
    await sleep(1100);
    w.inbox([{ Text: "a" }]);
    const seen = w.reads().length;
    await until(() => w.reads().length >= seen + 4, 30_000);
    assert.equal(s.questions().length, 2);
    w.inbox([{ Text: "a" }, { Text: "my own answer", quoted_msg_id: "M2" }]);
    assert.deepEqual(parse(await b), { status: "answered", text: "my own answer" });
    // The old letter stays ambiguous once A is alone.
    const before = w.reads().length;
    await until(() => w.reads().length >= before + 1, 30_000);
    await sleep(500);
    assert.equal(s.questions().length, 1);
    s.answer(s.questions()[0].id, { status: "dismissed" });
    assert.equal(parse(await a).status, "dismissed");
  });

  test("answering in Herdr stops the checks", async (t) => {
    const w = fakeChat(t);
    const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
    const call = s.ask({ question: "A", options: OPTIONS });
    await until(() => w.reads().length === 1, 20_000);
    s.answer(s.questions()[0].id, { status: "answered", choice: "Yes" });
    assert.equal(parse(await call).choice, "Yes");
    await sleep(6000);
    assert.equal(w.reads().length, 1);
  });

  test("without --notify-replies nothing is read", async (t) => {
    const w = fakeChat(t);
    const s = await setup(t, undefined, w.args);
    s.ask({ question: "A", options: OPTIONS }).catch(() => {});
    await until(() => w.sends().length === 1);
    await sleep(6000);
    assert.equal(w.reads().length, 0);
    assert.match(w.sends()[0].at(-1), /Replies here aren't read/);
  });
});

// A stand-in for a transcription service.
async function fakeService(t, respond) {
  const requests = [];
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] } }).formData();
    requests.push({ url: req.url, auth: req.headers.authorization, form });
    respond(res);
  });
  await new Promise((done) => http.listen(0, "127.0.0.1", done));
  t.after(() => { http.closeAllConnections(); http.close(); });
  return { requests, url: `http://127.0.0.1:${http.address().port}/v1` };
}
const says = (text) => (res) => res.end(JSON.stringify({ text }));
const NOTE = { MsgID: "V1", MediaType: "audio", MimeType: "audio/ogg; codecs=opus", Text: "[Audio]", ChatJID: "15550100@s.whatsapp.net" };
const UNUSABLE = /couldn't use your voice note/;

test("the transcription request, its time limit and its errors", async (t) => {
  const make = (url, extra) => createTranscriber({ "notify-replies": true, "transcribe-url": url, "transcribe-model": "m1", "transcribe-language": "pt" }, extra);
  const audio = { bytes: Buffer.from("abc"), type: "audio/ogg; codecs=opus" };
  const ok = await fakeService(t, says(" oi "));
  assert.equal(await make(`${ok.url}/`, { key: "k1" })(audio), "oi");
  const [{ url, auth, form }] = ok.requests;
  assert.equal(url, "/v1/audio/transcriptions");
  assert.equal(auth, "Bearer k1");
  assert.deepEqual([form.get("model"), form.get("language"), form.get("file").name], ["m1", "pt", "voice.ogg"]);
  assert.equal(await form.get("file").text(), "abc");
  const slow = await fakeService(t, () => {});
  await assert.rejects(make(slow.url, { timeout: 200 })(audio), { name: "TimeoutError" });
  const bad = await fakeService(t, (res) => { res.statusCode = 401; res.end("bad key k1"); });
  await assert.rejects(make(bad.url, { key: "k1" })(audio), (e) => e.code === "HTTP 401" && !String(e).includes("k1"));
});

describe("voice notes", { concurrency: true }, () => {
  async function start(t, respond, { wrapped, transcribe = true, url } = {}) {
    const w = fakeChat(t);
    const service = await fakeService(t, respond);
    let args = [...w.args, "--notify-replies"];
    if (wrapped) {
      // Like `docker exec name wacli`: cat and rm must go through the same prefix.
      const script = join(w.log, "../wacli");
      fs.writeFileSync(script, `#!/bin/sh\nexec ${args.at(-2)} "$@"\n`, { mode: 0o755 });
      args[args.length - 2] = `env ${script}`;
    }
    if (transcribe) args.push("--transcribe-url", url ?? service.url, "--transcribe-model", "m1");
    const s = await setup(t, undefined, args, undefined, { HERDR_ASK_TRANSCRIBE_KEY: "sekret" });
    const call = s.ask({ question: "A", options: OPTIONS });
    await until(() => s.questions()[0]?.notices.length === 1, 20_000);
    const gone = () => w.files().every((f) => !fs.existsSync(f));
    return { w, s, call, service, gone };
  }

  for (const wrapped of [false, true]) {
    test(`a spoken option is picked${wrapped ? ", with a wrapped wacli" : ""}`, async (t) => {
      const { w, call, service, gone } = await start(t, says("Letra B."), { wrapped });
      w.inbox([{ ...NOTE, quoted_msg_id: "M1" }]);
      assert.deepEqual(parse(await call), { status: "answered", choice: "No", voice: true });
      await until(() => w.texts().length === 2);
      assert.equal(w.texts()[1], 'Got it: "Letra B."');
      assert.equal(await service.requests[0].form.get("file").text(), "OggS fake");
      assert.equal(service.requests[0].auth, "Bearer sekret");
      assert.equal(w.files().length, 1);
      assert.ok(gone());
    });
  }

  test("anything else spoken is the person's own answer", async (t) => {
    const { w, call } = await start(t, says("depois das seis"));
    w.inbox([{ ...NOTE, quoted_msg_id: "M1" }]);
    assert.deepEqual(parse(await call), { status: "answered", text: "depois das seis", voice: true });
  });

  for (const [name, respond, options] of [
    ["an error", (res) => { res.statusCode = 500; res.end("sekret"); }],
    ["an empty transcript", says("  ")],
    ["a service that's down", says(""), { url: "http://127.0.0.1:9/v1" }],
    ["transcription off", says("B"), { transcribe: false }],
  ]) {
    test(`${name}: says so once, and a text reply still works`, async (t) => {
      const { w, s, call, service, gone } = await start(t, respond, options);
      w.inbox([{ ...NOTE, quoted_msg_id: "M1" }]);
      await until(() => w.texts().length === 2, 20_000);
      assert.match(w.texts()[1], UNUSABLE);
      const seen = w.reads().length;
      await until(() => w.reads().length > seen, 20_000);
      await sleep(500);
      assert.equal(w.texts().length, 2);
      assert.ok(gone());
      if (options?.transcribe === false) assert.deepEqual([service.requests.length, w.files().length], [0, 0]);
      w.inbox([{ ...NOTE, quoted_msg_id: "M1" }, { Text: "a" }]);
      assert.deepEqual(parse(await call), { status: "answered", choice: "Yes" });
      assert.ok(!s.errors().includes("sekret"));
    });
  }

  test("without a quote: one hint, and nothing is downloaded", async (t) => {
    const { w, s, call, service } = await start(t, says("B"));
    call.catch(() => {}); // Still open when the test ends.
    w.inbox([{ ...NOTE }, { ...NOTE, MsgID: "V2" }, { ...NOTE, MsgID: "V3", quoted_msg_id: "OTHER" }]);
    await until(() => w.texts().length === 2, 20_000);
    assert.match(w.texts()[1], /swipe the question/);
    await sleep(500);
    assert.equal(w.texts().length, 2);
    assert.deepEqual([service.requests.length, w.files().length, s.questions().length], [0, 0, 1]);
  });

  test("answering in Herdr during a transcription wins", async (t) => {
    const { w, s, call, service, gone } = await start(t, (res) => setTimeout(() => says("B")(res), 1500));
    w.inbox([{ ...NOTE, quoted_msg_id: "M1" }]);
    await until(() => service.requests.length === 1, 20_000);
    s.answer(s.questions()[0].id, { status: "answered", choice: "Yes" });
    assert.deepEqual(parse(await call), { status: "answered", choice: "Yes" });
    await sleep(2500);
    assert.equal(w.texts().length, 1);
    assert.ok(gone());
  });
});

describe("reply from somewhere else", { concurrency: true }, () => {
  const LATE = ["--notify-after", "1h"];
  const ready = (q) => q.places.filter((p) => p.ready).map((p) => p.name);

  test("only places that are set up and read replies can be picked", async (t) => {
    const w = fakeChat(t);
    for (const [args, expected] of [[[], []], [[...w.args, ...LATE], []], [[...w.args, ...LATE, "--notify-replies"], ["wacli"]]]) {
      const s = await setup(t, undefined, args);
      const call = s.ask({ question: "A" });
      call.catch(() => {});
      await until(() => s.questions().length === 1);
      const [q] = s.questions();
      assert.deepEqual(ready(q), expected);
      assert.deepEqual(q.places.map((p) => p.label), ["WhatsApp", "Telegram", "Slack", "Discord", "Email", "Buzz"]);
      if (expected.length) continue;
      // A place that isn't ready leaves the card where it is.
      s.answer(q.id, { status: "moved", to: "wacli" });
      await until(() => s.questions()[0].notices.length === 1 && !s.list("answers").length);
      assert.equal(s.questions()[0].moved, null);
      assert.equal(w.sends().length, 0);
    }
  });

  test("it's sent at once, hidden, and answered from there", async (t) => {
    const w = fakeChat(t);
    const s = await setup(t, undefined, [...w.args, ...LATE, "--notify-replies"]);
    const call = s.ask({ question: "A", options: OPTIONS });
    await until(() => s.questions().length === 1);
    s.answer(s.questions()[0].id, { status: "moved", to: "wacli" });
    await until(() => s.questions()[0].notices.length === 1);
    assert.equal(s.questions()[0].moved, "wacli");
    assert.deepEqual(s.list("answers"), []);
    assert.equal(w.sends().length, 1);
    assert.doesNotMatch(w.texts()[0], /answer in Herdr/);
    w.inbox([{ Text: "b" }]);
    assert.deepEqual(parse(await call), { status: "answered", choice: "No" });
    assert.deepEqual(s.list("pending"), []);
  });

  test("already sent there: it isn't sent twice, and replies are checked right away", async (t) => {
    const w = fakeChat(t);
    const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
    const call = s.ask({ question: "A", options: OPTIONS });
    await until(() => s.questions()[0]?.notices.length === 1);
    w.inbox([{ Text: "a" }]);
    s.answer(s.questions()[0].id, { status: "moved", to: "wacli" });
    const start = Date.now();
    assert.deepEqual(parse(await call), { status: "answered", choice: "Yes" });
    assert.ok(Date.now() - start < 4000);
    assert.equal(w.sends().length, 1);
  });

  test("can't be sent: the card comes back, can be answered, or tried again", async (t) => {
    const w = fakeWacli(t, "process.exit(1)");
    const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
    const call = s.ask({ question: "A" });
    await until(() => s.questions().length === 1);
    const { id } = s.questions()[0];
    for (const n of [1, 2]) {
      s.answer(id, { status: "moved", to: "wacli" });
      await until(() => s.questions()[0].notices.length === n);
      assert.deepEqual([s.questions()[0].moved, s.questions()[0].notices[0].ok, s.list("answers").length], [null, false, 0]);
    }
    await sleep(1500);
    assert.equal(w.calls().length, 2); // The timer doesn't try a third time.
    s.answer(id, { status: "answered", text: "ok" });
    assert.deepEqual(parse(await call), { status: "answered", text: "ok" });
  });
});

const react = (id, to, emoji = "👍") => ({ MsgID: id, Text: "", ReactionToID: to, ReactionEmoji: emoji });

test("a thumbs up picks the recommended option; other reactions get one hint", async (t) => {
  const w = fakeChat(t);
  const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
  const call = s.ask({ question: "A", options: OPTIONS, recommended: "No" });
  await until(() => s.questions()[0]?.notices.length === 1);
  assert.match(w.texts()[0], /B\) No \(recommended\)[^]*React with 👍/);
  w.inbox([react("R0", "OTHER"), react("R1", "M1", ""), react("R2", "M1", "❤️"), react("R3", "M1", "😂")]);
  await until(() => w.reads().length === 2, 20_000);
  await sleep(500);
  assert.equal(w.texts().length, 2);
  assert.match(w.texts()[1], /Only 👍 counts/);
  w.inbox([react("R3", "M1", "👍🏽")]);
  assert.deepEqual(parse(await call), { status: "answered", choice: "No" });
});

test("a recommendation is required with options, and must be one of them", async (t) => {
  const s = await setup(t);
  for (const recommended of [undefined, "Maybe"]) {
    const r = await s.ask({ question: "A", options: OPTIONS, recommended });
    assert.ok(r.isError);
    assert.match(r.content[0].text, /recommend/);
  }
  assert.deepEqual(s.list("pending"), []);
});

test("picking several from a message", () => {
  const q = { cwd: "/x", question: "Q", multiple: true, recommended: ["Lint", "Docs"], options: [{ label: "Lint" }, { label: "Unit tests" }, { label: "Docs" }] };
  const sent = { id: "M1", since: 0 };
  const said = (text, quoted = null) => match(q, { text, quoted, at: 1000 }, sent);
  const choices = (...labels) => ({ status: "answered", choices: labels });
  for (const text of ["a, c", "A C", "a e c", "A and C.", "ac".split("").join("\n"), "Docs, lint"]) assert.deepEqual(said(text), choices("Lint", "Docs"), text);
  assert.deepEqual(said("unit tests"), choices("Unit tests"));
  assert.deepEqual(said("letra b"), choices("Unit tests"));
  assert.equal(said("a, z"), null);
  assert.deepEqual(said("a, but later", "M1"), { status: "answered", text: "a, but later" });
  assert.deepEqual(match(q, { reaction: "👍", quoted: "M1", at: 1000 }, sent), choices("Lint", "Docs"));
  assert.equal(match(q, { reaction: "👍", quoted: "M2", at: 1000 }, sent), null);
  assert.match(message(q, { replies: true }), /one or more letters/);
});

describe("Claude Code's question form", { concurrency: true }, () => {
  const Q = (question, more) => ({ question, header: "H", multiSelect: false, options: [{ label: "Keep (Recommended)", description: "d" }, { label: "Drop", description: "e" }], ...more });
  const out = (r) => parse(r).hookSpecificOutput;

  test("Claude can't see the tool", async (t) => {
    const s = await setup(t);
    const { tools } = await s.client.listTools();
    assert.deepEqual(tools.find((x) => x.name === "answer_form")._meta, { ui: { visibility: ["app"] } });
  });

  test("asks one question at a time and fills in the form", async (t) => {
    const s = await setup(t);
    const input = { questions: [Q("One?"), Q("Many?", { multiSelect: true }), Q("Own?")], metadata: { source: "x" } };
    const call = s.form(JSON.stringify(input));
    for (const [n, answer] of [{ choice: "Keep" }, { choices: ["Keep", "Drop"], text: "and tell me" }, { text: "neither" }].entries()) {
      await until(() => s.questions()[0]?.step.number === n + 1);
      const [q, ...rest] = s.questions();
      assert.equal(rest.length, 0);
      assert.deepEqual([q.options[0].label, q.recommended, q.multiple], ["Keep", ["Keep"], n === 1]);
      s.answer(q.id, { status: "answered", ...answer });
    }
    assert.deepEqual(out(await call), { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...input, answers: {
      "One?": "Keep (Recommended)", "Many?": "Keep (Recommended), Drop, and tell me", "Own?": "neither" } } });
  });

  test("dismissing, a missing recommendation, previews and nonsense", async (t) => {
    const s = await setup(t);
    const call = s.form({ questions: [Q("One?"), Q("Two?")] });
    await until(() => s.questions().length === 1);
    s.answer(s.questions()[0].id, { status: "answered", choice: "Drop" });
    await until(() => s.questions()[0]?.step.number === 2);
    s.answer(s.questions()[0].id, { status: "dismissed" });
    const dismissed = out(await call);
    assert.equal(dismissed.permissionDecision, "deny");
    assert.match(dismissed.permissionDecisionReason, /dismissed "Two\?".*"One\?":"Drop"/);
    const unmarked = out(await s.form({ questions: [Q("One?", { options: OPTIONS })] }));
    assert.equal(unmarked.permissionDecision, "deny");
    assert.match(unmarked.permissionDecisionReason, /\(Recommended\)/);
    assert.deepEqual(parse(await s.form({ questions: [Q("One?", { options: [{ label: "A (Recommended)", preview: "x" }] })] })), {});
    assert.ok((await s.form("not json")).isError);
    assert.deepEqual(s.list("pending"), []);
  });

  test("answered from elsewhere: the next question goes there at once", async (t) => {
    const w = fakeChat(t);
    const s = await setup(t, undefined, [...w.args, "--notify-after", "1h", "--notify-replies"]);
    const call = s.form({ questions: [Q("One?"), Q("Two?")] });
    await until(() => s.questions().length === 1);
    s.answer(s.questions()[0].id, { status: "moved", to: "wacli" });
    await until(() => w.sends().length === 1);
    w.inbox([react("R1", "M1")]);
    await until(() => w.sends().length === 2, 20_000);
    assert.match(w.texts()[1], /question 2 of 2[^]*Two\?/);
    assert.equal(s.questions()[0].moved, "wacli");
    w.inbox([react("R1", "M1"), react("R2", "M2")]);
    assert.deepEqual(out(await call).updatedInput.answers, { "One?": "Keep (Recommended)", "Two?": "Keep (Recommended)" });
  });
});
