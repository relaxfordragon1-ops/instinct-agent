# Instinct

A text-first personal AI agent. You message it the way you'd text a friend — no menus, no forms — and it remembers you, tracks what you owe yourself, and nudges you when something is due.

Built on Groq (OpenAI-compatible tool calling) with zero npm dependencies: the whole thing is Node's built-in HTTP server plus `fetch`.

## What it does

- **Remembers** — facts, preferences, dates, names. Stored server-side, so they survive restarts.
- **Recalls** — the agent looks up what it knows before answering anything personal, instead of guessing.
- **Tracks errands** — commitments become tasks with due dates; overdue ones surface on the next conversation.
- **Checks in** — the assistant opens with what's due today, the way a real assistant would nudge you.

The agent picks these tools itself. The server exposes six functions (`remember`, `recall`, `forget`, `create_task`, `list_tasks`, `complete_task`) and runs a tool-calling loop until the model produces a reply.

## Run it

```bash
export GROQ_API_KEY=rnd_...        # or gsk_...
export GROQ_MODEL=openai/gpt-oss-120b   # optional
npm start                          # or: node server.js
```

Open http://localhost:3000. Health check lives at `/healthz`.

## API

| Method | Path | Body | Purpose |
|---|---|---|---|
| GET | `/healthz` | — | Liveness + active model |
| GET | `/api/state?session=<id>` | — | Memories, tasks, due-today for a session |
| POST | `/api/chat` | `{session, message}` | Agent reply + tools it used |
| POST | `/api/reset` | `{session}` | Wipe a session's memories, tasks and history |

Session id is generated client-side and kept in `localStorage`.

## Deploy

Push to GitHub, then create a Render web service pointed at the repo:

- Runtime: Node
- Build command: *(empty — there are no dependencies to install)*
- Start command: `node server.js`
- Health check path: `/healthz`
- Environment: `GROQ_API_KEY`, optional `GROQ_MODEL`

State lives in `data/store.json` on the service's disk, which is ephemeral unless you attach a Render disk. Attach one (mount path `/opt/render/project/src/data`) if you want memories to survive redeploys, or move the store to a hosted database.

## Notes

- There is no auth — anyone with the URL can talk to the agent and read its memory. Put it behind a password, a Render private service, or your own auth layer before sharing it widely.
- Memories and tasks are plain JSON on disk. Don't store anything you wouldn't want in a backup.

## Layout

```
server.js          HTTP server + JSON API + static files
lib/store.js       file-backed persistence (sessions, memories, tasks)
lib/groq.js        system prompt, tool schemas, tool-calling loop
public/            chat UI (no framework)
```
