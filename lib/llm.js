// One chat interface over several OpenAI-compatible providers.
//
// Groq, DeepSeek and OpenRouter all speak the /chat/completions dialect, so the
// only real differences are the base URL, the key, and a couple of response
// quirks. Everything the agent needs is normalised here: {content, toolCalls}.
import process from 'node:process';

export const PROVIDERS = {
  groq: {
    label: 'Groq',
    base: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
    keyEnv: 'GROQ_API_KEY',
    defaultModel: 'openai/gpt-oss-120b',
    models: [
      { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B — strongest' },
      { id: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B — faster' },
      { id: 'qwen/qwen3.8-27b', label: 'Qwen 3.8 27B' },
      { id: 'allam-2-7b', label: 'ALLaM 2 7B — Arabic' },
    ],
  },
  deepseek: {
    label: 'DeepSeek',
    base: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
    keyEnv: 'DEEPSEEK_API_KEY',
    defaultModel: 'deepseek-flash',
    models: [
      { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
    ],
  },
  openrouter: {
    label: 'OpenRouter',
    base: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
    defaultModel: 'openrouter/free',
    models: [
      { id: 'openrouter/auto', label: 'Auto — let OpenRouter route' },
      { id: 'openrouter/free', label: 'Free — cheapest available' },
      { id: 'z-ai/glm-5.2', label: 'GLM 5.2' },
      { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
      { id: 'deepseek/deepseek-chat', label: 'DeepSeek Chat (via OpenRouter)' },
      { id: 'qwen/qwen3-32b', label: 'Qwen3 32B' },
      { id: 'meta-llama/llama-3.3-70b-instruct', label: 'Llama 3.3 70B' },
      { id: 'openai/gpt-4o-mini', label: 'GPT-4o mini' },
      { id: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning (free)' },
      { id: 'google/gemma-4-31b-it:free', label: 'Gemma 4 31B (free)' },
    ],
  },
};

export const DEFAULT_PROVIDER = 'groq';

export function providerIds() {
  return Object.keys(PROVIDERS);
}

export function getProvider(id) {
  return PROVIDERS[id] ?? null;
}

/** Normalise the key shape: OpenRouter keys are `sk-or-v1-…`; accept the bare suffix too. */
function authHeader(providerId, key) {
  if (providerId === 'openrouter' && !key.startsWith('sk-')) return `Bearer sk-or-v1-${key}`;
  return `Bearer ${key}`;
}

export function providerStatus() {
  return Object.entries(PROVIDERS).map(([id, p]) => ({
    id,
    label: p.label,
    configured: Boolean(process.env[p.keyEnv]),
    defaultModel: p.defaultModel,
    models: p.models,
  }));
}

export function resolveModel({ provider, model }) {
  const p = getProvider(provider) ?? PROVIDERS[DEFAULT_PROVIDER];
  const known = p.models.some((m) => m.id === model);
  return { providerId: getProvider(provider) ? provider : DEFAULT_PROVIDER, base: p.base, model: known || !model ? model || p.defaultModel : model };
}

const MAX_RETRIES = 2;
const MAX_WAIT_MS = 6000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One chat completion. Returns a normalised shape:
 *   { content, toolCalls: [{id, name, args}], provider, model }
 * or   { error, message } when the provider refuses.
 *
 * Rate limits are retried with a backoff instead of failing the whole turn.
 */
export async function chatCompletion({
  provider = DEFAULT_PROVIDER,
  model,
  messages,
  tools,
  toolChoice = 'auto',
  temperature = 0.7,
  maxTokens = 900,
  json = false,
}) {
  const p = getProvider(provider);
  if (!p) return { error: 'unknown_provider', message: `Unknown provider "${provider}".` };

  const key = process.env[p.keyEnv];
  if (!key) {
    return {
      error: 'provider_not_configured',
      message: `${p.label} is not configured on this server (${p.keyEnv} is missing).`,
    };
  }

  const target = model || p.defaultModel;
  const payload = { model: target, messages, temperature, max_tokens: maxTokens };
  if (tools?.length) {
    payload.tools = tools;
    payload.tool_choice = toolChoice;
  }
  if (json) payload.response_format = { type: 'json_object' };

  const headers = {
    Authorization: authHeader(provider, key),
    'Content-Type': 'application/json',
  };
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://instinct-agent.onrender.com';
    headers['X-Title'] = 'Instinct Agent';
  }

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    let res;
    try {
      res = await fetch(`${p.base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(payload) });
    } catch (err) {
      return { error: 'network_error', message: `${p.label} unreachable: ${err.message}` };
    }

    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }

    if (res.ok) {
      const msg = data?.choices?.[0]?.message ?? {};
      const toolCalls = (msg.tool_calls ?? []).map((c) => {
        let args = {};
        try { args = JSON.parse(c.function?.arguments ?? '{}'); } catch { args = {}; }
        return { id: c.id, name: c.function?.name, args, raw: c.function?.arguments };
      });

      return {
        provider,
        model: data?.model ?? target,
        content: String(msg.content ?? '').trim(),
        toolCalls,
        finishReason: data?.choices?.[0]?.finish_reason ?? null,
      };
    }

    const raw = data?.error?.message ?? data?.message ?? data?.error?.code ?? `HTTP ${res.status}`;
    const message = String(raw);
    const rateLimited = res.status === 429 || /rate limit|rate_limit|too many requests/i.test(message);

    if (rateLimited) {
      const retry = Number(
        data?.error?.retry_after ?? data?.retryAfter ?? res.headers.get('retry-after') ?? 6,
      ) || 6;
      // A daily/token quota is a different beast: retrying will not help, so we
      // report it separately and let the caller switch model or provider.
      const daily = /per day|daily|tokens per|day limit|\/day/i.test(message);

      if (!daily && attempt < MAX_RETRIES) {
        const wait = Math.min(retry * 1000, MAX_WAIT_MS);
        console.warn(`[llm] ${p.label} rate limited — retrying in ${Math.round(wait / 1000)}s (${attempt + 1}/${MAX_RETRIES})`);
        await sleep(wait);
        continue;
      }

      return {
        error: daily ? 'daily_limit' : 'rate_limited',
        status: res.status,
        retryAfter: retry,
        message: daily
          ? `${p.label} daily quota is used up for ${target}.`
          : `${p.label} is rate limited right now. Wait about ${retry}s and try again.`,
      };
    }

    const friendly = /insufficient balance|insufficient.*balance|quota/i.test(message)
      ? `${p.label} account has no credit left (${message}). Top up the account or switch provider in settings.`
      : message;
    return { error: 'provider_error', status: res.status, message: friendly };
  }

  return { error: 'provider_error', message: `${p.label} did not answer.` };
}
