// Sends three sample questions through the real server and prints each answer.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const client = new Client({ name: "try", version: "1" });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: [new URL("server.mjs", import.meta.url).pathname, ...process.argv.slice(3)], env: process.env,
}));
const all = [
  { question: "Test 1 of 3: pick any option", context: "Checks that a click comes back to the agent.",
    options: [{ label: "Merge now", description: "Would start the deploy" }, { label: "Wait until tomorrow" }], recommended: "Merge now" },
  { question: "Test 2 of 3: type your own answer", context: "Ignore the options, type something and press Enter.",
    options: [{ label: "Option A" }, { label: "Option B" }], recommended: "Option A" },
  { question: "Test 3 of 3: press Dismiss" },
];
// `node try.mjs 2` sends only the second one; anything after the number goes to the server.
const only = Number(process.argv[2]);
const samples = only ? [all[only - 1]] : all;
await Promise.all(samples.map(async (q, i) => {
  await new Promise((r) => setTimeout(r, i * 50));
  const r = await client.callTool({ name: "ask_human", arguments: q }, undefined, { timeout: 86400000 });
  console.log(q.question, "=>", r.content[0].text);
}));
// Leaves time for a confirmation such as "Got it" to be sent.
if (process.argv.length > 3) await new Promise((r) => setTimeout(r, 8000));
await client.close();
