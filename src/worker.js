/* Gentle Plate Worker: serves the site from ./public and a tiny sync API.
   /api/sync stores one JSON blob per sync code in Workers KV (binding: SYNC).
   The browser only ever sends a SHA-256 hash of the sync code, never the code itself.
   /api/auth/signup and /api/auth/login let people make an account with an email
   or phone number and a password. A login starts a 24 hour session: the browser
   gets a session token, and /api/sync accepts it in place of a sync key. */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/sync') return handleSync(request, env);
    if (url.pathname === '/api/auth/signup' || url.pathname === '/api/auth/login') return handleAuth(request, env, url.pathname.endsWith('signup'));
    if (url.pathname === '/api/auth/logout') return handleLogout(request, env);
    if (url.pathname === '/api/food') return handleFood(url, ctx);
    return env.ASSETS.fetch(request);
  }
};

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const reply = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });
const MAX_BYTES = 4 * 1024 * 1024;

async function handleSync(request, env) {
  if (!env.SYNC) return reply({ error: 'not-setup' }, 503);
  let key;
  const token = bearer(request);
  if (token) {   // logged-in account: look up its 24 hour session
    const sess = await env.SYNC.get('sess:' + await sha256hex(token), 'json');
    if (!sess || !sess.key || sess.expiresAt <= Date.now()) return reply({ error: 'expired' }, 401);
    key = sess.key;
  } else key = (request.headers.get('x-sync-key') || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(key)) return reply({ error: 'bad-key' }, 400);
  const kvKey = 'u:' + key;

  if (request.method === 'GET') {
    const v = await env.SYNC.get(kvKey);
    if (!v) return reply({ error: 'empty' }, 404);
    return new Response(v, { headers: JSON_HEADERS });
  }
  if (request.method === 'PUT') {
    const body = await request.text();
    if (body.length > MAX_BYTES) return reply({ error: 'too-big' }, 413);
    let parsed;
    try { parsed = JSON.parse(body); } catch (e) { return reply({ error: 'bad-json' }, 400); }
    if (!parsed || typeof parsed.data !== 'object') return reply({ error: 'bad-body' }, 400);
    const savedAt = Date.now();
    await env.SYNC.put(kvKey, JSON.stringify({ data: parsed.data, savedAt }));
    return reply({ ok: true, savedAt });
  }
  return reply({ error: 'method' }, 405);
}

/* ---------- accounts: email or phone number + password ----------
   KV "acct:<sha256 of login>" -> { login, salt, hash, key, created }
   The password is stored only as a salted PBKDF2 hash. "key" is the account's
   sync key (64 hex characters), the same kind of key /api/sync uses. */
const SESSION_MS = 24 * 60 * 60 * 1000;   // how long a login lasts
const PBKDF2_ROUNDS = 100000;   // the most Workers allows
const MAX_FAILS = 10;           // wrong passwords before a 15 minute lockout

function normalizeLogin(raw) {
  const s = String(raw || '').trim();
  if (s.includes('@')) {
    const email = s.toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? { login: email, type: 'email' } : null;
  }
  if (/[^0-9+()\-.\s]/.test(s)) return null;
  let digits = s.replace(/\D/g, '');
  if (!s.startsWith('+') && digits.length === 10) digits = '1' + digits;     // assume US/Canada
  return digits.length >= 8 && digits.length <= 15 ? { login: '+' + digits, type: 'phone' } : null;
}
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256hex = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
async function hashPassword(password, saltHex) {
  const salt = new Uint8Array(saltHex.match(/../g).map(h => parseInt(h, 16)));
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ROUNDS }, base, 256));
}
function bearer(request) {
  const m = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.get('authorization') || '');
  return m ? m[1].toLowerCase() : '';
}
async function startSession(env, acct) {
  const token = randomHex(32), expiresAt = Date.now() + SESSION_MS;
  await env.SYNC.put('sess:' + await sha256hex(token), JSON.stringify({ key: acct.key, login: acct.login, expiresAt }), { expirationTtl: SESSION_MS / 1000 });
  return reply({ ok: true, login: acct.login, type: acct.type, token, expiresAt });
}
async function handleLogout(request, env) {
  if (!env.SYNC) return reply({ error: 'not-setup' }, 503);
  if (request.method !== 'POST') return reply({ error: 'method' }, 405);
  const token = bearer(request);
  if (token) await env.SYNC.delete('sess:' + await sha256hex(token));
  return reply({ ok: true });
}
function randomHex(bytes) { const a = new Uint8Array(bytes); crypto.getRandomValues(a); return hex(a); }
function sameString(a, b) {   // compare without leaking where they differ
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function handleAuth(request, env, isSignup) {
  if (!env.SYNC) return reply({ error: 'not-setup' }, 503);
  if (request.method !== 'POST') return reply({ error: 'method' }, 405);
  let body;
  try { body = await request.json(); } catch (e) { return reply({ error: 'bad-json' }, 400); }
  const who = normalizeLogin(body && body.login);
  if (!who) return reply({ error: 'bad-login' }, 400);
  const password = String((body && body.password) || '');
  if (password.length < 8 || password.length > 200) return reply({ error: 'bad-password' }, 400);

  const acctKey = 'acct:' + await sha256hex(who.login);
  const failKey = 'fail:' + acctKey;
  const existing = await env.SYNC.get(acctKey, 'json');

  if (isSignup) {
    if (existing) return reply({ error: 'taken' }, 409);
    // keep this device's synced data: reuse its current sync key if it sent one
    const keep = String((body && body.keepKey) || '').toLowerCase();
    const key = /^[a-f0-9]{64}$/.test(keep) ? keep : randomHex(32);
    const salt = randomHex(16);
    const acct = { login: who.login, type: who.type, salt, hash: await hashPassword(password, salt), key, created: Date.now() };
    await env.SYNC.put(acctKey, JSON.stringify(acct));
    return startSession(env, acct);
  }

  const fails = +(await env.SYNC.get(failKey)) || 0;
  if (fails >= MAX_FAILS) return reply({ error: 'locked' }, 429);
  if (!existing || !sameString(await hashPassword(password, existing.salt), existing.hash)) {
    if (existing) await env.SYNC.put(failKey, String(fails + 1), { expirationTtl: 900 });
    return reply({ error: 'wrong' }, 401);
  }
  if (fails) await env.SYNC.delete(failKey);
  return startSession(env, existing);
}

/* ---------- /api/food?q=... : packaged-food search (Open Food Facts) ----------
   Searches from the server instead of the browser so it's more reliable:
   results are cached at Cloudflare for a day, and if the main search is busy
   or rate-limited it tries Open Food Facts' second search service. */
const OFF_FIELDS = 'code,product_name,brands,categories_tags,ingredients_text,nutriments,serving_size,serving_quantity,image_thumb_url';
const UA = 'GentlePlate/1.0 (personal food tracker)';

async function handleFood(url, ctx) {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q.length < 2) return reply({ error: 'short' }, 400);
  const cache = caches.default;
  const cacheKey = new Request('https://cache.gentle-plate/food?q=' + encodeURIComponent(q.toLowerCase()));
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let products = null, lastErr = '';
  const tries = [
    async () => {   // 1) classic search
      const u = 'https://world.openfoodfacts.org/cgi/search.pl?search_terms=' + encodeURIComponent(q) + '&search_simple=1&action=process&json=1&page_size=8&fields=' + OFF_FIELDS;
      const r = await timed(u); if (!r.ok) throw new Error('cgi ' + r.status);
      return ((await r.json()).products || []);
    },
    async () => {   // 2) newer search service
      const u = 'https://search.openfoodfacts.org/search?q=' + encodeURIComponent(q) + '&page_size=8&fields=' + OFF_FIELDS;
      const r = await timed(u); if (!r.ok) throw new Error('sal ' + r.status);
      return ((await r.json()).hits || []);
    }
  ];
  for (const t of tries) {
    try { products = await t(); if (products.length) break; } catch (e) { lastErr = String(e.message || e); }
  }
  if (!products) return reply({ error: 'unavailable', detail: lastErr }, 502);
  const clean = products.filter(p => p && p.product_name).slice(0, 6).map(p => ({
    product_name: p.product_name, brands: Array.isArray(p.brands) ? p.brands.join(', ') : (p.brands || ''),
    categories_tags: p.categories_tags || [], ingredients_text: p.ingredients_text || '', nutriments: p.nutriments || {},
    serving_size: p.serving_size || '', serving_quantity: p.serving_quantity || null, image_thumb_url: p.image_thumb_url || ''
  }));
  const res = new Response(JSON.stringify({ products: clean }), { headers: Object.assign({}, JSON_HEADERS, { 'cache-control': 'public, max-age=86400' }) });
  if (clean.length && ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}
function timed(u, ms = 8000) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
  return fetch(u, { headers: { 'User-Agent': UA, 'Accept': 'application/json' }, signal: ac.signal }).finally(() => clearTimeout(t));
}
