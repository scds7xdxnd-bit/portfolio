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

  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST.' }); return; }
  // A form on another site cannot send JSON without the browser asking first.
  if (!/^application\/json/.test(req.headers['content-type'] || '')) { res.status(415).json({ error: 'Send JSON.' }); return; }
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
