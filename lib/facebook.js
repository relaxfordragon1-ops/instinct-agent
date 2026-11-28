// Facebook Graph API — the page the agent can read and post to.
//
// Page access tokens do not expire, so there is no refresh logic here.
// Env: FACEBOOK_PAGE_ID, FACEBOOK_PAGE_TOKEN (optional FB_API_VERSION).
const VERSION = process.env.FB_API_VERSION || 'v21.0';
const HOST = `https://graph.facebook.com/${VERSION}`;
const PAGE_ID = process.env.FACEBOOK_PAGE_ID;
const TOKEN = process.env.FACEBOOK_PAGE_TOKEN;

export function configured() {
  return Boolean(PAGE_ID && TOKEN);
}

export function configSummary() {
  return {
    pageId: PAGE_ID ?? null,
    tokenPresent: Boolean(TOKEN),
    apiVersion: VERSION,
  };
}

async function graph(path, { method = 'GET', params = {} } = {}) {
  const url = new URL(`${HOST}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    url.searchParams.append(k, String(v));
  }
  if (TOKEN) url.searchParams.append('access_token', TOKEN);

  const res = await fetch(url, { method });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }

  if (!res.ok || data?.error) {
    const msg = data?.error?.message ?? data?.message ?? `HTTP ${res.status}`;
    const code = data?.error?.code ?? res.status;
    throw new Error(`Facebook API ${code}: ${msg}`);
  }
  return data;
}

export async function pageInfo() {
  const data = await graph(`/${PAGE_ID}`, {
    params: { fields: 'id,name,username,category,followers_count,engagement,about' },
  });
  return {
    id: data.id,
    name: data.name,
    username: data.username ?? null,
    category: data.category ?? null,
    followers: data.followers_count ?? 0,
    about: data.about ?? null,
    url: `https://facebook.com/${data.username ?? data.id}`,
  };
}

export async function createPost({ message, link }) {
  const body = new URLSearchParams({ message: String(message ?? '') });
  if (link) body.append('link', String(link));
  const data = await graph(`/${PAGE_ID}/feed`, { method: 'POST', params: Object.fromEntries(body) });
  return { id: data.id, permalink: data.permalink_url ?? null };
}

export async function listPosts({ limit = 5 } = {}) {
  const data = await graph(`/${PAGE_ID}/feed`, {
    params: { fields: 'id,message,created_time,permalink_url', limit },
  });
  const items = Array.isArray(data?.data) ? data.data : [];
  return items.map((p) => ({
    id: p.id,
    message: p.message ?? '',
    createdAt: p.created_time ?? null,
    permalink: p.permalink_url ?? null,
  }));
}

export async function deletePost({ postId }) {
  await graph(`/${postId}`, { method: 'DELETE' });
  return { deleted: true, postId };
}
