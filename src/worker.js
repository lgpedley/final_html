/* Gentle Plate Worker: serves the site from ./public and a tiny sync API.
   /api/sync stores one JSON blob per sync code in Workers KV (binding: SYNC).
   The browser only ever sends a SHA-256 hash of the sync code, never the code itself.
   /api/auth/signup and /api/auth/login let people make an account with an email
   or phone number and a password. A login starts a 24 hour session: the browser
   gets a session token, and /api/sync accepts it in place of a sync key.
   /api/account lets a logged-in person see and change their email, phone number
   and password. */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/sync') return handleSync(request, env);
    if (url.pathname === '/api/auth/signup' || url.pathname === '/api/auth/login') return handleAuth(request, env, url.pathname.endsWith('signup'));
    if (url.pathname === '/api/auth/logout') return handleLogout(request, env);
    if (url.pathname === '/api/account' || url.pathname.startsWith('/api/account/')) return handleAccount(request, env, url.pathname);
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
  if (bearer(request)) {   // logged-in account: look up its 24 hour session
    const s = await readSession(request, env);
    if (!s) return reply({ error: 'expired' }, 401);
    key = s.sess.key;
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
   KV "user:<sync key>" -> { login, type, email, phone, salt, hash, key, created, validAfter }
   KV "acct:<sha256 of an email or phone>" -> { ref: "user:<sync key>" }
   An account can have both an email and a phone number, and either one logs in.
   The password is stored only as a salted PBKDF2 hash. "key" is the account's
   sync key (64 hex characters), the same kind of key /api/sync uses.
   Accounts made before this kept the whole record under "acct:..." with no
   "user:" record; they still work, and move over the first time they're edited.
   "validAfter": logins started before this time are ended (set on a password change). */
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
async function newSession(env, acct) {
  const token = randomHex(32), created = Date.now(), expiresAt = created + SESSION_MS;
  await env.SYNC.put('sess:' + await sha256hex(token), JSON.stringify({ key: acct.key, login: acct.login, expiresAt, created }), { expirationTtl: SESSION_MS / 1000 });
  return { token, expiresAt };
}
async function startSession(env, acct) {
  const { token, expiresAt } = await newSession(env, acct);
  return reply(Object.assign({ ok: true, token, expiresAt }, await publicInfo(acct)));
}
// what the browser is told about an account. "uid" stays the same when the email or phone changes.
async function publicInfo(acct) {
  const c = contacts(acct);
  return { login: acct.login, type: acct.type, email: c.email, phone: c.phone, uid: (await sha256hex('uid:' + acct.key)).slice(0, 24) };
}
function contacts(acct) {   // older records only have "login" and "type"
  return {
    email: acct.email !== undefined ? acct.email : (acct.type === 'email' ? acct.login : null),
    phone: acct.phone !== undefined ? acct.phone : (acct.type === 'phone' ? acct.login : null)
  };
}
// find the account an email or phone number logs in to
async function findAccount(env, login) {
  const idKey = 'acct:' + await sha256hex(login);
  const rec = await env.SYNC.get(idKey, 'json');
  if (!rec) return null;
  if (rec.ref) { const acct = await env.SYNC.get(rec.ref, 'json'); return acct ? { acct, home: rec.ref } : null; }
  return { acct: rec, home: idKey, legacy: true };
}
// the session behind a request's "Authorization: Bearer" token, if it's still good
async function readSession(request, env) {
  const token = bearer(request);
  if (!token) return null;
  const sessKey = 'sess:' + await sha256hex(token);
  const sess = await env.SYNC.get(sessKey, 'json');
  if (!sess || !sess.key || sess.expiresAt <= Date.now()) return null;
  const user = await env.SYNC.get('user:' + sess.key, 'json');
  if (user && user.validAfter && !((sess.created || 0) >= user.validAfter)) return null;   // password changed since
  return { sess, sessKey, user };
}
// save an account under "user:<key>" and point each of its emails/phones at it
async function saveAccount(env, acct, dropLogins = []) {
  const home = 'user:' + acct.key;
  await env.SYNC.put(home, JSON.stringify(acct));
  const c = contacts(acct);
  for (const login of [c.email, c.phone]) if (login) await env.SYNC.put('acct:' + await sha256hex(login), JSON.stringify({ ref: home }));
  for (const login of dropLogins) if (login && login !== c.email && login !== c.phone) await env.SYNC.delete('acct:' + await sha256hex(login));
}
// check a password, counting wrong tries toward the 15 minute lockout
async function checkPassword(env, home, acct, password) {
  const failKey = 'fail:' + home;
  const fails = +(await env.SYNC.get(failKey)) || 0;
  if (fails >= MAX_FAILS) return 'locked';
  if (!sameString(await hashPassword(password, acct.salt), acct.hash)) {
    await env.SYNC.put(failKey, String(fails + 1), { expirationTtl: 900 });
    return 'wrong';
  }
  if (fails) await env.SYNC.delete(failKey);
  return '';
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

  const found = await findAccount(env, who.login);

  if (isSignup) {
    if (found) return reply({ error: 'taken' }, 409);
    // keep this device's synced data: reuse its current sync key if it sent one
    const keep = String((body && body.keepKey) || '').toLowerCase();
    let key = /^[a-f0-9]{64}$/.test(keep) ? keep : randomHex(32);
    if (await env.SYNC.get('user:' + key)) key = randomHex(32);   // that data already belongs to an account
    const salt = randomHex(16);
    const acct = { login: who.login, type: who.type, email: who.type === 'email' ? who.login : null, phone: who.type === 'phone' ? who.login : null,
      salt, hash: await hashPassword(password, salt), key, created: Date.now() };
    await saveAccount(env, acct);
    return startSession(env, acct);
  }

  if (!found) return reply({ error: 'wrong' }, 401);
  const bad = await checkPassword(env, found.home, found.acct, password);
  if (bad) return reply({ error: bad }, bad === 'locked' ? 429 : 401);
  return startSession(env, found.acct);
}

/* ---------- /api/account: see and change your email, phone number and password ----------
   GET  /api/account                                   -> { login, email, phone, uid }
   POST /api/account/contact  { password, kind: "email"|"phone", value }   ("" removes it)
   POST /api/account/password { password, newPassword } -> also a fresh login token;
        every other device is logged out. */
async function handleAccount(request, env, path) {
  if (!env.SYNC) return reply({ error: 'not-setup' }, 503);
  const s = await readSession(request, env);
  if (!s) return reply({ error: 'expired' }, 401);
  let acct = s.user, home = 'user:' + s.sess.key;
  if (!acct) {   // older account that hasn't moved to a "user:" record yet
    const found = s.sess.login && await findAccount(env, s.sess.login);
    if (!found || found.acct.key !== s.sess.key) return reply({ error: 'expired' }, 401);
    acct = found.acct; home = found.home;
  }
  if (path === '/api/account') {
    if (request.method !== 'GET') return reply({ error: 'method' }, 405);
    return reply(Object.assign({ ok: true }, await publicInfo(acct)));
  }
  if (request.method !== 'POST') return reply({ error: 'method' }, 405);
  let body;
  try { body = await request.json(); } catch (e) { return reply({ error: 'bad-json' }, 400); }
  const bad = await checkPassword(env, home, acct, String((body && body.password) || ''));
  if (bad) return reply({ error: bad }, bad === 'locked' ? 429 : 401);
  const c = contacts(acct);

  if (path === '/api/account/password') {
    const next = String((body && body.newPassword) || '');
    if (next.length < 8 || next.length > 200) return reply({ error: 'bad-password' }, 400);
    acct = Object.assign({}, acct, c);
    acct.salt = randomHex(16);
    acct.hash = await hashPassword(next, acct.salt);
    acct.validAfter = Date.now();
    await saveAccount(env, acct);
    await env.SYNC.delete(s.sessKey);
    const fresh = await newSession(env, acct);   // this device stays logged in
    return reply(Object.assign({ ok: true }, fresh, await publicInfo(acct)));
  }

  if (path === '/api/account/contact') {
    const kind = body && body.kind;
    if (kind !== 'email' && kind !== 'phone') return reply({ error: 'bad-kind' }, 400);
    const raw = String((body && body.value) || '').trim();
    const old = c[kind];
    let value = null;
    if (raw) {
      const who = normalizeLogin(raw);
      if (!who || who.type !== kind) return reply({ error: kind === 'email' ? 'bad-email' : 'bad-phone' }, 400);
      value = who.login;
      if (value !== old) {
        const other = await findAccount(env, value);
        if (other && other.acct.key !== acct.key) return reply({ error: 'taken' }, 409);
      }
    } else if (!c[kind === 'email' ? 'phone' : 'email']) return reply({ error: 'only-one' }, 400);   // keep one way to log in
    acct = Object.assign({}, acct, c, { [kind]: value });
    if (!value && acct.login === old) { acct.login = acct.email || acct.phone; acct.type = acct.email ? 'email' : 'phone'; }   // shown as "Logged in as"
    else if (acct.login === old) acct.login = value;
    await saveAccount(env, acct, [old]);
    return reply(Object.assign({ ok: true }, await publicInfo(acct)));
  }
  return reply({ error: 'not-found' }, 404);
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
