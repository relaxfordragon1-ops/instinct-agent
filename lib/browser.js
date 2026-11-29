// A real browser for the agent: open pages, read them, click, type, screenshot.
//
// Playwright + headless Chromium. If the browser is not installed on the
// instance, every call reports that clearly instead of throwing a stack trace.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const SHOTS_DIR = path.join(process.cwd(), 'data', 'shots');
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 InstinctAgent/1.0';

let browser = null;
let context = null;
let page = null;
let unavailable = null;

async function ensurePage() {
  if (unavailable) throw new Error(unavailable);
  if (page) return page;
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    unavailable = 'Playwright is not installed on this instance (run "npx playwright install --with-deps chromium" in the build command).';
    throw new Error(unavailable);
  }
  try {
    browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, userAgent: USER_AGENT });
    page = await context.newPage();
    return page;
  } catch (err) {
    unavailable = `Could not start Chromium: ${err.message}`;
    console.error('[browser]', unavailable);
    throw new Error(unavailable);
  }
}

export async function snapshot() {
  const p = await ensurePage();
  const data = await p.evaluate(() => ({
    title: document.title,
    url: location.href,
    text: (document.body?.innerText ?? '').replace(/\n{3,}/g, '\n\n').slice(0, 2500),
    forms: [...document.querySelectorAll('input, textarea, select, button')].slice(0, 60).map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') ?? '',
      name: el.getAttribute('name') ?? el.getAttribute('aria-label') ?? '',
      placeholder: el.getAttribute('placeholder') ?? '',
      text: (el.innerText ?? el.value ?? '').trim().slice(0, 60),
    })),
  }));
  return data;
}

export async function open(url) {
  const p = await ensurePage();
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  return snapshot();
}

export async function click(selector) {
  const p = await ensurePage();
  await p.click(selector, { timeout: 20000 });
  await p.waitForTimeout(600);
  return snapshot();
}

export async function fill(selector, text) {
  const p = await ensurePage();
  await p.fill(selector, String(text ?? ''), { timeout: 20000 });
  return { filled: selector, value: String(text ?? '') };
}

export async function press(key) {
  const p = await ensurePage();
  await p.keyboard.press(String(key));
  await p.waitForTimeout(500);
  return snapshot();
}

export async function shot(name = 'shot') {
  const p = await ensurePage();
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const file = `${name.replace(/[^\w-]/g, '_')}_${Date.now()}.png`;
  const full = path.join(SHOTS_DIR, file);
  await p.screenshot({ path: full, fullPage: false });
  return { file, url: `/shots/${file}` };
}

export function shotsDir() {
  return SHOTS_DIR;
}

export async function close() {
  try { await browser?.close(); } catch { /* nothing to close */ }
  browser = null;
  context = null;
  page = null;
}
