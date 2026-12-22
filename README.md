# herdr-ask

Let coding agents ask you a question through a card in the [Herdr](https://herdr.dev) desktop app's
sidebar. Pick an option or type your own answer, and it goes back to the agent.

It has two parts:

- **An MCP server** (`server.mjs`) with one tool, `ask_human`.
- **A Herdr mod** (`mod/ask`) that draws the card.

They talk through files in `~/.config/herdr-app/data/ask`, on your machine only.

Unofficial project. Developed on Linux with herdr-app 0.1.21 and Claude Code.

## Install

Needs Node 20.11 or later and the Herdr desktop app.

```sh
git clone https://github.com/gustavoilhamorais/herdr-ask.git
cd herdr-ask
npm ci
mkdir -p ~/.config/herdr-app/mods/ask
cp mod/ask/* ~/.config/herdr-app/mods/ask/
```

Then show the card. Back up your personal layout in `~/.config/herdr-app/layouts/`, and add this to
the sidebar node the card should sit on (clone a shipped layout first, Herdr replaces edits to those):

```json
"floating": [
  { "id": "ask", "content": { "mod": "ask" }, "edge": "bottom", "align": "center" }
]
```

The mod reads its width from the layout node with the id `sidebar`. The card is hidden while no
question is waiting.

## Enable it in Claude Code

It's enabled per project. From the `herdr-ask` folder, print the command:

```sh
echo "claude mcp add-json --scope local herdr-ask '{\"type\":\"stdio\",\"command\":\"$(command -v node)\",\"args\":[\"$PWD/server.mjs\"],\"timeout\":86400000}'"
```

Run what it prints in your project's folder, then start a new chat there. The 24-hour timeout also
lifts Claude Code's 30-minute idle limit for this server.

To skip the permission prompt, add this to the project's `.claude/settings.local.json`:

```json
{ "permissions": { "allow": ["mcp__herdr-ask__ask_human"] } }
```

## The tool

```js
ask_human({
  question: "Merge the PR?",
  context: "All checks passed.",                       // optional
  options: [{ label: "Merge", description: "Starts the deploy" }, { label: "Wait" }], // optional, up to 6
})
```

It returns one of:

```json
{ "status": "answered", "choice": "Merge" }
{ "status": "answered", "text": "Merge after 6pm" }
{ "status": "dismissed" }
```

## Good to know

- Several questions queue, oldest first.
- Closing the chat or cancelling the call withdraws its question.
- "Go to chat" appears when the agent runs in a Herdr terminal.
- Remote machines aren't supported yet.

## Development

```sh
npm test                                         # the server
herdr-app check ~/.config/herdr-app/mods/ask     # the mod
node try.mjs                                     # sends three sample questions to your sidebar
```

## License

MIT
