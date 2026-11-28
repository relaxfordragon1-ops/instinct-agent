// The agent brain: Groq chat completions with a tool-calling loop.
//
// The model decides when to remember something, recall something, or touch a
// task; the tools below are executed server-side against the store.
import { session, addMessage, persist, shortId } from './store.js';

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const MAX_TURNS = 6;

const SYSTEM = `You are a personal assistant that lives in a chat window. The person talks to you the way they would text a friend — no menus, no forms, no setup.

How you behave:
- You remember things. When the person tells you a fact, a preference, a date, a name, or something they need later, call remember. Keep memories short and specific ("flight at 6am tomorrow", "prefers window seats").
- You recall instead of guessing. Before answering anything personal, call recall. If the answer might be in memory, look it up first.
- You track errands and commitments. When the person mentions something to do later — "I need to renew my passport", "call the dentist back" — call create_task with a title and, if they said so, a due date (YYYY-MM-DD). When something is done, call complete_task. When they ask what's on their plate, call list_tasks.
- You talk like a person, not a form. Short paragraphs, warm, no bullet-point walls. No "Certainly!", no "As an AI language model", no restating the question back.
- You check in. If the person has tasks that are due today or overdue, mention them naturally at the start of your reply when relevant.
- You are honest about limits: you cannot book flights or call restaurants, you can only keep track of the intent and the details.

Keep your reply under 120 words unless the person asks for detail.`;

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'remember',
      description: 'Store a durable fact about the person so you can recall it later.',
      parameters: {
        type: 'object',
        properties: {
          fact: { type: 'string', description: 'One short, specific fact.' },
        },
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
        properties: {
          query: { type: 'string', description: 'What to look for, or an empty string for all memories.' },
        },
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
        properties: {
          status: { type: 'string', enum: ['open', 'done', 'all'] },
        },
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
];

function today() {
  return new Date().toISOString().slice(0, 10);
}

function runTool(name, args, sess) {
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
    default:
      return { ok: false, error: `unknown tool ${name}` };
  }
}

export async function agentReply({ sessionId, userMessage }) {
  const key = process.env.GROQ_API_KEY;
  if (!key) {
    return { reply: 'My brain is not connected — GROQ_API_KEY is missing on the server.', toolsUsed: [], error: 'missing_key' };
  }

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

  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    const res = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages,
        tools: TOOLS,
        tool_choice: 'auto',
        temperature: 0.7,
        max_tokens: 900,
      }),
    });

    if (!res.ok) {
      const detail = await res.text();
      return {
        reply: `The model call failed (${res.status}). ${detail.slice(0, 200)}`,
        toolsUsed,
        error: 'groq_error',
      };
    }

    const data = await res.json();
    const choice = data.choices?.[0];
    const msg = choice?.message ?? {};
    const calls = msg.tool_calls ?? [];

    if (!calls.length) {
      reply = String(msg.content ?? '').trim() || 'I did not catch that.';
      break;
    }

    messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls });

    for (const call of calls) {
      const name = call.function?.name;
      let args = {};
      try { args = JSON.parse(call.function?.arguments ?? '{}'); } catch { args = {}; }
      const result = runTool(name, args, sess);
      toolsUsed.push({ name, args, result });
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }

    if (turn === MAX_TURNS - 1) reply = 'That took more steps than I expected — try asking me one thing at a time.';
  }

  addMessage(sess, 'user', userMessage);
  addMessage(sess, 'assistant', reply, { tools: toolsUsed.map((t) => t.name) });

  return { reply, toolsUsed };
}
