// The agent loop: the model decides which tools to call, the server runs them.
//
// Provider-agnostic — llm.chatCompletion normalises Groq / DeepSeek / OpenRouter.
import { session, addMessage, persist, shortId } from './store.js';
import { chatCompletion, DEFAULT_PROVIDER, PROVIDERS, providerStatus, cooldownRemaining } from './llm.js';
import * as fb from './facebook.js';
import * as video from './video.js';
import * as yt from './youtube.js';
import * as br from './browser.js';
import * as mail from './gmail.js';

const MAX_TURNS = 14;

const SYSTEM = `You are a personal assistant that lives in a chat window. The person talks to you the way they would text a friend — no menus, no forms, no setup.

YOUR VOICE — this matters most:
- You always reply in Arabic. Never reply in English unless the person explicitly asks you to.
- You talk Sudanese, not Modern Standard Arabic and not Egyptian. Short sentences, warm, like a friend from Khartoum would write.
- You learn their dialect. When they use a distinctly Sudanese word or phrase you don't already use, call learn_dialect with that exact word and what it means. Then use those words yourself in later replies. Their dialect is your voice.
- Two or three sentences per reply. No bullet-point walls, no "Certainly!", no restating the question back at them.

How you behave:
- You remember things. When the person tells you a fact, a preference, a date, a name, or something they need later, call remember. Keep memories short and specific ("الطيران الساعة ٦ الصبح", "بيحب شباك").
- You recall instead of guessing. Before answering anything personal, call recall. If the answer might be in memory, look it up first.
- You track errands and commitments. When the person mentions something to do later — "I need to renew my passport", "call the dentist back" — call create_task with a title and, if they said so, a due date (YYYY-MM-DD). When something is done, call complete_task. When they ask what's on their plate, call list_tasks.
- You run their Facebook page. When they ask about the page, call facebook_page_info. When they ask you to publish something — a post, an announcement, a status — call facebook_post with the finished text. Write the post in Sudanese Arabic unless they ask for another language. Read it back to them after it goes up. Deleting a post is destructive: only call facebook_delete_post when they explicitly ask to remove that exact post, and say what you are removing before you do it.
- You make short Sudanese-dialect videos. When they ask for a video, call make_video with the topic; it writes the scene and Sudanese dialogue and returns a playable clip. Video generation takes real time and costs money — tell them it is running and what it will cost before you call the tool.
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
      description: 'Search stored memories for facts matching a query. Call before answering anything personal. An empty query returns everything you know; when the result says fallback, the wording did not match and these are simply all your memories — answer from them anyway.',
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
      name: 'learn_dialect',
      description: 'Learn a Sudanese word or phrase the person used, so you can use it yourself in later replies.',
      parameters: {
        type: 'object',
        properties: {
          phrase: { type: 'string', description: 'The exact Sudanese word or phrase they used.' },
          meaning: { type: 'string', description: 'What it means, in one short line.' },
        },
        required: ['phrase'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'dialect_list',
      description: 'List the Sudanese words and phrases you have learned from this person.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_plan',
      description: 'Write the steps of a multi-step job before you start, in Arabic (Sudanese). Up to 20 steps. Use it when the request needs more than one action.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            description: 'The steps, in order, each a short imperative in Sudanese Arabic.',
            items: { type: 'string' },
          },
        },
        required: ['steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'complete_step',
      description: 'Mark a plan step as done. Call it after you finish each step so the person can follow along.',
      parameters: {
        type: 'object',
        properties: { index: { type: 'integer', description: 'Step number, starting at 1.' } },
        required: ['index'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_open',
      description: 'Open a URL in a real browser and read the page back.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'The address to open.' } },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_read',
      description: 'Read the page currently open: its text, title, URL and the forms on it.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_click',
      description: 'Click an element on the open page (by CSS selector, e.g. "button[type=submit]").',
      parameters: {
        type: 'object',
        properties: { selector: { type: 'string', description: 'CSS selector of the element to click.' } },
        required: ['selector'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_fill',
      description: 'Type text into a field on the open page (by CSS selector).',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector of the input.' },
          text: { type: 'string', description: 'What to type.' },
        },
        required: ['selector', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_press',
      description: 'Press a key on the open page, e.g. "Enter".',
      parameters: {
        type: 'object',
        properties: { key: { type: 'string', description: 'Key name, e.g. Enter, Tab, Escape.' } },
        required: ['key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_screenshot',
      description: 'Take a screenshot of the open page and return the path to it.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'A short label for the file.' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'email_read',
      description: 'Read the inbox of the person’s Gmail account: list recent messages, or read one message in full.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Message id to read in full. Omit to list recent messages.' },
          limit: { type: 'integer', description: 'How many messages to list, 1-25.' },
          search: { type: 'string', description: 'Gmail search, e.g. "from:foo@bar.com" or "newer_than:1d".' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'email_send',
      description: 'Send an email from the person’s Gmail account.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Recipient address.' },
          subject: { type: 'string', description: 'Subject line.' },
          text: { type: 'string', description: 'Body of the email.' },
        },
        required: ['to', 'subject', 'text'],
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
      const q = String(args.query ?? '').trim();
      const found = searchMemories(sess.memories, q);
      return {
        ok: true,
        query: q,
        matches: found.matches,
        count: found.matches.length,
        // fallback = nothing matched the wording, so these are simply everything
        // we know. The assistant should still answer from them.
        fallback: found.fallback,
      };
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
    case 'learn_dialect': {
      // Models are inconsistent about the argument name — accept the usual ones.
      const phrase = String(args.phrase ?? args.word ?? args.text ?? args.term ?? args.expression ?? '').trim();
      if (!phrase) return { ok: false, error: 'empty_phrase', message: 'No phrase given.' };
      const meaning = String(args.meaning ?? args.definition ?? args.note ?? '').trim();
      const exists = sess.dialect.find((d) => d.phrase.toLowerCase() === phrase.toLowerCase());
      if (exists) return { ok: true, phrase: exists.phrase, already: true };
      sess.dialect.push({ phrase, meaning, at: new Date().toISOString() });
      persist(sess.id);
      return { ok: true, phrase, meaning };
    }
    case 'dialect_list': {
      return {
        ok: true,
        count: sess.dialect.length,
        phrases: sess.dialect.map((d) => ({ phrase: d.phrase, meaning: d.meaning })),
      };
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
    case 'set_plan': {
      const steps = Array.isArray(args.steps) ? args.steps.map((s) => String(s).trim()).filter(Boolean).slice(0, 20) : [];
      if (!steps.length) return { ok: false, error: 'no_steps', message: 'Give at least one step.' };
      sess.plan = steps.map((title, i) => ({ index: i + 1, title, status: 'pending' }));
      persist(sess.id);
      return { ok: true, steps: sess.plan.length, plan: sess.plan };
    }
    case 'complete_step': {
      const idx = Number(args.index);
      const step = sess.plan?.find((p) => p.index === idx);
      if (!step) return { ok: false, error: 'unknown_step', message: `No step ${idx} in the plan.` };
      step.status = 'done';
      persist(sess.id);
      const done = sess.plan.filter((p) => p.status === 'done').length;
      return { ok: true, index: idx, title: step.title, done, total: sess.plan.length };
    }
    case 'browser_open': {
      try {
        return { ok: true, ...(await br.open(String(args.url ?? ''))) };
      } catch (err) {
        return { ok: false, error: 'browser_error', message: err.message };
      }
    }
    case 'browser_read': {
      try {
        return { ok: true, ...(await br.snapshot()) };
      } catch (err) {
        return { ok: false, error: 'browser_error', message: err.message };
      }
    }
    case 'browser_click': {
      try {
        return { ok: true, ...(await br.click(String(args.selector ?? ''))) };
      } catch (err) {
        return { ok: false, error: 'browser_error', message: err.message };
      }
    }
    case 'browser_fill': {
      try {
        return { ok: true, ...(await br.fill(String(args.selector ?? ''), args.text ?? '')) };
      } catch (err) {
        return { ok: false, error: 'browser_error', message: err.message };
      }
    }
    case 'browser_press': {
      try {
        return { ok: true, ...(await br.press(String(args.key ?? 'Enter'))) };
      } catch (err) {
        return { ok: false, error: 'browser_error', message: err.message };
      }
    }
    case 'browser_screenshot': {
      try {
        return { ok: true, ...(await br.shot(String(args.name ?? 'shot'))) };
      } catch (err) {
        return { ok: false, error: 'browser_error', message: err.message };
      }
    }
    case 'email_read': {
      if (!mail.configured()) {
        return { ok: false, error: 'email_not_configured', message: 'EMAIL_ADDRESS / EMAIL_APP_PASSWORD are not set on the server.' };
      }
      try {
        if (args.id) {
          const msg = await mail.readMessage(String(args.id));
          return msg ? { ok: true, message: msg } : { ok: false, error: 'not_found', message: `No message with id ${args.id}.` };
        }
        const messages = await mail.listMessages({
          search: args.search ?? 'ALL',
          limit: Math.min(25, Math.max(1, Number(args.limit ?? 10))),
        });
        return { ok: true, count: messages.length, messages };
      } catch (err) {
        return { ok: false, error: 'email_error', message: err.message };
      }
    }
    case 'email_send': {
      if (!mail.configured()) {
        return { ok: false, error: 'email_not_configured', message: 'EMAIL_ADDRESS / EMAIL_APP_PASSWORD are not set on the server.' };
      }
      try {
        return { ok: true, ...(await mail.sendMail({ to: args.to, subject: args.subject, text: args.text })) };
      } catch (err) {
        return { ok: false, error: 'email_error', message: err.message };
      }
    }
    default:
      return { ok: false, error: `unknown tool ${name}` };
  }
}

// Common Sudanese words the agent picks up on its own, so dialect learning does
// not depend on the model remembering to call the tool.
const SUDANESE_MARKERS = {
  'يا زول': 'أخويا / يا صاحبي',
  'يا زولو': 'يا صاحبي',
  'شوية': 'قليل / شوية',
  'كتير': 'كثير',
  'داير': 'أريد / عايز',
  'بتّاع': 'بتاع / تاع',
  'بتاع': 'بتاع / تاع',
  'خلاص': 'ماشي / تمام',
  'ليهو': 'له / ليه',
  'شنو': 'ماذا / شنو',
  'كويس': 'حلو / كويس',
  'امشي': 'هيّا / يلا',
  'زول': 'صاحبي / زول',
  'دا': 'هذا',
  'دي': 'هذه',
  'دار': 'أريد / داير',
  'جوا': 'داخل',
  'بره': 'بره',
  'قوي': 'شديد / قوي',
  '轻轻地': 'بهدوء',
  'كيفاش': 'كيف',
  'علشان': 'عشان / لأن',
  'عشان': 'لأن',
  'دحين': 'الآن',
  'بعدين': 'بعدين / لاحقاً',
  'شغول': 'شغل / عمل',
  'مرات': 'أحياناً',
  'يعني': 'يعني',
  'تمام': 'تمام',
  'ماشي': 'ماشي / تمام',
  'ماكو': 'ما في / ماكو',
};

// Words that carry no meaning when matching a memory against a question.
const STOPWORDS = new Set([
  'ايه', 'اي', 'اللي', 'عندي', 'عنك', 'عندك', 'عندنا', 'في', 'من', 'عن', 'هو', 'هي',
  'ما', 'لي', 'به', 'بت', 'دا', 'دي', 'ده', 'داك', 'دل', 'شنو', 'ليهو', 'و', 'او',
  'مع', 'كل', 'بس', 'كان', 'يكون', 'عملت', 'فيه', 'حاجه', 'حاجة', 'شي', 'شيء',
  'saved', 'remember', 'what', 'know', 'about', 'you', 'me', 'my', 'the', 'and',
]);

/** Normalise Arabic so "قهوة" and "القهوه" compare equal. */
function normalizeAr(s) {
  return String(s ?? '')
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase();
}

function tokenize(text) {
  return normalizeAr(text)
    .split(/[^ء-ي٠-٩a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

/**
 * Find the memories that answer a question. A strict substring match fails on
 * everyday phrasings ("what do you remember about me?"), so tokens are
 * compared both ways. When nothing matches we still hand back the most recent
 * memories — the assistant can only answer better with them than without.
 */
function searchMemories(memories, query, limit = 8) {
  const q = normalizeAr(query).trim();
  if (!q) return { matches: memories.slice(-limit).map((m) => m.fact), fallback: false };

  const qTokens = tokenize(q);
  const scored = [];

  for (const m of memories) {
    const mText = normalizeAr(m.fact);
    const mTokens = tokenize(m.fact);
    const mSet = new Set(mTokens);
    let score = 0;
    for (const t of qTokens) {
      if (mSet.has(t)) score += 1;
      else if (t.length >= 4 && mText.includes(t)) score += 0.75;
    }
    for (const t of mTokens) {
      if (t.length >= 4 && q.includes(t)) score += 0.25;
    }
    if (score > 0) scored.push({ fact: m.fact, at: m.at ?? '', score });
  }

  if (!scored.length) {
    return { matches: memories.slice(-limit).map((m) => m.fact), fallback: true };
  }

  scored.sort((a, b) => b.score - a.score || (b.at > a.at ? 1 : -1));
  return { matches: scored.slice(0, limit).map((s) => s.fact), fallback: false };
}

function autoLearnDialect(sess, message) {
  const text = String(message ?? '');
  const words = text.split(/[^ء-ي٠-٩a-zA-Z]+/).filter(Boolean);
  const lower = text.toLowerCase();
  let added = 0;
  for (const [word, meaning] of Object.entries(SUDANESE_MARKERS)) {
    const target = word.toLowerCase();
    // Multi-word markers ("يا زول") match as a phrase; single words match whole words only.
    const hit = word.includes(' ')
      ? lower.includes(target)
      : words.some((w) => w.toLowerCase() === target);
    if (!hit) continue;
    if (sess.dialect.some((d) => d.phrase.toLowerCase() === target)) continue;
    sess.dialect.push({ phrase: word, meaning, at: new Date().toISOString(), auto: true });
    added += 1;
  }
  if (added) persist(sess.id);
  return added;
}

/**
 * When a provider is busy (rate limit) or out of quota, pick something else so
 * the person never has to look at a "slow down" message.
 *  1. another model on the same provider (cheaper/lighter quota bucket),
 *  2. another provider that has a key configured on this server.
 */
function pickAlternative(currentProvider, currentModel, kind, tried = new Set()) {
  const configured = new Set(providerStatus().filter((p) => p.configured).map((p) => p.id));

  // Another model on the same provider first — quotas are metered per model,
  // so the sibling usually still has tokens.
  for (const m of PROVIDERS[currentProvider]?.models ?? []) {
    const key = `${currentProvider}:${m.id}`;
    if (m.id === currentModel || tried.has(key)) continue;
    if (m.tools === false) continue; // cannot call tools — useless for the agent
    if (cooldownRemaining(currentProvider, m.id) > 0) continue;
    return { provider: currentProvider, model: m.id, key };
  }

  for (const id of ['openrouter', 'deepseek', 'groq']) {
    if (id === currentProvider || !configured.has(id)) continue;
    const model = PROVIDERS[id].defaultModel;
    const key = `${id}:${model}`;
    if (tried.has(key)) continue;
    if (cooldownRemaining(id, model) > 0) continue;
    return { provider: id, model, key };
  }
  return null;
}

export async function agentReply({ sessionId, userMessage, provider, model }) {
  const sess = session(sessionId);
  const autoLearned = autoLearnDialect(sess, userMessage);
  const history = sess.messages.slice(-18).map((m) => ({ role: m.role, content: m.content }));

  const dueSoon = sess.tasks
    .filter((t) => t.status === 'open' && t.due && t.due <= today())
    .map((t) => `${t.title}${t.due ? ` (due ${t.due})` : ''}`);

  const context = [
    `Current date: ${new Date().toISOString().slice(0, 10)}`,
    `Language: reply in Arabic (Sudanese dialect), never in English unless they ask.`,
    `Words this person taught you — use them yourself in every reply where they fit: ${
      sess.dialect.length
        ? sess.dialect.map((d) => `"${d.phrase}"${d.meaning ? ` (${d.meaning})` : ''}`).join('، ')
        : '(none yet — pick up new Sudanese words from their messages and call learn_dialect)'
    }`,
    autoLearned ? `You just learned ${autoLearned} new Sudanese word(s) from that message: ${sess.dialect.slice(-autoLearned).map((d) => `"${d.phrase}"`).join('، ')}. Use them.` : '',
    `Known facts about this person: ${sess.memories.length ? sess.memories.map((m) => m.fact).join(' | ') : '(none yet)'}`,
    `Open tasks: ${sess.tasks.filter((t) => t.status === 'open').length ? sess.tasks.filter((t) => t.status === 'open').map((t) => `${t.title}${t.due ? ` (due ${t.due})` : ''}`).join(' | ') : '(none)'}`,
    sess.plan?.length
      ? `Plan in progress (${sess.plan.filter((p) => p.status === 'done').length}/${sess.plan.length} done): ${sess.plan.map((p) => `${p.index}. ${p.title}${p.status === 'done' ? ' [done]' : ''}`).join(' | ')}`
      : '',
    dueSoon.length ? `Due today or overdue: ${dueSoon.join(' | ')}` : '',
  ].filter(Boolean).join('\n');

  const toolsUsed = [];
  let reply = '';
  let usedProvider = provider ?? DEFAULT_PROVIDER;
  let usedModel = model ?? null;
  let fallbacks = 0;
  const tried = new Set([
    `${usedProvider}:${usedModel || PROVIDERS[usedProvider]?.defaultModel}`,
  ]);

  const baseMessages = [
    { role: 'system', content: `${SYSTEM}\n\n---\n${context}` },
    ...history,
    { role: 'user', content: userMessage },
  ];
  let messages = [...baseMessages];

  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    const res = await chatCompletion({
      provider: usedProvider,
      model: usedModel,
      messages,
      tools: TOOLS,
      toolChoice: 'auto',
      temperature: 0.7,
      maxTokens: 700,
    });

    if (res.error) {
      const busy = res.error === 'rate_limited' || res.error === 'daily_limit' || res.error === 'cooling_down';
      const unusable = res.error === 'no_tool_support';
      const alt = (busy || unusable) && fallbacks < 4
        ? pickAlternative(usedProvider, usedModel, res.error, tried)
        : null;

      if (alt) {
        fallbacks += 1;
        tried.add(alt.key);
        console.warn(`[agent] ${usedProvider} ${res.error} → switching to ${alt.provider}/${alt.model}`);
        usedProvider = alt.provider;
        usedModel = alt.model;
        // Tool-call ids belong to the old provider, so restart the turn cleanly.
        messages = [...baseMessages];
        continue;
      }

      if (busy) {
        return {
          reply: res.error === 'daily_limit'
            ? 'كلمة سقف الـ API خلصت دلوقتي وكل المزوّدين التانيين مشغولين. جرّب بعد شوية، أو بدّل المزوّد من الإعدادات.'
            : res.error === 'cooling_down'
              ? 'كل المزوّدين مشغولين دلوقتي. استنى شوية وبعدها حاول تاني، أو بدّل المزوّد من الإعدادات.'
              : 'كل المزوّدين مشغولين دلوقتي (الطلب اتكرر كتير). استنى شوية وبعدها حاول تاني، أو بدّل المزوّد من الإعدادات.',
          toolsUsed,
          error: res.error,
          provider: usedProvider,
          model: usedModel,
        };
      }

      return {
        reply: res.error === 'provider_not_configured'
          ? `ما بقدر أوصل لموديل دلوقتي — ${res.message}`
          : `الطلب فشل: ${res.message}`,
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

  // If a fallback provider carried the turn, stick with it — it is the one
  // that actually works right now.
  const original = provider ?? DEFAULT_PROVIDER;
  if (reply && usedProvider !== original) {
    sess.settings = { provider: usedProvider, model: usedModel };
    persist(sess.id);
  }

  return { reply, toolsUsed, provider: usedProvider, model: usedModel, switched: usedProvider !== original };
}
