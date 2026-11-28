// YouTube Data API — the agent can see the channel and publish to it.
//
// Auth: a long-lived refresh token is exchanged for a short-lived access token,
// which is cached until shortly before it expires.
// Env: YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const CLIENT_ID = process.env.YOUTUBE_CLIENT_ID;
const CLIENT_SECRET = process.env.YOUTUBE_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.YOUTUBE_REFRESH_TOKEN;

const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://upload.youtube.com/v3';
const TMP_DIR = path.join(process.cwd(), 'data', 'tmp');

export function configured() {
  return Boolean(CLIENT_ID && CLIENT_SECRET && REFRESH_TOKEN);
}

let cached = { token: null, expiresAt: 0 };

export async function accessToken() {
  if (cached.token && Date.now() < cached.expiresAt) return cached.token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`YouTube auth failed (${res.status}): ${data.error_description ?? data.error ?? 'unknown'}`);
  }
  cached = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in ?? 3600) - 120) * 1000 };
  return cached.token;
}

async function api(path, { method = 'GET', query, body } = {}) {
  const token = await accessToken();
  const url = new URL(`${API}${path}`);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    url.searchParams.append(k, String(v));
  }
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = data?.error?.message ?? data?.message ?? `HTTP ${res.status}`;
    throw new Error(`YouTube API ${res.status}: ${msg}`);
  }
  return data;
}

export async function channel() {
  const data = await api('/channels', { query: { part: 'snippet,statistics,contentDetails', mine: 'true' } });
  const c = data?.items?.[0];
  if (!c) throw new Error('No YouTube channel is linked to this account.');
  return {
    id: c.id,
    title: c.snippet.title,
    description: c.snippet.description ?? '',
    subscribers: Number(c.statistics?.subscriberCount ?? 0),
    videos: Number(c.statistics?.videoCount ?? 0),
    views: Number(c.statistics?.viewCount ?? 0),
    uploadsPlaylist: c.contentDetails?.relatedPlaylists?.uploads ?? null,
  };
}

export async function listVideos({ limit = 8 } = {}) {
  const ch = await channel();
  if (!ch.uploadsPlaylist) return [];
  const data = await api('/playlistItems', {
    query: { part: 'snippet,contentDetails', playlistId: ch.uploadsPlaylist, maxResults: Math.min(50, Math.max(1, Number(limit))) },
  });
  return (data?.items ?? []).map((it) => ({
    id: it.snippet?.resourceId?.videoId ?? null,
    title: it.snippet?.title ?? '',
    publishedAt: it.snippet?.publishedAt ?? null,
    privacy: it.snippet?.status?.privacyStatus ?? null,
  }));
}

async function downloadToTemp(url) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not download the video (${res.status}).`);
  const name = `yt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`;
  const file = path.join(TMP_DIR, name);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(file, buf);
  return { file, size: buf.length, cleanup: () => { try { fs.unlinkSync(file); } catch { /* already gone */ } } };
}

/** Resumable upload: create the session, then PUT the bytes. */
export async function uploadVideo({ filePath, title, description = '', tags = [], privacy = 'public', madeForKids = false }) {
  const token = await accessToken();
  const metadata = {
    snippet: { title, description, tags, categoryId: '22' },
    status: { privacyStatus: privacy, selfDeclaredMadeForKids: madeForKids },
  };

  const init = await fetch(`${UPLOAD}/videos?uploadType=resumable&part=snippet,status`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Upload-Content-Type': 'video/mp4',
    },
    body: JSON.stringify(metadata),
  });
  if (!init.ok) {
    const detail = await init.text();
    throw new Error(`YouTube upload init failed (${init.status}): ${detail.slice(0, 300)}`);
  }
  const location = init.headers.get('location');
  if (!location) throw new Error('YouTube upload init returned no session URL.');

  const bytes = fs.readFileSync(filePath);
  const put = await fetch(location, {
    method: 'PUT',
    headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) },
    body: bytes,
  });
  if (!put.ok) {
    const detail = await put.text();
    throw new Error(`YouTube upload failed (${put.status}): ${detail.slice(0, 300)}`);
  }
  const data = await put.json().catch(() => ({}));
  return {
    id: data.id ?? null,
    title: data.snippet?.title ?? title,
    privacy: data.status?.privacyStatus ?? privacy,
    url: data.id ? `https://www.youtube.com/watch?v=${data.id}` : null,
  };
}

export async function uploadFromUrl({ url, title, description = '', tags = [], privacy = 'public' }) {
  const tmp = await downloadToTemp(url);
  try {
    return await uploadVideo({ filePath: tmp.file, title, description, tags, privacy });
  } finally {
    tmp.cleanup();
  }
}

export async function updateVideo({ videoId, title, description }) {
  const data = await api('/videos', {
    method: 'PATCH',
    query: { part: 'snippet' },
    body: { id: videoId, snippet: { title, description } },
  });
  return { id: data?.id ?? videoId, title: data?.snippet?.title ?? title };
}
