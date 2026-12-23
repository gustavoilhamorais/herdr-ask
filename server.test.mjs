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

import { answerPermission, settled } from "./approval.mjs";
import { split } from "./markdown.mjs";
import { interval, match, messages } from "./notify.mjs";
import { bytes, challenge, eventId, G, N, number, sha256, signed, times, verify } from "./notifiers/nostr.mjs";
import { format } from "./notifiers/whatsapp.mjs";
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
    permit: (args, opts) => client.callTool({ name: "answer_permission", arguments: args }, undefined, opts),
    close: (args) => client.callTool({ name: "close_permission", arguments: args }),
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
  assert.ok(args.at(-1).includes("- Yes _(recommended)_: do it"));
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
    [["--notify", "buzz"], /--buzz-to/],
    [["--notify", "buzz", "--buzz-to", "npub1abc"], /64 hex/],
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
  const sent = { ids: ["Q"], since: 10_500 };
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
  assert.match(messages(q, { replies: true })[0], /\*\*A\)\*\* Merge\n\*\*B\)\*\* Wait\n\n_Reply to this message/);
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
      assert.deepEqual(q.places.map((p) => p.label), ["WhatsApp", "Buzz", "Telegram", "Slack", "Discord", "Email"]);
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
  assert.match(w.texts()[0], /\*B\)\* No _\(recommended\)_[^]*React with 👍/);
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
  const sent = { ids: ["M1"], since: 0 };
  const said = (text, quoted = null) => match(q, { text, quoted, at: 1000 }, sent);
  const choices = (...labels) => ({ status: "answered", choices: labels });
  for (const text of ["a, c", "A C", "a e c", "A and C.", "ac".split("").join("\n"), "Docs, lint"]) assert.deepEqual(said(text), choices("Lint", "Docs"), text);
  assert.deepEqual(said("unit tests"), choices("Unit tests"));
  assert.deepEqual(said("letra b"), choices("Unit tests"));
  assert.equal(said("a, z"), null);
  assert.deepEqual(said("a, but later", "M1"), { status: "answered", text: "a, but later" });
  assert.deepEqual(match(q, { reaction: "👍", quoted: "M1", at: 1000 }, sent), choices("Lint", "Docs"));
  assert.equal(match(q, { reaction: "👍", quoted: "M2", at: 1000 }, sent), null);
  assert.match(messages(q, { replies: true })[0], /one or more letters/);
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

const RULE = { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm *" }], behavior: "allow", destination: "localSettings" };
const PLAN_INPUT = { plan: "# Plan\n\nDo it.", planFilePath: "/p.md" };

test("what each answer to a permission or plan tells Claude Code", async () => {
  // As the hook sends them: objects as JSON text, missing values as "".
  const run = async (answer, request = {}) => {
    let asked;
    const out = await answerPermission({ tool_name: "Bash", tool_input: JSON.stringify({ command: "npm test" }), permission_suggestions: JSON.stringify([RULE]), agent_id: "", ...request },
      async (q) => { asked = q; return { status: "answered", ...answer }; });
    return { asked, out, decision: out.hookSpecificOutput?.decision };
  };
  const plan = { tool_name: "ExitPlanMode", tool_input: JSON.stringify(PLAN_INPUT), permission_suggestions: "" };
  const once = await run({ choice: "Allow once" });
  assert.deepEqual(once.out, { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  assert.deepEqual(once.asked.options.map((o) => o.label), ["Allow once", "Deny", "Allow, and don't ask again"]);
  assert.equal(once.asked.options[2].description, "allows `Bash(npm *)` in this project, for you");
  assert.deepEqual(once.asked.recommended, ["Allow once"]);
  assert.deepEqual((await run({ choice: "Allow, and don't ask again" })).decision, { behavior: "allow", updatedPermissions: [RULE] });
  assert.equal((await run({ choice: "Deny" })).decision.behavior, "deny");
  for (const text of ["Sim.", "yes", "OK!"]) assert.deepEqual((await run({ text })).decision, { behavior: "allow" }, text);
  assert.match((await run({ text: "não" })).decision.message, /denied/);
  const spoken = (await run({ text: "yes, but use pnpm", voice: true })).decision;
  assert.equal(spoken.behavior, "deny");
  assert.match(spoken.message, /transcribed.*yes, but use pnpm/);

  for (const [choice, mode] of [["Approve, edits still ask", "default"], ["Approve, accept edits", "acceptEdits"]]) {
    assert.deepEqual((await run({ choice }, plan)).decision, { behavior: "allow", updatedInput: PLAN_INPUT, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] });
  }
  assert.equal((await run({ choice: "Keep planning" }, plan)).decision.behavior, "deny");
  assert.match((await run({ text: "add tests" }, plan)).decision.message, /changes to the plan.*add tests/);

  // Left to the terminal.
  assert.deepEqual((await run({ status: "dismissed" })).out, {});
  for (const request of [{ tool_name: "AskUserQuestion" }, { tool_name: "mcp__herdr-ask__ask_human" }, { tool_input: "{nope" }, { ...plan, tool_input: "{}" }]) {
    const { asked, out } = await run({ choice: "Allow once" }, request);
    assert.deepEqual([asked, out], [undefined, {}]);
  }
  // Nothing that lasts is offered unless all of it is understood.
  for (const bad of [{ ...RULE, behavior: "deny" }, { ...RULE, destination: "moon" }, { type: "setMode", mode: "bypassPermissions", destination: "session" }, { type: "new" }]) {
    assert.equal((await run({ choice: "Deny" }, { permission_suggestions: JSON.stringify([RULE, bad]) })).asked.options.length, 2);
  }
});

test("a permission shows all of what would run, and can't disguise it", async () => {
  const detail = async (tool_name, tool_input) => { let d; await answerPermission({ tool_name, tool_input }, async (q) => { d = q.detail; return {}; }); return d; };
  assert.equal(await detail("Bash", { command: "ls", description: "Lists" }), "Lists\n\n```sh\nls\n```");
  assert.match(await detail("Bash", { command: "ls", dangerouslyDisableSandbox: true }), /dangerouslyDisableSandbox/);
  assert.equal(await detail("Bash", { command: "a\n```\nb\u202e\u200b" }), "````sh\na\n```\nb\\u{202e}\\u{200b}\n````");
  assert.equal(await detail("Edit", { file_path: "/a", old_string: "x\ny", new_string: "z" }), "`/a`\n\n```diff\n- x\n- y\n+ z\n```");
  assert.equal(await detail("Write", { file_path: "/a", content: "hi" }), "`/a`\n\n```\nhi\n```");
  assert.match(await detail("mcp__x__y", { n: 1 }), /```json\n\{\n {2}"n": 1/);
});

test("long text is split without losing anything or breaking code blocks", () => {
  const plan = Array.from({ length: 30 }, (_, i) => `## Part ${i}\n\n${"word ".repeat(20)}\n\n\`\`\`sh\n${`run ${i}\n`.repeat(i * 4)}\`\`\``).join("\n\n");
  const parts = split(plan, 500);
  const bare = (text) => text.split("\n").filter((l) => !l.startsWith("```")).join("").replace(/\s/g, "");
  assert.ok(parts.length > 5 && parts.every((p) => p.length <= 500));
  assert.equal(parts.map(bare).join(""), bare(plan));
  for (const p of parts) assert.equal(p.split("\n").filter((l) => l.startsWith("```")).length % 2, 0);
  const wall = "x".repeat(1999) + "😀".repeat(500);
  assert.equal(split(wall, 500).join(""), wall);

  const q = { kind: "plan", cwd: "/x/app", question: "Approve this plan?", detail: plan, options: [{ label: "Approve" }, { label: "Keep planning" }], recommended: ["Approve"] };
  const sent = messages(q, { replies: true, limit: 500 });
  assert.ok(sent.every((p) => p.length <= 500));
  assert.match(sent[0], new RegExp(`^_\\(1/${sent.length}\\)_\n\\*\\*An agent is waiting`));
  assert.match(sent.at(-1), /Approve this plan\?[^]*\*\*A\)\*\* Approve\n\*\*B\)\*\* Keep planning/);
  assert.equal(messages({ ...q, detail: "short" }, { replies: true, limit: 4000 }).length, 1);
  // An unclosed block would swallow the options.
  assert.match(messages({ ...q, detail: "```\nx" }, { replies: true })[0], /```\nx\n```\n\n\*\*Approve/);
});

test("Markdown becomes WhatsApp's formatting", () => {
  for (const [markdown, expected] of [
    ["# Title **x**", "*Title x*"], ["**b** *i* ***bi*** ~~s~~ `c*c*`", "*b* _i_ *_bi_* ~s~ `c*c*`"],
    ["a_b_c 2 * 3 * 4 \\*", "a_b_c 2 * 3 * 4 *"], ["[site](https://a.b) [https://a.b](https://a.b)", "site (https://a.b) https://a.b"],
    ["* a\n  + b\n- [ ] c\n- [x] d\n1. e\n> f", "- a\n  - b\n- ☐ c\n- ☑ d\n1. e\n> f"], ["---", "———"],
    ["```js\n**x**\n```", "```\n**x**\n```"], ["````\n```\n````", "```\n`\u200b`\u200b`\n```"], ["`` a`b ``", "``` a`b ```"],
    ["| a | b |\n| --- | --- |\n| **1** | long |\n\nend", "```\na | b\n1 | long\n```\n\nend"],
  ]) assert.equal(format(markdown), expected);
});

test("which event means a prompt was decided in the terminal", () => {
  const request = { tool_name: "Bash", tool_input: '{"command":"a","description":"b"}', agent_id: "" };
  assert.ok(settled(request, { tool_name: "Bash", tool_input: '{"description":"b","command":"a"}', agent_id: "" }));
  assert.ok(settled(request, {}));
  assert.ok(!settled(request, { tool_name: "Bash", tool_input: '{"command":"c"}' }));
  assert.ok(!settled(request, { agent_id: "sub" }));
  assert.ok(settled({ tool_name: "ExitPlanMode", tool_input: '{"plan":"x"}' }, { tool_name: "ExitPlanMode", tool_input: "{}" }));
});

describe("permissions and plans", { concurrency: true }, () => {
  const LS = { tool_name: "Bash", tool_input: { command: "ls" }, permission_suggestions: [RULE] };
  const decision = (r) => parse(r).hookSpecificOutput.decision;

  test("answered in Herdr, or withdrawn when decided in the terminal", async (t) => {
    const s = await setup(t);
    const { tools } = await s.client.listTools();
    for (const name of ["answer_permission", "close_permission"]) assert.deepEqual(tools.find((x) => x.name === name)._meta, { ui: { visibility: ["app"] } });
    const call = s.permit(LS);
    await until(() => s.questions().length === 1);
    assert.deepEqual([s.questions()[0].kind, s.questions()[0].detail], ["permission", "```sh\nls\n```"]);
    s.answer(s.questions()[0].id, { status: "answered", choice: "Allow once" });
    assert.deepEqual(decision(await call), { behavior: "allow" });

    const a = s.permit(LS), b = s.permit({ ...LS, agent_id: "sub" });
    await until(() => s.questions().length === 2);
    await s.close({ tool_name: "Bash", tool_input: { command: "other" } });
    await s.close({ tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "" });
    assert.deepEqual(parse(await a), {});
    assert.equal(s.questions().length, 1);
    await s.close({ agent_id: "sub" });
    assert.deepEqual(parse(await b), {});
    assert.deepEqual(s.list("pending"), []);
  });

  test("a stray letter doesn't approve; a thumbs up does, and the next one is sent at once", async (t) => {
    const w = fakeChat(t);
    const s = await setup(t, undefined, [...w.args, "--notify-after", "2s", "--notify-replies"]);
    const call = s.permit(LS);
    await until(() => s.questions()[0]?.notices.length === 1);
    assert.match(w.texts()[0], /^\*An agent is waiting for you\*[^]*```\nls\n```[^]*\*C\)\* Allow, and don't ask again: allows `Bash\(npm \*\)`/);
    w.inbox([{ Text: "a" }]);
    await until(() => w.texts().length === 2, 20_000);
    assert.match(w.texts()[1], /swipe the message/);
    assert.equal(s.questions().length, 1);
    w.inbox([{ Text: "a" }, react("R1", "M1")]);
    assert.deepEqual(decision(await call), { behavior: "allow" });
    await until(() => w.texts().length === 3);
    assert.equal(w.texts()[2], "Got it: *Allow once*\nRun this command?");
    const start = Date.now(), next = s.permit(LS);
    await until(() => w.texts().length === 4);
    assert.ok(Date.now() - start < 1500);
    await until(() => s.questions()[0]?.notices.length === 1);
    s.answer(s.questions()[0].id, { status: "answered", choice: "Deny" });
    assert.equal(decision(await next).behavior, "deny");
    s.permit(LS).catch(() => {});
    await sleep(1200);
    assert.equal(w.texts().length, 4); // Back in Herdr, so it waits again.
  });

  test("a long plan: thumbs up counts on the last message only, a reply on any", async (t) => {
    const w = fakeChat(t);
    const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
    const call = s.permit({ tool_name: "ExitPlanMode", tool_input: { plan: "A paragraph.\n\n".repeat(700) } });
    await until(() => s.questions()[0]?.notices.length === 1);
    const n = w.texts().length;
    assert.ok(n >= 3);
    assert.match(w.texts()[n - 1], /\*A\)\* Approve, edits still ask/);
    w.inbox([react("R1", "M1")]);
    await until(() => w.texts().length === n + 1, 20_000);
    assert.match(w.texts()[n], /last message/);
    assert.equal(s.questions().length, 1);
    w.inbox([react("R1", "M1"), { Text: "shorter please", quoted_msg_id: "M1" }]);
    assert.match(decision(await call).message, /shorter please/);
    await until(() => w.texts().length === n + 2);
    assert.equal(w.texts()[n + 1], 'Got it: *No*, and the agent was told "shorter please"\nApprove this plan?');
  });

  test("two waiting: the confirmation says which was answered and that one is left", async (t) => {
    const w = fakeChat(t);
    const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
    const plan = s.permit({ tool_name: "ExitPlanMode", tool_input: { plan: "Short." } });
    await until(() => s.questions()[0]?.notices.length === 1);
    const command = s.permit(LS);
    await until(() => s.questions().length === 2 && s.questions().every((q) => q.notices.length === 1));
    w.inbox([react("R1", "M1")]);
    assert.equal(decision(await plan).behavior, "allow");
    await until(() => w.texts().length === 3);
    assert.equal(w.texts()[2], "Got it: *Approve, edits still ask*\nApprove this plan?\n\n*1 more is still waiting for your answer.*");
    w.inbox([react("R1", "M1"), { Text: "sim", quoted_msg_id: "M2" }]);
    assert.deepEqual(decision(await command), { behavior: "allow" });
    await until(() => w.texts().length === 4);
    assert.equal(w.texts()[3], "Got it: *Allow once*\nRun this command?");
  });

  test("a part that can't be sent: no options are sent, and the card still works", async (t) => {
    const w = fakeWacli(t, `const n = fs.readFileSync(log, "utf8").split("\\n").length - 1; if (n > 1) process.exit(1); console.log('{"success":true,"data":{"id":"M1"}}')`);
    const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
    const call = s.permit({ tool_name: "ExitPlanMode", tool_input: { plan: "A paragraph.\n\n".repeat(700) } });
    await until(() => s.questions()[0]?.notices.length === 1);
    assert.equal(s.questions()[0].notices[0].ok, false);
    assert.equal(w.calls().length, 2);
    s.answer(s.questions()[0].id, { status: "answered", choice: "Keep planning" });
    assert.equal(decision(await call).behavior, "deny");
  });

  test("answered while it's being sent: the rest isn't sent", async (t) => {
    const w = fakeWacli(t, `setTimeout(() => console.log('{"success":true,"data":{"id":"M1"}}'), 1000)`);
    const s = await setup(t, undefined, w.args);
    const call = s.permit({ tool_name: "ExitPlanMode", tool_input: { plan: "A paragraph.\n\n".repeat(700) } });
    await until(() => w.calls().length === 1);
    s.answer(s.questions()[0].id, { status: "answered", choice: "Keep planning" });
    await call;
    await sleep(2000);
    assert.equal(w.calls().length, 1);
  });
});

// A Buzz identity made up for the tests, which signs events as Buzz does.
function person(name) {
  let secret = number(sha256(name));
  const point = times(secret, G);
  if (point[1] & 1n) secret = N - secret;
  const pubkey = bytes(point[0]).toString("hex");
  function sign(fields) {
    const event = { pubkey, created_at: Math.floor(Date.now() / 1000), ...fields };
    const id = eventId(event);
    let nonce = number(sha256(Buffer.concat([bytes(secret), id]))) % N;
    const R = times(nonce, G);
    if (R[1] & 1n) nonce = N - nonce;
    const s = (nonce + challenge(R[0], point[0], id) * secret) % N;
    return { ...event, id: id.toString("hex"), sig: Buffer.concat([bytes(R[0]), bytes(s)]).toString("hex") };
  }
  return { pubkey, sign };
}
const ME = person("me"), STRANGER = person("stranger");
const DM = "0b9c3f0e-0000-4000-8000-000000000001";

// A stand-in for buzz: sends get the ids M1, M2...; reads return what the test put in `inbox`.
function fakeBuzz(t, publish = `console.log(JSON.stringify({ accepted: true, event_id: "M" + lines.filter((l) => l[1] === "publish").length }))`) {
  const w = fakeWacli(t, `
    const lines = fs.readFileSync(log, "utf8").split("\\n").filter(Boolean).map((l) => JSON.parse(l));
    if (process.argv.includes("open")) console.log(JSON.stringify({ accepted: true, dm_id: ${JSON.stringify(DM)} }));
    else if (process.argv.includes("publish")) ${publish};
    else console.log(fs.readFileSync(log + ".inbox", "utf8"));`);
  const inbox = (...events) => fs.writeFileSync(`${w.log}.inbox`, JSON.stringify(events));
  inbox();
  const command = w.args.at(-1);
  const sends = () => w.calls().filter((c) => c[1] === "publish");
  return {
    ...w, inbox, sends,
    args: ["--notify", "buzz", "--notify-after", "1s", "--buzz-to", ME.pubkey, "--buzz-command", command],
    texts: () => sends().map((c) => c.at(-1).slice("--content=".length)),
    reads: () => w.calls().filter((c) => c[1] === "query").map((c) => JSON.parse(c[2])),
  };
}
const said = (who, content, quoted, fields) => who.sign({ kind: 9, content, tags: [["h", DM], ...(quoted ? [["e", quoted, "", "reply"]] : [])], ...fields });
const reacted = (who, emoji, to) => who.sign({ kind: 7, content: emoji, tags: [["e", to]] });

describe("Buzz", { concurrency: true }, () => {
  test("signatures are checked as BIP-340 says", () => {
    // From the BIP's own test vectors: one good, then the same with its message negated.
    const key = Buffer.from("dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659", "hex");
    const message = Buffer.from("243f6a8885a308d313198a2e03707344a4093822299f31d0082efa98ec4e6c89", "hex");
    assert.ok(verify(key, message, Buffer.from("6896bd60eeae296db48a229ff71dfe071bde413e6d43f917dc8dcf8c78de33418906d11ac976abccb20b091292bff4ea897efcb639ea871cfa95f6de339e4b0a", "hex")));
    assert.ok(!verify(key, message, Buffer.from("1fa62e331edbc21c394792d2ab1100a7b432b013df3f6ff4f99fcb33e0e1515f28890b3edb6e7189b630448b515ce4f8622a954cfe545735aaea5134fccdb2bd", "hex")));
    // Signed by the real buzz CLI and returned by a local relay, with a key made for this.
    const real = { kind: 9, created_at: 1797989442, content: "**Merge?** @types/node \"q\" é 👍\n\n```sh\nls\n```",
      pubkey: "65360fe5958adf43870fed672b761912a8628bf45164352a6878191435b212f5",
      id: "477b4edf817eda85954d39e7002ee0447202de3f3166a9d0cbae80ee1246daff",
      sig: "5e10d25fe73775f171c778c48adc9cd886e234aea49c722076d4b93cffbf3341e099a8d84c0fe921a0615831a17bc0dc43e9fbfe0f0af8129d634347e25a6b4c",
      tags: [["h", "67cf27fd-2bf9-4054-9d47-62e78a11b941"], ["p", "5c55979101f35fc398bd58555979dfe58efc396e4edd3b88ce6ddac6e58c50d2"]] };
    assert.ok(signed(real));
    for (const change of [{ content: "yes" }, { kind: 7 }, { created_at: 1 }, { tags: [] }, { pubkey: ME.pubkey }, { sig: "0".repeat(128) }, { sig: undefined }]) {
      assert.ok(!signed({ ...real, ...change }), JSON.stringify(change));
    }
  });

  test("an ignored question goes to the person's DM, as written", async (t) => {
    const w = fakeBuzz(t);
    const s = await setup(t, undefined, w.args);
    const call = s.ask({ question: `Install @types/node? ${TRICKY}`, options: [{ label: "Yes" }] });
    await until(() => s.questions()[0]?.notices.length === 1);
    assert.deepEqual(w.calls()[0], ["dms", "open", "--pubkey", ME.pubkey]);
    assert.deepEqual(w.sends()[0].slice(0, -1), ["raw", "publish", "--kind", "9", "--tag", `["h","${DM}"]`, "--tag", `["p","${ME.pubkey}"]`]);
    assert.match(w.texts()[0], /Install @types\/node\? --help "quotes"[^]*Replies here aren't read/);
    s.answer(s.questions()[0].id, { status: "dismissed" });
    await call;
    assert.equal(w.reads().length, 0);
  });

  test("only a reply the person signed answers", async (t) => {
    const w = fakeBuzz(t);
    const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
    const call = s.ask({ question: "A", options: OPTIONS });
    await until(() => w.reads().length === 1, 20_000);
    const [messageFilter, reactionFilter] = w.reads()[0];
    assert.deepEqual([messageFilter.kinds, messageFilter["#h"], messageFilter.authors], [[9], [DM], [ME.pubkey]]);
    assert.deepEqual([reactionFilter.kinds, reactionFilter["#e"], reactionFilter.authors], [[7], ["M1"], [ME.pubkey]]);
    const forged = [
      said(STRANGER, "a", "M1"),
      { ...said(STRANGER, "a", "M1"), pubkey: ME.pubkey },
      { ...said(ME, "b", "M1"), content: "a" },
      { ...reacted(STRANGER, "👍", "M1"), pubkey: ME.pubkey },
      said(ME, "a", "M1", { tags: [["h", "another-channel"], ["e", "M1", "", "reply"]] }),
      said(ME, "![image](x)", "M1", { tags: [["h", DM], ["e", "M1", "", "reply"], ["imeta", "url x"]] }),
    ];
    w.inbox(...forged);
    const seen = w.reads().length;
    await until(() => w.reads().length >= seen + 2, 30_000);
    assert.equal(s.questions().length, 1);
    w.inbox(...forged, said(ME, "b", "M1"));
    assert.deepEqual(parse(await call), { status: "answered", choice: "No" });
  });

  test("a permission: a stray letter doesn't approve; a thumbs up does", async (t) => {
    const w = fakeBuzz(t);
    const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
    const call = s.permit({ tool_name: "Bash", tool_input: { command: "ls" } });
    await until(() => s.questions()[0]?.notices.length === 1);
    assert.match(w.texts()[0], /```sh\nls\n```[^]*_Reply to this message with a letter/);
    w.inbox(said(ME, "a"));
    await until(() => w.texts().length === 2, 20_000);
    assert.equal(w.texts()[1], "To approve or deny, reply to the message itself.");
    assert.equal(s.questions().length, 1);
    w.inbox(said(ME, "a"), reacted(ME, "👍", "M1"));
    assert.equal(parse(await call).hookSpecificOutput.decision.behavior, "allow");
    await until(() => w.texts().length === 3);
    assert.equal(w.texts()[2], "Got it: **Allow once**\nRun this command?");
  });

  test("a message Buzz doesn't accept: the card says so and still works", async (t) => {
    const w = fakeBuzz(t, `console.log(JSON.stringify({ accepted: false, message: "no" }))`);
    const s = await setup(t, undefined, [...w.args, "--notify-replies"]);
    const call = s.ask({ question: "A" });
    await until(() => s.questions()[0]?.notices.length === 1);
    assert.equal(s.questions()[0].notices[0].ok, false);
    assert.match(s.errors(), /buzz failed/);
    s.answer(s.questions()[0].id, { status: "answered", text: "ok" });
    assert.equal(parse(await call).text, "ok");
  });
});
