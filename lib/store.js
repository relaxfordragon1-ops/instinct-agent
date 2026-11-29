// Storage for sessions, memories, tasks and the dialect the assistant learned.
//
// Two backends: Supabase (preferred, survives redeploys and works across
// instances) and a local JSON file (fallback, used when Supabase is not
// configured or unreachable).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sb from './supabase.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const FILE = path.join(DIR, 'store.json');
const TMP = path.join(DIR, 'store.json.tmp');

let state = { sessions: {} };
let mode = 'file';
const dirty = new Set();
let writeTimer = null;

export async function load() {
  if (sb.configured()) {
    try {
      state = await sb.loadAll();
      mode = 'supabase';
      console.log(`[store] using Supabase — ${Object.keys(state.sessions).length} session(s) loaded`);
      return state;
    } catch (err) {
      console.error(`[store] Supabase unavailable (${err.message}) — falling back to the local file`);
    }
  }
  try {
    state = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!state.sessions) state.sessions = {};
    mode = 'file';
  } catch {
    state = { sessions: {} };
    mode = 'file';
  }
  return state;
}

export function backend() {
  return mode;
}

/** Session ids currently in memory (used by the Telegram diagnostics route). */
export function sessionIds() {
  return Object.keys(state.sessions);
}

function writeFile() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(TMP, JSON.stringify(state, null, 2));
    fs.renameSync(TMP, FILE);
  } catch (err) {
    console.error('[store] write failed:', err.message);
  }
}

async function flush() {
  if (mode === 'supabase') {
    for (const id of dirty) {
      const sess = state.sessions[id];
      if (!sess) continue;
      try {
        await sb.saveSession(sess);
      } catch (err) {
        console.error(`[store] Supabase save failed for ${id}: ${err.message}`);
      }
    }
    dirty.clear();
    return;
  }
  writeFile();
}

export function persist(sessionId) {
  if (sessionId) dirty.add(sessionId);
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    flush().catch((err) => console.error('[store] flush failed:', err.message));
  }, 150);
  if (writeTimer.unref) writeTimer.unref();
}

export function session(id) {
  const key = String(id || 'default').slice(0, 80);
  if (!state.sessions[key]) {
    state.sessions[key] = {
      id: key,
      createdAt: new Date().toISOString(),
      messages: [],
      memories: [],
      tasks: [],
      dialect: [],
      plan: [],
      language: 'ar',
      settings: { provider: 'groq', model: null },
    };
  }
  const s = state.sessions[key];
  s.messages ??= [];
  s.memories ??= [];
  s.tasks ??= [];
  s.dialect ??= [];
  s.plan ??= [];
  s.language ??= 'ar';
  s.settings ??= { provider: 'groq', model: null };
  dirty.add(key);
  return s;
}

export function dropSession(id) {
  const key = String(id || 'default').slice(0, 80);
  delete state.sessions[key];
  dirty.add(key);
  persist(key);
}

export function shortId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function addMessage(sess, role, content, extra = {}) {
  sess.messages.push({ role, content, at: new Date().toISOString(), ...extra });
  // Keep the transcript bounded; the agent also keeps durable memories separately.
  if (sess.messages.length > 120) sess.messages.splice(0, sess.messages.length - 120);
  persist(sess.id);
}
