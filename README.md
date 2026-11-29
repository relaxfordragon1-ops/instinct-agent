# Instinct

A text-first personal AI agent. You message it the way you'd text a friend — no menus, no forms — and it remembers you, tracks what you owe yourself, and nudges you when something is due.

Built on Groq (OpenAI-compatible tool calling) with zero npm dependencies: the whole thing is Node's built-in HTTP server plus `fetch`.

## What it does

- **Remembers** — facts, preferences, dates, names. Stored server-side, so they survive restarts.
- **Recalls** — the agent looks up what it knows before answering anything personal, instead of guessing.
- **Tracks errands** — commitments become tasks with due dates; overdue ones surface on the next conversation.
- **It speaks your dialect.** Every reply comes back in Sudanese Arabic — not MSA, not Egyptian. When you use a word it doesn't know ("كيفاش", "يا زول", "شوية"), it calls `learn_dialect` and keeps it, then uses your words itself in later replies. The learned words are listed in the "لهجتك" panel.
- **Installable on the phone** — it is a PWA: manifest, service worker and icons, so Android and iOS offer "Add to Home Screen" and it launches full-screen with your own icon.
- **Runs your Facebook page** — the agent can read the page, list its posts, publish a post, and delete one when explicitly told to.
- **Talks to you on Telegram** — the same agent, driven from a Telegram chat: memories, tasks and the learned dialect are per chat. Commands: `/tasks`, `/mode <provider>`, `/forget`.
- **Runs your YouTube channel** — channel stats, recent uploads, publish a clip (generate one first or pass a URL), and retitle an existing video.
- **Makes Sudanese-dialect videos** — Groq writes the scene and the Sudanese dialogue, MiniMax H3 renders it with a native audio track (real Sudanese pronunciation, no voice-over step).
- **Switch models mid-chat** — Groq, DeepSeek and OpenRouter behind one switcher; the choice is remembered per chat.
- **Checks in** — the assistant opens with what's due today, the way a real assistant would nudge you.

The agent picks these tools itself. The server exposes seventeen functions — `remember`, `recall`, `forget`, `create_task`, `list_tasks`, `complete_task`, `learn_dialect`, `dialect_list`, `facebook_page_info`, `facebook_post`, `facebook_posts`, `facebook_delete_post`, `make_video`, `youtube_channel`, `youtube_videos`, `youtube_upload`, `youtube_update` — and runs a tool-calling loop until the model produces a reply.

## Providers

Three OpenAI-compatible providers sit behind one interface (`lib/llm.js`). The header's **⚙** button switches between them; the pick is stored per chat, server-side.

| Provider | Env | Default model | Notes |
|---|---|---|---|
| Groq | `GROQ_API_KEY` | `openai/gpt-oss-120b` | Fastest; good Arabic support |
| DeepSeek | `DEEPSEEK_API_KEY` | `deepseek-flash` | Cheap; needs credit on the account |
| OpenRouter | `OPENROUTER_API_KEY` | `openrouter/free` | Routes to hundreds of models; free tiers available |

Every provider in the picker has a "no API key" state and reports it instead of failing the turn. You can also type any model id the provider knows — useful on OpenRouter, where the catalogue changes weekly.

## Environment

| Variable | Required | Purpose |
|---|---|---|
| `GROQ_API_KEY` | one provider is required | The brain — model calls and tool-calling |
| `GROQ_MODEL` | no | Default `openai/gpt-oss-120b` |
| `DEEPSEEK_API_KEY` | no | DeepSeek provider (account needs credit) |
| `OPENROUTER_API_KEY` | no | OpenRouter provider (`sk-or-v1-…`; a bare key is auto-prefixed) |
| `FACEBOOK_PAGE_ID` | for Facebook tools | The page the agent manages |
| `FACEBOOK_PAGE_TOKEN` | for Facebook tools | Page access token (does not expire) |
| `FB_API_VERSION` | no | Default `v21.0` |
| `YOUTUBE_CLIENT_ID` | for YouTube tools | Google OAuth client id |
| `YOUTUBE_CLIENT_SECRET` | for YouTube tools | Google OAuth client secret |
| `YOUTUBE_REFRESH_TOKEN` | for YouTube tools | Long-lived refresh token — exchanged for a short-lived access token and cached |
| `MINIMAX_API_KEY` | for video | MiniMax video generation key |
| `MINIMAX_MODEL` | no | Default `MiniMax-H3` |
| `MINIMAX_API_HOST` | no | Default `https://api.minimax.io` |
| `TELEGRAM_BOT_TOKEN` | for the bot | Token from @BotFather |
| `TELEGRAM_ALLOWED_CHAT_IDS` | no | Comma-separated chat ids allowed to use the bot; empty means anyone can |
| `EMAIL_ADDRESS` | for email | The Gmail address to read and send from |
| `EMAIL_APP_PASSWORD` | for email | Google app password (not the account password) |
| `SUPABASE_URL` | for storage | e.g. `https://<project-ref>.supabase.co` |
| `SUPABASE_SECRET_KEY` | for storage | `sb_secret_…` — preferred, bypasses RLS, stays on the server |
| `SUPABASE_PUBLISHABLE_KEY` | for storage | `sb_publishable_…` — fallback, relies on the RLS policies in the migration |
| `PORT` | no | Render sets this |

Tools whose credentials are missing return a clear "not configured" message instead of failing the whole turn.

## Storage

State lives in `data/store.json` by default — on Render that disk is ephemeral, so a redeploy wipes it. Point it at Supabase to make the memory durable across deploys and instances:

1. Run `supabase/migrations/20260101000000_instinct.sql` in the Supabase SQL editor (or `supabase db push` once linked).
2. Set `SUPABASE_URL` and `SUPABASE_SECRET_KEY` on the service.

`lib/supabase.js` talks to PostgREST over plain `fetch` — no client library — and `lib/store.js` picks Supabase automatically when it is configured, falling back to the local file if the API is unreachable. The whole session (settings, messages, memories, tasks) is written back on every change.

## Run it

```bash
export GROQ_API_KEY=gsk_...
export GROQ_MODEL=openai/gpt-oss-120b   # optional
export DEEPSEEK_API_KEY=...             # optional, adds DeepSeek to the switcher
export OPENROUTER_API_KEY=...            # optional, adds OpenRouter to the switcher
export FACEBOOK_PAGE_ID=...
export FACEBOOK_PAGE_TOKEN=...
export YOUTUBE_CLIENT_ID=...             # optional, enables the YouTube tools
export YOUTUBE_CLIENT_SECRET=...
export YOUTUBE_REFRESH_TOKEN=...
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
| GET | `/api/providers?session=<id>` | — | Available providers, models, and which are configured |
| POST | `/api/settings` | `{session, provider, model}` | Switch the model for this chat |
| GET | `/api/state?session=<id>` | — | Memories, tasks, due-today, current settings |
| POST | `/api/chat` | `{session, message}` | Agent reply + tools it used + assets it produced |
| POST | `/api/reset` | `{session}` | Wipe a session's memories, tasks and history |

Session id is generated client-side and kept in `localStorage`.

## Deploy

Push to GitHub, then create a Render web service pointed at the repo:

- Runtime: Node
- Build command: `npm install --omit=dev --no-audit --no-fund` (there are no dependencies to install)
- Start command: `node server.js`
- Health check path: `/healthz`
- Environment: `GROQ_API_KEY` plus whatever providers and channels you want enabled

State lives in `data/store.json` on the service's disk, which is ephemeral unless you attach a Render disk. Attach one (mount path `/opt/render/project/src/data`) if you want memories to survive redeploys, or move the store to a hosted database.

## Notes

- There is no auth — anyone with the URL can talk to the agent and read its memory. Put it behind a password, a Render private service, or your own auth layer before sharing it widely.
- Memories and tasks are plain JSON on disk. Don't store anything you wouldn't want in a backup.

## Layout

```
server.js          HTTP server + JSON API + static files
lib/store.js       file-backed persistence (sessions, memories, tasks, settings)
lib/llm.js         provider registry + one normalised chat call
lib/agent.js       system prompt, tool schemas, tool-calling loop
lib/facebook.js    Graph API: page info, publish, list, delete
lib/youtube.js     YouTube Data API: channel, uploads, resumable publish
lib/video.js       MiniMax H3: Sudanese script -> prompt -> submit -> poll
public/            chat UI (no framework)
```

## API

| Method | Path | Body | Purpose |
|---|---|---|---|
| GET | `/healthz` | — | Liveness + active model |
| GET | `/api/providers?session=<id>` | — | Available providers, models, and which are configured |
| POST | `/api/settings` | `{session, provider, model}` | Switch the model for this chat |
| GET | `/api/state?session=<id>` | — | Memories, tasks, due-today, current settings |
| POST | `/api/chat` | `{session, message}` | Agent reply + tools it used + assets it produced |
| POST | `/api/reset` | `{session}` | Wipe a session's memories, tasks and history |
