// Sends sample questions, a permission and a plan through the real server and prints each answer.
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
  { tool_name: "Bash", tool_input: { command: "npm test", description: "Runs the tests (a sample: nothing will run)" },
    permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow", destination: "localSettings" }] },
  // Long enough to need more than one message.
  { tool_name: "ExitPlanMode", tool_input: { plan: ["# A sample plan", "Nothing will run. It checks **bold**, *italics*, `code`, lists and tables.",
    "| Step | What |\n| --- | --- |\n| 1 | Build |\n| 2 | Test |", "```sh\nnpm ci\nnpm test\n```",
    ...Array.from({ length: 12 }, (_, i) => `## Step ${i + 1}\n\n${"This paragraph only makes the plan long. ".repeat(9)}\n\n- [ ] One thing\n- [x] Another`)].join("\n\n") } },
];
// `node try.mjs 2` sends only the second one (4 is the permission, 5 the plan); anything after the number goes to the server.
const only = Number(process.argv[2]);
const samples = only ? [all[only - 1]] : all;
await Promise.all(samples.map(async (q, i) => {
  await new Promise((r) => setTimeout(r, i * 50));
  const r = await client.callTool({ name: q.tool_name ? "answer_permission" : "ask_human", arguments: q }, undefined, { timeout: 86400000 });
  console.log(q.question ?? q.tool_name, "=>", r.content[0].text);
}));
// Leaves time for a confirmation such as "Got it" to be sent.
if (process.argv.length > 3) await new Promise((r) => setTimeout(r, 8000));
await client.close();
