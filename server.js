// HTTP server: static chat UI + a small JSON API. No framework, no dependencies.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, session, dropSession, persist, sessionIds } from './lib/store.js';
import { agentReply } from './lib/agent.js';
import { providerStatus, getProvider } from './lib/llm.js';
import { shotsDir } from './lib/browser.js';
import * as telegram from './lib/telegram.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

await load();

function sendJson(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

function dueState(sess) {
  const today = new Date().toISOString().slice(0, 10);
  const open = sess.tasks.filter((t) => t.status === 'open');
  return {
    memories: sess.memories.map((m) => ({ id: m.id, fact: m.fact, at: m.at })),
    tasks: sess.tasks.map((t) => ({ id: t.id, title: t.title, due: t.due, status: t.status, notes: t.notes })),
    dialect: sess.dialect.map((d) => ({ phrase: d.phrase, meaning: d.meaning, at: d.at })),
    plan: sess.plan ?? [],
    dueToday: open.filter((t) => t.due && t.due <= today).map((t) => ({ id: t.id, title: t.title, due: t.due })),
    openCount: open.length,
  };
}

// A Telegram chat maps onto its own agent session, so memory, tasks and the
// learned dialect are per chat but live in the same store as the web app.
const telegramAgent = {
  sessionId: (chatId) => `tg_${chatId}`,
  async reply(chatId, text) {
    const sess = session(this.sessionId(chatId));
    const result = await agentReply({
      sessionId: sess.id,
      userMessage: text,
      provider: sess.settings?.provider,
      model: sess.settings?.model ?? null,
    });
    return result.reply;
  },
  async state(chatId) {
    return dueState(session(this.sessionId(chatId)));
  },
  async reset(chatId) {
    dropSession(this.sessionId(chatId));
  },
  async mode(chatId, provider) {
    const sess = session(this.sessionId(chatId));
    if (!provider || !getProvider(provider)) return;
    sess.settings = { provider, model: null };
    persist(sess.id);
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    if (p === '/healthz') {
      return sendJson(res, 200, { ok: true, model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b', uptime: Math.round(process.uptime()) });
    }

    if (p === '/api/providers' && req.method === 'GET') {
      const sess = session(url.searchParams.get('session'));
      return sendJson(res, 200, { providers: providerStatus(), current: sess.settings });
    }

    if (p === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      const sess = session(body.session ?? 'default');
      const provider = String(body.provider ?? '').trim();
      if (!getProvider(provider)) {
        return sendJson(res, 400, { error: `Unknown provider "${provider}".` });
      }
      sess.settings = {
        provider,
        model: body.model ? String(body.model).trim() : null,
      };
      persist();
      return sendJson(res, 200, { ok: true, current: sess.settings });
    }

    if (p === '/api/state' && req.method === 'GET') {
      const sess = session(url.searchParams.get('session'));
      return sendJson(res, 200, {
        session: sess.id,
        settings: sess.settings,
        messages: sess.messages.slice(-60).map((m) => ({
          role: m.role,
          content: m.content,
          at: m.at,
          tools: m.tools ?? [],
        })),
        ...dueState(sess),
      });
    }

    // Re-seed the server-side transcript from the browser's copy. Used when the
    // server store was wiped (a redeploy wipes the ephemeral disk) so the
    // agent keeps the context of the conversation it is already showing.
    if (p === '/api/rehydrate' && req.method === 'POST') {
      const body = await readBody(req, 256 * 1024);
      const sess = session(body.session ?? 'default');
      const incoming = Array.isArray(body.messages) ? body.messages : [];
      let added = 0;
      if (!sess.messages.length) {
        for (const m of incoming.slice(-60)) {
          const role = m?.role === 'user' ? 'user' : m?.role === 'assistant' ? 'assistant' : null;
          if (!role) continue;
          const content = String(m.content ?? '').slice(0, 4000);
          if (!content.trim()) continue;
          sess.messages.push({ role, content, at: m.at ?? new Date().toISOString(), tools: m.tools ?? [] });
          added += 1;
        }
        if (added) persist(sess.id);
      }
      return sendJson(res, 200, { ok: true, added, total: sess.messages.length });
    }

    if (p === '/api/chat' && req.method === 'POST') {
      const body = await readBody(req);
      const message = String(body.message ?? '').trim();
      if (!message) return sendJson(res, 400, { error: 'message is required' });
      if (message.length > 4000) return sendJson(res, 400, { error: 'message too long' });
      const sessionId = String(body.session ?? 'default').slice(0, 80);
      const sess = session(sessionId);
      const provider = body.provider ?? sess.settings?.provider ?? 'groq';
      const model = body.model ?? sess.settings?.model ?? null;
      const result = await agentReply({ sessionId, userMessage: message, provider, model });
      const assets = (result.toolsUsed ?? [])
        .filter((t) => t.result?.ok && t.result.url)
        .map((t) => ({
          type: t.result.id ? 'video' : 'link',
          url: t.result.url,
          id: t.result.id ?? null,
          model: t.result.model ?? null,
          resolution: t.result.resolution ?? null,
          duration: t.result.duration ?? null,
        }));
      return sendJson(res, 200, {
        reply: result.reply,
        tools: result.toolsUsed.map((t) => t.name),
        toolErrors: result.toolsUsed
          .filter((t) => t.result?.error)
          .map((t) => ({ tool: t.name, error: t.result.error, message: t.result.message ?? '' })),
        toolResults: result.toolsUsed.map((t) => ({
          tool: t.name,
          ok: t.result?.ok ?? null,
          data: Object.fromEntries(
            Object.entries(t.result ?? {})
              .filter(([, v]) => typeof v !== 'object')
              .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 600) : v]),
          ),
        })),
        assets,
        provider: result.provider ?? provider,
        model: result.model ?? model,
        switched: Boolean(result.switched),
        settings: sess.settings,
        ...dueState(sess),
      });
    }

    if (p === '/api/task' && req.method === 'POST') {
      const body = await readBody(req);
      const sess = session(body.session ?? 'default');
      const id = String(body.id ?? '');
      const task = sess.tasks.find((t) => t.id === id);
      if (!task) return sendJson(res, 404, { error: 'no such task' });
      if (body.action === 'done') {
        task.status = 'done';
        task.doneAt = new Date().toISOString();
      } else if (body.action === 'delete') {
        sess.tasks = sess.tasks.filter((t) => t.id !== id);
      }
      persist(sess.id);
      return sendJson(res, 200, { ok: true, ...dueState(sess) });
    }

    if (p === '/api/reset' && req.method === 'POST') {
      const body = await readBody(req);
      dropSession(body.session ?? 'default');
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/telegram/webhook' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        await telegram.handleUpdate(body, telegramAgent);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        console.error('[telegram] webhook failed:', err.message);
        return sendJson(res, 500, { error: err.message });
      }
    }

    if (p === '/telegram/chats' && req.method === 'GET') {
      const chats = [...new Set(sessionIds().filter((k) => k.startsWith('tg_')))]
        .map((k) => k.replace(/^tg_/, ''));
      return sendJson(res, 200, { chats, allowList: telegram.allowedChatIds() });
    }

    if (p === '/telegram/me' && req.method === 'GET') {
      if (!telegram.configured()) return sendJson(res, 200, { configured: false });
      try {
        const me = await telegram.getMe();
        return sendJson(res, 200, {
          configured: true,
          username: me.username,
          name: me.name,
          allowList: telegram.allowedChatIds(),
        });
      } catch (err) {
        return sendJson(res, 502, { error: err.message });
      }
    }

    if (p.startsWith('/shots/')) {
      const name = path.basename(p);
      const file = path.join(shotsDir(), name);
      fs.readFile(file, (err, buf) => {
        if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); return; }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
        res.end(buf);
      });
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, p);

    res.writeHead(405, { 'Content-Type': 'text/plain' }).end('method not allowed');
  } catch (err) {
    console.error('[server]', err.message);
    sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`instinct-agent listening on :${PORT} (model: ${process.env.GROQ_MODEL || 'openai/gpt-oss-120b'})`);
});

if (telegram.configured()) {
  telegram.getMe()
    .then((me) => console.log(`[telegram] bot @${me.username} ready`))
    .catch((err) => console.error('[telegram] bot check failed:', err.message));
  telegram.startPolling(telegramAgent);
}

process.on('SIGTERM', () => {
  persist();
  server.close(() => process.exit(0));
});
