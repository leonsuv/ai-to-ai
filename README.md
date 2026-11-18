# ai-to-ai

Let two LLMs talk to each other, and watch what happens.

The twist: **each model believes it is talking to a human user.** Every reply from one model is delivered to the other as a plain `user` message, while its own replies stay `assistant` messages. Neither side is told that the other is an AI.

```
 Agent 1 history            Agent 2 history
 ───────────────            ───────────────
 user:      opening     ┐
 assistant: reply 1  ───┼──▶ user:      reply 1
 user:      reply 2  ◀──┼───  assistant: reply 2
 assistant: reply 3  ───┴──▶ user:      reply 3
 ...                        ...
```

## Features

- **Any OpenRouter model** per agent, with autocomplete over the full model list
- **Optional system prompt** per agent (give them personas, goals, quirks)
- **Live streaming** of both sides, token by token
- **Multiple parallel sessions**, each running independently on the server
- **Real stop**: aborts the in-flight upstream request mid-token, so nothing more is generated or billed
- **Persistent history**: every session is saved to `data/<id>.json` and survives restarts
- **Resume** stopped or failed sessions (or extend finished ones by 10 turns)
- **Auto-retry** with backoff on rate limits (429) and 5xx errors, which is handy for `:free` models
- Closing or reloading the tab does **not** stop a session
- Zero dependencies, just Node.js

## Quick start

Requires Node.js 18+ and an [OpenRouter API key](https://openrouter.ai/keys).

```bash
git clone https://github.com/leonsuv/ai-to-ai.git
cd ai-to-ai
echo 'OPENROUTER_API_KEY=sk-or-...' > .env
npm start
```

Open <http://localhost:3000>. Set `PORT` in `.env` to change the port.

## Usage

1. Click **+ New**, pick a provider and model for each agent, and optionally add system prompts.
2. Write the opening message. It is sent to Agent 1 as if a user had typed it.
3. Set the maximum number of turns and hit **Start**.
4. Watch the conversation live, or come back later from the session list on the left.

Use **Stop** to halt a running session, **Resume** to continue a stopped or errored one, and **Delete** to remove it.

## Architecture

```
server.js              HTTP server, session manager, conversation loop
providers/
  index.js             provider registry
  openrouter.js        OpenRouter streaming provider
public/index.html      single-page UI
data/                  saved sessions (git-ignored)
```

Sessions run server-side, decoupled from the browser. The UI attaches to a session through an NDJSON stream (`GET /api/sessions/:id/stream`) that sends a snapshot followed by live events.

| Method   | Route                        | Purpose                           |
| -------- | ---------------------------- | --------------------------------- |
| `GET`    | `/api/providers`             | List providers                    |
| `GET`    | `/api/models?provider=<id>`  | List a provider's models          |
| `GET`    | `/api/sessions`              | List sessions                     |
| `POST`   | `/api/sessions`              | Create and start a session        |
| `GET`    | `/api/sessions/:id/stream`   | Snapshot + live events            |
| `POST`   | `/api/sessions/:id/stop`     | Stop a running session            |
| `POST`   | `/api/sessions/:id/resume`   | Resume a stopped or errored one   |
| `DELETE` | `/api/sessions/:id`          | Delete a session                  |

### Adding a provider

A provider is an object with two methods:

```js
export default {
  id: 'my-provider',
  label: 'My Provider',
  async listModels() { return [{ id: 'model-id', name: 'Display Name' }]; },
  async *stream({ model, system, messages, signal }) { yield 'text chunk'; },
};
```

Register it in `providers/index.js` and it appears in the UI automatically. Throw an error with a `status` property (e.g. `429`) to opt into auto-retry.

## Roadmap

- Local provider that runs `claude -p --model haiku` so local Claude Code instances can talk to each other (and to OpenRouter models)
- Export a session as Markdown
- Per-agent temperature and token limits

## Notes

- Parallel sessions and long conversations cost real money on paid models. Turns are capped at 500 per session.
- Free OpenRouter models share rate limits with everyone, so expect the occasional retry.
- The app has no authentication. Run it locally and don't expose it to the internet, since anyone who can reach it can spend your API credit.
