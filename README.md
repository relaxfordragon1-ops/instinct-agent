# Instinct

A text-first personal AI agent. You message it the way you'd text a friend — no menus, no forms — and it remembers you, tracks what you owe yourself, and nudges you when something is due.

Built on Groq (OpenAI-compatible tool calling) with zero npm dependencies: the whole thing is Node's built-in HTTP server plus `fetch`.

## What it does

- **Remembers** — facts, preferences, dates, names. Stored server-side, so they survive restarts.
- **Recalls** — the agent looks up what it knows before answering anything personal, instead of guessing.
- **Tracks errands** — commitments become tasks with due dates; overdue ones surface on the next conversation.
- **Runs your Facebook page** — the agent can read the page, list its posts, publish a post, and delete one when explicitly told to.
- **Makes Sudanese-dialect videos** — Groq writes the scene and the Sudanese dialogue, MiniMax H3 renders it with a native audio track (real Sudanese pronunciation, no voice-over step).
- **Checks in** — the assistant opens with what's due today, the way a real assistant would nudge you.

The agent picks these tools itself. The server exposes eleven functions — `remember`, `recall`, `forget`, `create_task`, `list_tasks`, `complete_task`, `facebook_page_info`, `facebook_post`, `facebook_posts`, `facebook_delete_post`, `make_video` — and runs a tool-calling loop until the model produces a reply.

## Environment

| Variable | Required | Purpose |
|---|---|---|
| `GROQ_API_KEY` | yes | The brain — model calls and tool-calling |
| `GROQ_MODEL` | no | Default `openai/gpt-oss-120b` |
| `FACEBOOK_PAGE_ID` | for Facebook tools | The page the agent manages |
| `FACEBOOK_PAGE_TOKEN` | for Facebook tools | Page access token (does not expire) |
| `FB_API_VERSION` | no | Default `v21.0` |
| `MINIMAX_API_KEY` | for video | MiniMax video generation key |
| `MINIMAX_MODEL` | no | Default `MiniMax-H3` |
| `MINIMAX_API_HOST` | no | Default `https://api.minimax.io` |
| `PORT` | no | Render sets this |

Tools whose credentials are missing return a clear "not configured" message instead of failing the whole turn.

## Run it

```bash
export GROQ_API_KEY=gsk_...
export GROQ_MODEL=openai/gpt-oss-120b   # optional
export FACEBOOK_PAGE_ID=...
export FACEBOOK_PAGE_TOKEN=...
export MINIMAX_API_KEY=...               # optional, enables video
npm start                          # or: node server.js
```

Open http://localhost:3000. Health check lives at `/healthz`.

## The Sudanese video pipeline

`make_video` is a two-stage tool:

1. Groq writes a scene description plus Sudanese-Arabic dialogue lines (it is told to use Sudanese markers — *يا زول، شوية، داير، خلاص، ليهو، شنو* — not MSA, not Egyptian) and returns strict JSON.
2. The server assembles the official MiniMax H3 prompt (scene → dialogue → on-screen text → sound direction) and calls `POST /v2/video_generation` with `generate_audio: true`, then polls `GET /v2/query/video_generation/{task_id}` until the clip is ready.

H3 renders the dialogue as a synchronized native audio track, so the Sudanese pronunciation comes from the model itself — there is no text-to-speech step. The clip URL comes back in the `assets` array of `/api/chat` and the UI plays it inline.

Video generation is billed to the MiniMax account, and it takes minutes. The agent is instructed to tell the user that before it calls the tool.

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
lib/facebook.js    Graph API: page info, publish, list, delete
lib/video.js       MiniMax H3: Sudanese script -> prompt -> submit -> poll
public/            chat UI (no framework)
```
