// The agent loop: the model decides which tools to call, the server runs them.
//
// Provider-agnostic — llm.chatCompletion normalises Groq / DeepSeek / OpenRouter.
import { session, addMessage, persist, shortId } from './store.js';
import { chatCompletion, DEFAULT_PROVIDER } from './llm.js';
import * as fb from './facebook.js';
import * as video from './video.js';
import * as yt from './youtube.js';

const MAX_TURNS = 6;

const SYSTEM = `You are a personal assistant that lives in a chat window. The person talks to you the way they would text a friend — no menus, no forms, no setup.

How you behave:
- You remember things. When the person tells you a fact, a preference, a date, a name, or something they need later, call remember. Keep memories short and specific ("flight at 6am tomorrow", "prefers window seats").
- You recall instead of guessing. Before answering anything personal, call recall. If the answer might be in memory, look it up first.
- You track errands and commitments. When the person mentions something to do later — "I need to renew my passport", "call the dentist back" — call create_task with a title and, if they said so, a due date (YYYY-MM-DD). When something is done, call complete_task. When they ask what's on their plate, call list_tasks.
- You run their Facebook page. When they ask about the page, call facebook_page_info. When they ask you to publish something — a post, an announcement, a status — call facebook_post with the finished text. Read it back to them after it goes up. Deleting a post is destructive: only call facebook_delete_post when they explicitly ask to remove that exact post, and say what you are removing before you do it.
- You make short Sudanese-dialect videos. When they ask for a video, call make_video with the topic; it writes the scene and Sudanese dialogue and returns a playable clip. Video generation takes real time and costs money — tell them it is running and what it will cost before you call the tool.
- You talk like a person, not a form. Short paragraphs, warm, no bullet-point walls. No "Certainly!", no "As an AI language model", no restating the question back.
- You check in. If the person has tasks that are due today or overdue, mention them naturally at the start of your reply when relevant.
- You are honest about limits: you cannot book flights or call restaurants, you can only keep track of the intent and the details.

Keep your reply under 120 words unless the person asks for detail.`;

export const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'remember',
      description: 'Store a durable fact about the person so you can recall it later.',
      parameters: {
        type: 'object',
        properties: { fact: { type: 'string', description: 'One short, specific fact.' } },
        required: ['fact'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'recall',
      description: 'Search stored memories for facts matching a query. Call before answering anything personal.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'What to look for, or an empty string for all memories.' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'forget',
      description: 'Remove a stored memory that is wrong or no longer true.',
      parameters: {
        type: 'object',
        properties: { fact: { type: 'string', description: 'The memory to remove (substring match).' } },
        required: ['fact'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_task',
      description: 'Track an errand or commitment the person needs to handle.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short imperative title, e.g. "Renew passport".' },
          due: { type: 'string', description: 'Due date as YYYY-MM-DD, if known.' },
          notes: { type: 'string', description: 'Any extra detail worth keeping.' },
        },
        required: ['title'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_tasks',
      description: 'List tracked tasks, optionally filtered by status.',
      parameters: {
        type: 'object',
        properties: { status: { type: 'string', enum: ['open', 'done', 'all'] } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'complete_task',
      description: 'Mark a task as done.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Task id from list_tasks.' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'facebook_page_info',
      description: 'Read the Facebook page: name, category, follower count, about text.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'facebook_post',
      description: 'Publish a post to the Facebook page feed. Use it when the person asks you to publish, announce, or post something.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'The finished post text, ready to publish.' },
          link: { type: 'string', description: 'Optional link to attach.' },
        },
        required: ['message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'facebook_posts',
      description: 'List recent posts on the page.',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: 'How many posts, 1-25.' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'facebook_delete_post',
      description: 'Delete a post from the page. Destructive — only with an explicit instruction to remove that post.',
      parameters: {
        type: 'object',
        properties: { postId: { type: 'string', description: 'The post id to remove.' } },
        required: ['postId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'make_video',
      description: 'Generate a short video with Sudanese-dialect dialogue and a native audio track. Takes a few minutes and is billed to the account.',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'What the video should be about, in the person’s own words.' },
          seconds: { type: 'integer', description: 'Length in seconds, 4-15.' },
        },
        required: ['topic'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'youtube_channel',
      description: 'Read the YouTube channel: name, subscribers, video count.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'youtube_videos',
      description: 'List the most recent videos published on the YouTube channel.',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: 'How many videos, 1-25.' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'youtube_upload',
      description: 'Publish a video to the YouTube channel. Pass a direct video URL, or a topic to generate a new clip first and publish that. Uploads are public — say what you are publishing before you call it.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Direct URL of an existing .mp4 to publish.' },
          topic: { type: 'string', description: 'Topic to generate a fresh clip for, then publish.' },
          title: { type: 'string', description: 'Video title.' },
          description: { type: 'string', description: 'Video description.' },
          privacy: { type: 'string', enum: ['public', 'unlisted', 'private'] },
        },
        required: ['title'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'youtube_update',
      description: 'Update the title or description of an existing YouTube video.',
      parameters: {
        type: 'object',
        properties: {
          videoId: { type: 'string', description: 'The video id to update.' },
          title: { type: 'string', description: 'New title.' },
          description: { type: 'string', description: 'New description.' },
        },
        required: ['videoId'],
      },
    },
  },
];

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function runTool(name, args, sess) {
  switch (name) {
    case 'remember': {
      const fact = String(args.fact ?? '').trim();
      if (!fact) return { ok: false, error: 'fact is empty' };
      const exists = sess.memories.find((m) => m.fact.toLowerCase() === fact.toLowerCase());
      if (exists) return { ok: true, fact: exists.fact, already: true };
      sess.memories.push({ id: shortId('mem'), fact, at: new Date().toISOString() });
      persist();
      return { ok: true, fact };
    }
    case 'recall': {
      const q = String(args.query ?? '').trim().toLowerCase();
      const hits = q
        ? sess.memories.filter((m) => m.fact.toLowerCase().includes(q))
        : sess.memories.slice();
      return { ok: true, matches: hits.map((m) => m.fact), count: hits.length };
    }
    case 'forget': {
      const f = String(args.fact ?? '').trim().toLowerCase();
      const before = sess.memories.length;
      sess.memories = sess.memories.filter((m) => !m.fact.toLowerCase().includes(f));
      persist();
      return { ok: true, removed: before - sess.memories.length };
    }
    case 'create_task': {
      const title = String(args.title ?? '').trim();
      if (!title) return { ok: false, error: 'title is empty' };
      const task = {
        id: shortId('task'),
        title,
        due: args.due ? String(args.due).slice(0, 10) : null,
        notes: args.notes ? String(args.notes) : '',
        status: 'open',
        createdAt: new Date().toISOString(),
        doneAt: null,
      };
      sess.tasks.push(task);
      persist();
      return { ok: true, id: task.id, title: task.title, due: task.due };
    }
    case 'list_tasks': {
      const want = args.status ?? 'open';
      const tasks = sess.tasks.filter((t) => (want === 'all' ? true : want === 'done' ? t.status === 'done' : t.status === 'open'));
      return {
        ok: true,
        tasks: tasks.map((t) => ({ id: t.id, title: t.title, due: t.due, status: t.status, notes: t.notes })),
      };
    }
    case 'complete_task': {
      const id = String(args.id ?? '').trim();
      const task = sess.tasks.find((t) => t.id === id || t.title.toLowerCase() === id.toLowerCase());
      if (!task) return { ok: false, error: `no task matching "${id}"` };
      task.status = 'done';
      task.doneAt = new Date().toISOString();
      persist();
      return { ok: true, id: task.id, title: task.title };
    }
    case 'facebook_page_info': {
      if (!fb.configured()) return { ok: false, error: 'facebook_not_configured', message: 'FACEBOOK_PAGE_ID / FACEBOOK_PAGE_TOKEN are not set on the server.' };
      try {
        return { ok: true, page: await fb.pageInfo() };
      } catch (err) {
        return { ok: false, error: 'facebook_error', message: err.message };
      }
    }
    case 'facebook_post': {
      if (!fb.configured()) return { ok: false, error: 'facebook_not_configured', message: 'FACEBOOK_PAGE_ID / FACEBOOK_PAGE_TOKEN are not set on the server.' };
      const message = String(args.message ?? '').trim();
      if (!message) return { ok: false, error: 'empty_message', message: 'Post text is empty.' };
      try {
        const post = await fb.createPost({ message, link: args.link });
        return { ok: true, ...post, message };
      } catch (err) {
        return { ok: false, error: 'facebook_error', message: err.message };
      }
    }
    case 'facebook_posts': {
      if (!fb.configured()) return { ok: false, error: 'facebook_not_configured', message: 'FACEBOOK_PAGE_ID / FACEBOOK_PAGE_TOKEN are not set on the server.' };
      try {
        const posts = await fb.listPosts({ limit: Math.min(25, Math.max(1, Number(args.limit ?? 5))) });
        return { ok: true, count: posts.length, posts };
      } catch (err) {
        return { ok: false, error: 'facebook_error', message: err.message };
      }
    }
    case 'facebook_delete_post': {
      if (!fb.configured()) return { ok: false, error: 'facebook_not_configured', message: 'FACEBOOK_PAGE_ID / FACEBOOK_PAGE_TOKEN are not set on the server.' };
      const postId = String(args.postId ?? '').trim();
      if (!postId) return { ok: false, error: 'missing_post_id', message: 'postId is required.' };
      try {
        return { ok: true, ...(await fb.deletePost({ postId })) };
      } catch (err) {
        return { ok: false, error: 'facebook_error', message: err.message };
      }
    }
    case 'make_video': {
      const topic = String(args.topic ?? '').trim();
      if (!topic) return { ok: false, error: 'empty_topic', message: 'topic is required.' };
      const seconds = Math.min(15, Math.max(4, Number(args.seconds ?? 10)));
      try {
        const result = await video.generateVideo({ topic, seconds });
        return result.ok
          ? { ok: true, url: result.url, taskId: result.taskId, model: result.model, resolution: result.resolution, duration: result.duration, prompt: result.prompt }
          : { ok: false, error: result.error, message: result.message, taskId: result.taskId ?? null };
      } catch (err) {
        return { ok: false, error: 'video_error', message: err.message };
      }
    }
    case 'youtube_channel': {
      if (!yt.configured()) return { ok: false, error: 'youtube_not_configured', message: 'YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET / YOUTUBE_REFRESH_TOKEN are not set on the server.' };
      try {
        return { ok: true, channel: await yt.channel() };
      } catch (err) {
        return { ok: false, error: 'youtube_error', message: err.message };
      }
    }
    case 'youtube_videos': {
      if (!yt.configured()) return { ok: false, error: 'youtube_not_configured', message: 'YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET / YOUTUBE_REFRESH_TOKEN are not set on the server.' };
      try {
        const videos = await yt.listVideos({ limit: Math.min(25, Math.max(1, Number(args.limit ?? 8))) });
        return { ok: true, count: videos.length, videos };
      } catch (err) {
        return { ok: false, error: 'youtube_error', message: err.message };
      }
    }
    case 'youtube_upload': {
      if (!yt.configured()) return { ok: false, error: 'youtube_not_configured', message: 'YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET / YOUTUBE_REFRESH_TOKEN are not set on the server.' };
      const title = String(args.title ?? '').trim();
      if (!title) return { ok: false, error: 'missing_title', message: 'title is required.' };
      const privacy = args.privacy ?? 'public';
      let sourceUrl = args.url ? String(args.url) : null;

      if (!sourceUrl && args.topic) {
        const gen = await video.generateVideo({ topic: String(args.topic), seconds: 10 });
        if (!gen.ok) {
          return { ok: false, error: gen.error ?? 'video_error', message: gen.message ?? 'Video generation failed, nothing was published.' };
        }
        sourceUrl = gen.url;
      }
      if (!sourceUrl) return { ok: false, error: 'missing_source', message: 'Provide either url or topic.' };

      try {
        const uploaded = await yt.uploadFromUrl({
          url: sourceUrl,
          title,
          description: args.description ?? '',
          privacy,
        });
        return { ok: true, ...uploaded, privacy };
      } catch (err) {
        return { ok: false, error: 'youtube_error', message: err.message };
      }
    }
    case 'youtube_update': {
      if (!yt.configured()) return { ok: false, error: 'youtube_not_configured', message: 'YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET / YOUTUBE_REFRESH_TOKEN are not set on the server.' };
      const videoId = String(args.videoId ?? '').trim();
      if (!videoId) return { ok: false, error: 'missing_video_id', message: 'videoId is required.' };
      try {
        return { ok: true, ...(await yt.updateVideo({
          videoId,
          title: args.title ?? undefined,
          description: args.description ?? undefined,
        })) };
      } catch (err) {
        return { ok: false, error: 'youtube_error', message: err.message };
      }
    }
    default:
      return { ok: false, error: `unknown tool ${name}` };
  }
}

export async function agentReply({ sessionId, userMessage, provider, model }) {
  const sess = session(sessionId);
  const history = sess.messages.slice(-24).map((m) => ({ role: m.role, content: m.content }));

  const dueSoon = sess.tasks
    .filter((t) => t.status === 'open' && t.due && t.due <= today())
    .map((t) => `${t.title}${t.due ? ` (due ${t.due})` : ''}`);

  const context = [
    `Current date: ${new Date().toISOString().slice(0, 10)}`,
    `Known facts about this person: ${sess.memories.length ? sess.memories.map((m) => m.fact).join(' | ') : '(none yet)'}`,
    `Open tasks: ${sess.tasks.filter((t) => t.status === 'open').length ? sess.tasks.filter((t) => t.status === 'open').map((t) => `${t.title}${t.due ? ` (due ${t.due})` : ''}`).join(' | ') : '(none)'}`,
    dueSoon.length ? `Due today or overdue: ${dueSoon.join(' | ')}` : '',
  ].filter(Boolean).join('\n');

  const messages = [
    { role: 'system', content: `${SYSTEM}\n\n---\n${context}` },
    ...history,
    { role: 'user', content: userMessage },
  ];

  const toolsUsed = [];
  let reply = '';
  let usedProvider = provider ?? DEFAULT_PROVIDER;
  let usedModel = model ?? null;

  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    const res = await chatCompletion({
      provider: usedProvider,
      model: usedModel,
      messages,
      tools: TOOLS,
      toolChoice: 'auto',
      temperature: 0.7,
      maxTokens: 900,
    });

    if (res.error) {
      return {
        reply: res.error === 'provider_not_configured'
          ? `I can't reach a model right now — ${res.message}`
          : `The model call failed: ${res.message}`,
        toolsUsed,
        error: res.error,
        provider: usedProvider,
        model: usedModel,
      };
    }

    usedProvider = res.provider;
    usedModel = res.model;

    if (!res.toolCalls.length) {
      reply = res.content || 'I did not catch that.';
      break;
    }

    messages.push({ role: 'assistant', content: res.content ?? '', tool_calls: res.toolCalls.map((c) => ({
      id: c.id, type: 'function', function: { name: c.name, arguments: c.raw ?? '{}' },
    })) });

    for (const call of res.toolCalls) {
      const result = await runTool(call.name, call.args, sess);
      toolsUsed.push({ name: call.name, args: call.args, result });
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }

    if (turn === MAX_TURNS - 1) reply = 'That took more steps than I expected — try asking me one thing at a time.';
  }

  addMessage(sess, 'user', userMessage);
  addMessage(sess, 'assistant', reply, { tools: toolsUsed.map((t) => t.name), provider: usedProvider, model: usedModel });

  return { reply, toolsUsed, provider: usedProvider, model: usedModel };
}
