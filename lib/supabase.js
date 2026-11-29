// Supabase storage over the REST API (PostgREST) — no client library needed.
//
// Env: SUPABASE_URL, plus SUPABASE_SECRET_KEY (preferred) or SUPABASE_PUBLISHABLE_KEY.
// The secret key bypasses row level security; the publishable key relies on the
// policies in supabase/migrations/*.sql.
import process from 'node:process';

const BASE = process.env.SUPABASE_URL?.replace(/\/$/, '');
const KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;

export function configured() {
  return Boolean(BASE && KEY);
}

async function rest(path, { method = 'GET', query, body, prefer } = {}) {
  const url = new URL(`${BASE}/rest/v1/${path}`);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    url.searchParams.append(k, String(v));
  }
  const res = await fetch(url, {
    method,
    headers: {
      apikey: KEY,
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = data?.message ?? data?.error ?? data?.hint ?? `HTTP ${res.status}`;
    throw new Error(`Supabase ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
  }
  return data;
}

/** Load every session into the in-memory shape the store expects. */
export async function loadAll() {
  const [sessions, messages, memories, tasks] = await Promise.all([
    rest('instinct_sessions?select=*'),
    rest('instinct_messages?select=*&order=id.asc'),
    rest('instinct_memories?select=*&order=at.asc'),
    rest('instinct_tasks?select=*&order=created_at.asc'),
  ]);

  const state = { sessions: {} };
  for (const row of sessions ?? []) {
    state.sessions[row.id] = {
      id: row.id,
      createdAt: row.created_at,
      messages: [],
      memories: [],
      tasks: [],
      dialect: [],
      language: 'ar',
      settings: { provider: row.provider ?? 'groq', model: row.model ?? null },
    };
  }
  for (const m of messages ?? []) {
    const s = state.sessions[m.session_id];
    if (!s) continue;
    s.messages.push({ role: m.role, content: m.content, at: m.at, ...(m.meta ?? {}) });
  }
  for (const m of memories ?? []) {
    const s = state.sessions[m.session_id];
    if (!s) continue;
    s.memories.push({ id: m.id, fact: m.fact, at: m.at });
  }
  for (const t of tasks ?? []) {
    const s = state.sessions[t.session_id];
    if (!s) continue;
    s.tasks.push({
      id: t.id, title: t.title, due: t.due, notes: t.notes ?? '',
      status: t.status, createdAt: t.created_at, doneAt: t.done_at,
    });
  }
  return state;
}

/** Write one session back: the row itself plus a replace of its child rows. */
export async function saveSession(sess) {
  await rest('instinct_sessions', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates',
    body: [{
      id: sess.id,
      created_at: sess.createdAt ?? new Date().toISOString(),
      provider: sess.settings?.provider ?? 'groq',
      model: sess.settings?.model ?? null,
    }],
  });

  const id = encodeURIComponent(sess.id);
  await rest(`instinct_messages?session_id=eq.${id}`, { method: 'DELETE' });
  if (sess.messages.length) {
    await rest('instinct_messages', {
      method: 'POST',
      body: sess.messages.map((m) => ({
        session_id: sess.id,
        role: m.role,
        content: m.content,
        at: m.at ?? new Date().toISOString(),
        meta: { tools: m.tools ?? null, provider: m.provider ?? null, model: m.model ?? null },
      })),
    });
  }

  await rest(`instinct_memories?session_id=eq.${id}`, { method: 'DELETE' });
  if (sess.memories.length) {
    await rest('instinct_memories', {
      method: 'POST',
      body: sess.memories.map((m) => ({ id: m.id, session_id: sess.id, fact: m.fact, at: m.at })),
    });
  }

  await rest(`instinct_tasks?session_id=eq.${id}`, { method: 'DELETE' });
  if (sess.tasks.length) {
    await rest('instinct_tasks', {
      method: 'POST',
      body: sess.tasks.map((t) => ({
        id: t.id, session_id: sess.id, title: t.title, due: t.due || null,
        notes: t.notes ?? null, status: t.status, created_at: t.createdAt, done_at: t.doneAt,
      })),
    });
  }
}
