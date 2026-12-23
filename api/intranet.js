// Password-gated research log at /intranet.
// Entries live in the owner's Google Drive, behind intranet/drive-script.gs.
// Settings (Vercel environment variables, never in this repo):
//   INTRANET_PASSWORD   the password visitors type
//   INTRANET_DRIVE_URL  the Apps Script web app address (ends in /exec)
//   INTRANET_DRIVE_KEY  the shared key pasted into the Apps Script
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const COOKIE = 'intranet';
const YEAR = 400 * 24 * 3600; // 400 days is the longest browsers keep a cookie
const MAX_ENTRY = 45000; // a Google Sheets cell holds 50,000 characters
const MAX_LEVELS = 200;
const MAX_FILE = 50 * 1024 * 1024;
const PIECE = 1024 * 1024; // how much of a stored file is read per request
const AT_ONCE = 10; // Apps Script allows 30 runs at the same time
const TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif'];

const env = () => ({
  password: process.env.INTRANET_PASSWORD || '',
  url: process.env.INTRANET_DRIVE_URL || '',
  key: process.env.INTRANET_DRIVE_KEY || '',
});

const same = (a, b) => {
  const h = (v) => createHmac('sha256', 'compare').update(String(v)).digest();
  return timingSafeEqual(h(a), h(b));
};
// Changing the password or the key signs every device out.
const sign = (exp, { password, key }) => createHmac('sha256', `${key}\n${password}`).update(`intranet:${exp}`).digest('base64url');

function signedIn(req, cfg) {
  const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  if (!raw) return false;
  const [exp, mac] = raw.slice(COOKIE.length + 1).split('.');
  return Boolean(mac) && Number(exp) > Date.now() / 1000 && same(mac, sign(exp, cfg));
}

const setCookie = (res, value, age) =>
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/intranet; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`);

async function drive(cfg, payload) {
  const r = await fetch(cfg.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, key: cfg.key }),
    signal: AbortSignal.timeout(25000),
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('Google Drive sent an unexpected reply. Check that the script is deployed with access set to Anyone.'); }
  if (!data.ok) throw new Error(data.error || 'Google Drive refused the request.');
  return data;
}

// Sends one piece of a file to the upload address Google Drive gave out.
async function sendPart(req, res) {
  const to = String(req.headers['x-upload'] || ''), range = String(req.headers['x-range'] || '');
  if (!/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?/.test(to) || !/^bytes (\d+-\d+|\*)\/\d+$/.test(range)) {
    res.status(400).json({ error: 'That upload is not valid.' }); return;
  }
  const r = await fetch(to, {
    method: 'PUT',
    headers: { 'Content-Range': range },
    body: Buffer.isBuffer(req.body) && req.body.length ? req.body : undefined,
    redirect: 'manual', // Drive answers 308 for "send the next piece"
    signal: AbortSignal.timeout(50000),
  });
  if (r.status === 308) {
    const got = (r.headers.get('range') || '').match(/-(\d+)$/);
    res.status(200).json({ next: got ? Number(got[1]) + 1 : 0 });
  } else if (r.ok) {
    const f = await r.json();
    res.status(200).json({ file: { id: f.id, name: f.name, type: f.mimeType, size: Number(f.size) } });
  } else throw new Error(`Google Drive did not accept the file (${r.status}).`);
}

// Streams a stored file. Google sends large replies slowly, so small pieces are fetched
// side by side and written in order. `hint` is the size the page already knows.
async function sendFile(cfg, id, hint, res) {
  const piece = async (n) => {
    for (let tries = 1; ; tries++) {
      try { return await drive(cfg, { action: 'file', id, start: n * PIECE, length: PIECE }); } catch (e) {
        if (tries === 3) throw e;
        await new Promise((r) => setTimeout(r, 700 * tries));
      }
    }
  };
  const asked = [];
  let next = 0;
  const ask = (count) => { for (; next < count; next++) { const p = piece(next); p.catch(() => {}); asked.push(p); } };
  ask(Math.min(AT_ONCE, Math.max(1, Math.ceil(hint / PIECE))));
  const first = await asked[0];
  if (!TYPES.includes(first.type)) throw new Error('This file type cannot be shown.');
  const total = Math.ceil(first.size / PIECE);
  for (let n = 0; n < total; n++) {
    ask(Math.min(n + AT_ONCE, total));
    const data = Buffer.from((await asked[n]).data, 'base64');
    asked[n] = null;
    if (data.length !== Math.min(PIECE, first.size - n * PIECE)) throw new Error('Google Drive sent an incomplete file.');
    if (!n) {
      res.setHeader('Content-Type', first.type);
      res.setHeader('Content-Length', String(first.size));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(first.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}`);
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      res.statusCode = 200;
    }
    res.write(data);
  }
  res.end();
}

const page = (name) => readFile(join(process.cwd(), 'intranet', name), 'utf8');

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');

  const cfg = env();
  const ready = Boolean(cfg.password && cfg.key && /^https:\/\/script\.google\.com\//.test(cfg.url));
  const at = new URL(req.url, 'http://x');
  const action = at.searchParams.get('action') || at.pathname.match(/^\/intranet\/api\/([a-z]+)/)?.[1];

  if (!action) {
    if (req.method !== 'GET') { res.status(405).end(); return; }
    const html = await page(ready && signedIn(req, cfg) ? 'app.html' : 'login.html');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
    return;
  }

  if (action === 'file' && req.method === 'GET') {
    if (!ready || !signedIn(req, cfg)) { res.status(401).send('Signed out.'); return; }
    const id = at.searchParams.get('id') || String(req.query?.id || '');
    if (!/^[\w-]{10,100}$/.test(id)) { res.status(400).send('That file address is not valid.'); return; }
    try { await sendFile(cfg, id, Math.min(Number(at.searchParams.get('size') || req.query?.size) || 0, MAX_FILE), res); } catch (e) {
      console.error('intranet file', e?.message);
      if (res.headersSent) res.destroy();
      else { res.removeHeader('Content-Length'); res.removeHeader('Content-Disposition'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.status(502).send(e?.message || 'The file could not be opened.'); }
    }
    return;
  }

  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST.' }); return; }
  // A form on another site cannot send these types without the browser asking first.
  if (!(action === 'part' ? /^application\/octet-stream/ : /^application\/json/).test(req.headers['content-type'] || '')) { res.status(415).json({ error: 'Send JSON.' }); return; }
  if (!ready) { res.status(503).json({ error: 'This site is not set up yet.' }); return; }
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  if (action === 'login') {
    if (!same(body.password ?? '', cfg.password)) {
      await new Promise((r) => setTimeout(r, 1000)); // slows guessing
      res.status(401).json({ error: 'That password is not right.' });
      return;
    }
    const exp = Math.floor(Date.now() / 1000) + YEAR;
    setCookie(res, `${exp}.${sign(exp, cfg)}`, YEAR);
    res.status(200).json({ ok: true });
    return;
  }
  if (action === 'logout') { setCookie(res, '', 0); res.status(200).json({ ok: true }); return; }

  if (!signedIn(req, cfg)) { res.status(401).json({ error: 'Signed out.' }); return; }

  try {
    if (action === 'list') {
      res.status(200).json(await drive(cfg, { action: 'list' }));
    } else if (action === 'save') {
      const entry = body.entry;
      if (!entry || typeof entry !== 'object' || !entry.uid || !String(entry.goal || '').trim()) {
        res.status(400).json({ error: 'An entry needs a goal or question.' }); return;
      }
      if (JSON.stringify(entry).length > MAX_ENTRY) {
        res.status(413).json({ error: 'This entry is too long for one row. Keep raw output in a file and log its path.' }); return;
      }
      res.status(200).json(await drive(cfg, { action: 'save', entry }));
    } else if (action === 'map') {
      const levels = body.map?.levels;
      if (!Array.isArray(levels) || levels.length > MAX_LEVELS || levels.some((l) => !l?.uid || !String(l.title || '').trim() || JSON.stringify(l).length > MAX_ENTRY)) {
        res.status(400).json({ error: 'The map could not be saved. Every level needs a name.' }); return;
      }
      res.status(200).json(await drive(cfg, { action: 'map', map: { updatedAt: String(body.map.updatedAt || ''), levels } }));
    } else if (action === 'upload') {
      const f = { name: String(body.name || 'file').slice(0, 200), type: String(body.type || ''), size: Number(body.size) };
      if (!TYPES.includes(f.type)) { res.status(415).json({ error: 'Only PDFs and images (PNG, JPEG, WebP, GIF) can be added.' }); return; }
      if (!(f.size > 0 && f.size <= MAX_FILE)) { res.status(413).json({ error: 'Files can be up to 50 MB.' }); return; }
      res.status(200).json(await drive(cfg, { action: 'upload', file: f }));
    } else if (action === 'part') {
      await sendPart(req, res);
    } else if (action === 'delete') {
      res.status(200).json(await drive(cfg, { action: 'delete', uid: String(body.uid || '') }));
    } else {
      res.status(404).json({ error: 'Unknown action.' });
    }
  } catch (e) {
    console.error('intranet', action, e?.message);
    res.status(502).json({ error: e?.name === 'TimeoutError' ? 'Google Drive took too long to answer. Try again.' : (e?.message || 'Google Drive could not be reached.') });
  }
}
