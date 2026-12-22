# herdr-ask

Let coding agents ask you a question through a card in the [Herdr](https://herdr.dev) desktop app's
sidebar. Pick an option or type your own answer, and it goes back to the agent.

It has two parts:

- **An MCP server** (`server.mjs`) with one tool, `ask_human`.
- **A Herdr mod** (`mod/ask`) that draws the card.

They talk through files in `~/.config/herdr-app/data/ask`, on your machine only. If you turn on a
[notifier](#notifiers), questions you don't answer in time are also sent somewhere else, such as WhatsApp.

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

## Notifiers

A notifier tells you elsewhere that a question is waiting. It's off unless you add its arguments after
`server.mjs` in the `args` of your MCP config:

```json
"args": ["/path/to/herdr-ask/server.mjs", "--notify", "wacli", "--wacli-to", "15550100"]
```

| Argument | Meaning |
| --- | --- |
| `--notify <name>` | Turns a notifier on. Repeat it for more than one. |
| `--notify-after <time>` | How long to wait first: `30s`, `10m`, `1h`. Default `10m`. |
| `--notify-context` | Also sends the question's `context`. |

- **The question, its options and the project folder's name leave your machine.** `context` stays out by
  default because it may hold private details.
- Each question is sent once, and not at all if you answer or dismiss it first. The card stays open and
  shows whether the message was sent. Failed sends aren't retried.
- It's one-way: answer in Herdr. Replies to the message aren't read.
- Only your config sets the destination. The agent can't see or change it.
- A mistake in these arguments stops the server at start, with the reason on stderr.

### WhatsApp (`wacli`)

Sends through [wacli](https://github.com/openclaw/wacli), which must already be signed in.

| Argument | Meaning |
| --- | --- |
| `--wacli-to <recipient>` | Phone number with country code, or a JID. Required. |
| `--wacli-command <command>` | How to run wacli. Default `wacli`. Split on spaces and run without a shell, for example `docker exec my-container wacli`. |

WhatsApp may not alert you to messages sent from your own account, so send from a second one.

### Add a notifier

Create `notifiers/<name>.mjs` and list it in `NOTIFIERS` in `notify.mjs`. It exports:

- `label`: the name shown on the card.
- `options`: its arguments, in the format of Node's `util.parseArgs`, prefixed with its name.
- `create(values)`: checks the arguments, throws if one is missing, and returns `async send(text)`,
  which throws if the message wasn't sent.

Read tokens and passwords from environment variables, not arguments: other programs can see arguments.

## Roadmap

- [x] WhatsApp, through wacli
- [ ] Telegram
- [ ] Slack
- [ ] Discord
- [ ] Email (SMTP)
- [ ] Buzz
- [ ] Answering from the notification
- [ ] Richer cards with [json-render](https://github.com/vercel-labs/json-render)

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
node try.mjs 2 --notify wacli --notify-after 5s --wacli-to 15550100   # one question, with a notifier
```

## License

MIT
