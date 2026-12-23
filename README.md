# herdr-ask

Let coding agents ask you a question through a card in the [Herdr](https://herdr.dev) desktop app's
sidebar. Pick an option or type your own answer, and it goes back to the agent.

It has two parts:

- **An MCP server** (`server.mjs`) with one tool for agents, `ask_human`. It can also answer
  [Claude Code's own question form](#replace-claude-codes-question-form), and its
  [permission prompts and plans](#approve-permissions-and-plans).
- **A Herdr mod** (`mod/ask`) that draws the card.

They talk through files in `~/.config/herdr-app/data/ask`, on your machine only. If you turn on a
[notifier](#notifiers), questions you don't answer in time are also sent somewhere else, such as WhatsApp or Buzz.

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

### Replace Claude Code's question form

Claude Code has a question form of its own, `AskUserQuestion`. This hook sends those questions to the card
instead, and to your [notifier](#notifiers) if you have one. Add it to the same `settings.local.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "AskUserQuestion",
        "hooks": [
          {
            "type": "mcp_tool",
            "server": "herdr-ask",
            "tool": "answer_form",
            "input": { "tool_input": "${tool_input}" },
            "timeout": 86400,
            "statusMessage": "Waiting for your answer in Herdr"
          }
        ]
      }
    ]
  }
}
```

- A form with several questions shows them one at a time.
- Each question needs an option marked "(Recommended)". If one is missing, Claude is told to add it and ask again.
- Dismissing a question ends the form, and Claude is told not to ask it again.
- The normal form still appears if the server isn't connected, or if the options have previews.

### Approve permissions and plans

These hooks show Claude Code's permission prompts and plan approvals on the card too, and send them to your
[notifier](#notifiers). Add them next to `PreToolUse`, inside `hooks`:

```json
"PermissionRequest": [{ "matcher": "*", "hooks": [{
  "type": "mcp_tool", "server": "herdr-ask", "tool": "answer_permission", "timeout": 86400,
  "input": { "tool_name": "${tool_name}", "tool_input": "${tool_input}", "permission_suggestions": "${permission_suggestions}", "agent_id": "${agent_id}" }
}] }],
"PostToolUse": [{ "matcher": "*", "hooks": [{
  "type": "mcp_tool", "server": "herdr-ask", "tool": "close_permission",
  "input": { "tool_name": "${tool_name}", "tool_input": "${tool_input}", "agent_id": "${agent_id}" }
}] }],
"PostToolUseFailure": [{ "matcher": "*", "hooks": [{
  "type": "mcp_tool", "server": "herdr-ask", "tool": "close_permission",
  "input": { "tool_name": "${tool_name}", "tool_input": "${tool_input}", "agent_id": "${agent_id}" }
}] }],
"Stop": [{ "hooks": [{ "type": "mcp_tool", "server": "herdr-ask", "tool": "close_permission", "input": {} }] }],
"SubagentStop": [{ "hooks": [{ "type": "mcp_tool", "server": "herdr-ask", "tool": "close_permission", "input": { "agent_id": "${agent_id}" } }] }]
```

| | A, or 👍 | B | C |
| --- | --- | --- | --- |
| Permission | Allow once | Deny | Allow, and don't ask again |
| Plan | Approve, edits still ask | Keep planning | Approve, accept edits |

- **Any other answer is a no**, and Claude is told what you said. A plain "yes", "ok" or "sim" counts as A, and "no" or "não" as B.
- "Don't ask again" is Claude Code's own suggestion. The card shows what it allows and where it's saved. It's missing when
  Claude Code suggests nothing, or something herdr-ask doesn't know.
- The terminal shows its prompt too, and the first answer wins. **Decide in terminal** closes the card.
- `PermissionRequest` does the work. The other hooks close the card when you answer in the terminal. If you say yes there, the
  card stays until the tool finishes. If you say no with a comment, it stays until Claude's turn ends.
- Your deny rules still apply, whatever you answer.
- Auto mode isn't offered for plans. Choose it in the terminal.

Tested with Claude Code 2.1.354.

## The tool

```js
ask_human({
  question: "Merge the PR?",
  context: "All checks passed.",                       // optional
  options: [{ label: "Merge", description: "Starts the deploy" }, { label: "Wait" }], // optional, up to 6
  recommended: "Merge",                                // required with options, one of their labels
})
```

It returns one of:

```json
{ "status": "answered", "choice": "Merge" }
{ "status": "answered", "text": "Merge after 6pm" }
{ "status": "answered", "choice": "Merge", "voice": true }
{ "status": "dismissed" }
```

`voice` means the answer was [spoken](#voice-notes), so it may contain transcription mistakes.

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
| `--notify-replies` | Accepts answers from there too. See [Replies](#replies). |

- **The question, its options and the project folder's name leave your machine.** `context` stays out by
  default because it may hold private details.
- **For [permissions and plans](#approve-permissions-and-plans), so do the whole command, file change or plan**, even without
  `--notify-context`, so that you can see what you're approving. Long ones take several messages.
- Each question is sent once, and not at all if you answer or dismiss it first. The card stays open and
  shows whether the message was sent. Failed sends aren't retried.
- It's one-way unless you add `--notify-replies`.
- Only your config sets the destination. The agent can't see or change it.
- A mistake in these arguments stops the server at start, with the reason on stderr.

### Replies

With `--notify-replies`, you can answer from the notification or in Herdr. The first answer wins.

- **Reply to the message itself** (on WhatsApp, swipe it; on Buzz, reply in its thread) with an option's letter or your own answer.
- **React to it with 👍** to pick the recommended option.
- **A letter or option name on its own** also works, as long as no other question was waiting at the time.
- Anything else you write in that chat is ignored. For audio, see [Voice notes](#voice-notes).

[Permissions and plans](#approve-permissions-and-plans) are stricter: only a reply to the message or a 👍 counts, never a
letter on its own. If it took several messages, react to the last one. After you answer one from there, the next is
sent right away instead of after `--notify-after`, until you answer something in Herdr or the terminal.

Each waiting question needs its own answer. After a 👍, or any answer to a permission or plan, you get back what was
understood and how many others are still waiting. In a form, the next question arrives instead.

Some questions from [Claude Code's form](#replace-claude-codes-question-form) accept more than one option.
Reply to those with several letters, like `A, B`.

Other reactions aren't answers, and neither is 👍 when nothing is recommended. You get one message saying so.

It checks for replies every 5 seconds at first. After every 10 checks without an answer the wait
doubles, up to 5 minutes, so a late reply can take that long to arrive.

**Anyone who can write from that account can answer your agent, and approve commands on your machine if you added those
hooks.** Only turn this on for a chat you control.

### Reply from somewhere else

Leaving your desk? Pick a place under **Reply from…** on the card and press **Submit**. The card closes and
the question goes there right away, without waiting for `--notify-after`. If it was already sent there, it
isn't sent again.

- Places that aren't set up are listed but can't be picked. WhatsApp and Buzz need `--notify-replies`.
- After that, you answer from there only. If it can't be sent, the card comes back.

### Voice notes

On WhatsApp, you can also answer by voice, with any service that offers OpenAI's transcription API
(`POST /audio/transcriptions`), on your machine or remote. Add these to `--notify-replies`:

| Argument | Meaning |
| --- | --- |
| `--transcribe-url <url>` | The API's base, such as `http://127.0.0.1:8000/v1` or `https://api.openai.com/v1`. |
| `--transcribe-model <name>` | The model, as that service names it. Required with the URL. |
| `--transcribe-language <code>` | The language you speak, such as `en` or `pt`. Optional, but helps with short answers. |

If the service needs a key, set it as `HERDR_ASK_TRANSCRIBE_KEY` in the `env` of your MCP config.

**Swipe the question and reply to it with a voice note.** Say a letter ("B", "option B", "letra B"), an
option's name, or your own answer. You get back `Got it: "…"` with what was understood.

- If it can't be transcribed, or transcription is off, you get a message saying so and the question stays
  open. Each voice note is tried once, up to 25 MB and 5 minutes of processing.
- A voice note that isn't a reply to the question is never downloaded. If only one question was waiting,
  you get one reminder to swipe.
- **A remote service receives your voice.** With a local one, it stays on your machine.

For a local service, [Speaches](https://github.com/speaches-ai/speaches) runs Whisper models. Start it,
then download a model once:

```sh
curl -X POST http://127.0.0.1:8000/v1/models/deepdml/faster-whisper-large-v3-turbo-ct2
```

It listens on every network interface by default. Set `UVICORN_HOST=127.0.0.1` to keep it to your machine.

### WhatsApp (`wacli`)

Sends through [wacli](https://github.com/openclaw/wacli), which must already be signed in.

| Argument | Meaning |
| --- | --- |
| `--wacli-to <recipient>` | Phone number with country code, or a JID. Required. |
| `--wacli-command <command>` | How to run wacli. Default `wacli`. Split on spaces and run without a shell, for example `docker exec my-container wacli`. |

WhatsApp may not alert you to messages sent from your own account, so send from a second one.

For replies, keep `wacli sync --follow` running on the sending account. `--wacli-to` must then be one
person's number or JID, not a group or a name. Only that chat is read, in wacli's read-only mode.

Voice notes go through a temporary file that is deleted right away. If `--wacli-command` ends in ` wacli`,
as with `docker exec`, that file is inside the container, which then needs `cat` and `rm`.

### Buzz (`buzz`)

Sends a direct message on [Buzz](https://github.com/block/buzz), through its
[`buzz` CLI](https://github.com/block/buzz/tree/main/crates/buzz-cli), which needs its `raw` commands.

| Argument | Meaning |
| --- | --- |
| `--buzz-to <pubkey>` | Your pubkey, as 64 hex characters, not `npub`. `buzz users get --name "Your Name"` shows it. Required. |
| `--buzz-command <command>` | How to run the CLI. Default `buzz`. Split on spaces and run without a shell. |

The CLI sends from a key of its own, which can't be yours: you can't message yourself. Set it and your relay in the
`env` of your MCP config, along with anything else your CLI needs, and keep that file private:

```json
"env": { "BUZZ_PRIVATE_KEY": "nsec1...", "BUZZ_RELAY_URL": "https://relay.example.com" }
```

Without `BUZZ_PRIVATE_KEY`, the CLI may sign as the Buzz desktop app's user, which is usually you.

- Only messages and reactions signed with your key count. herdr-ask checks each signature itself, so the relay can't
  answer for you.
- **Anyone who has your key can answer your agent**, and so can a program on your machine that the Buzz desktop app
  lets sign as you.
- Direct messages aren't end-to-end encrypted: the relay stores what's sent. Agents added to the conversation can read it,
  but not answer.
- Voice notes aren't supported, because Buzz doesn't take audio uploads.

### Add a notifier

Create `notifiers/<name>.mjs` and list it in `NOTIFIERS` in `notify.mjs`, removing it from `PLANNED`. It exports:

- `label`: the name shown on the card.
- `options`: its arguments, in the format of Node's `util.parseArgs`, prefixed with its name.
- `format(markdown)`, optional: turns Markdown into the service's own formatting. Every message goes through it.
- `limit`, optional: the most characters a message should have. Longer ones are split.
- `swipe`, optional: `false` if you don't swipe a message there to reply to it. Changes the instructions sent.
- `create(values)`: checks the arguments, throws if one is missing, and returns:
  - `async send(text)`: returns the message's id, or throws if it wasn't sent.
  - `async replies(since, signal)`, optional: returns the messages received since then, oldest first, as
    `{ id, text, quoted, at }`. `quoted` is the id of the message it replies to, or null, and `at` is in
    milliseconds. A voice note has `audio` (anything truthy) instead of `text`, and a
    reaction has `reaction`, the emoji.
  - `async audio(reply)`, optional: downloads that voice note and returns `{ bytes, type }`, where `type` is
    its MIME type.

Read tokens and passwords from environment variables, not arguments: other programs can see arguments.

## Roadmap

- [x] WhatsApp, through wacli
- [x] Answering from WhatsApp
- [x] Voice notes
- [x] Choosing on the card where to reply from
- [x] Picking the recommended option with 👍
- [x] Replacing Claude Code's question form
- [x] Approving permissions and plans
- [x] Buzz
- [ ] Telegram
- [ ] Slack
- [ ] Discord
- [ ] Email (SMTP)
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
node try.mjs                                     # sends sample questions, a permission and a plan
node try.mjs 2 --notify wacli --notify-after 5s --wacli-to 15550100   # one question, with a notifier
```

## License

MIT
