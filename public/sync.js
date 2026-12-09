/* =====================================================================
   Gentle Plate · sync between devices
   - Each device keeps working offline from its own localStorage.
   - With a sync code, changes are merged with the copy saved in
     Cloudflare KV (via /api/sync), record by record, newest wins.
     Deleting something on one device deletes it everywhere.
   - Only a SHA-256 hash of the sync code is ever sent to the server.
   - The app opens on a login screen. Log in with an email or phone
     number and a password; a login lasts 24 hours, then the login
     screen comes back. Every device you log in on shares the same data.
   ===================================================================== */
(function () {
  'use strict';
  if (!window.GP) return;
  const API = '/api/sync';
  const CODE_KEY = 'gentleplate.sync.code';
  const LAST_KEY = 'gentleplate.sync.last';
  const ACCT_KEY = 'gentleplate.account';
  const LAST_LOGIN_KEY = 'gentleplate.lastLogin';   // who last logged in on this device

  // ---- which parts of the data merge record-by-record ----
  const LISTS = {
    entries:   (x) => x.id,
    favorites: (x) => x.id,
    foods:     (x) => String(x.name).toLowerCase(),
    extras:    (x) => String(x.name).toLowerCase(),
    stickers:  (x) => x.key + '@' + x.ts
  };
  const MAPS = ['plan', 'grocery', 'groceryExtra'];           // keyed by day / week
  const SKIP = new Set(Object.keys(LISTS).concat(MAPS, ['sync']));
  const DAY = 864e5, KEEP_TOMBSTONES = 90 * DAY;

  function hash(str) { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
  function misc(s) { const o = {}; Object.keys(s).sort().forEach(k => { if (!SKIP.has(k)) o[k] = s[k]; }); return o; }
  function records(s) {
    const out = {};
    Object.keys(LISTS).forEach(c => (s[c] || []).forEach(x => { if (x) out[c + ':' + LISTS[c](x)] = x; }));
    MAPS.forEach(m => Object.keys(s[m] || {}).forEach(k => { out[m + ':' + k] = s[m][k]; }));
    return out;
  }
  // record when each record last changed (or was deleted) on this device
  function stamp(s) {
    const now = Date.now();
    const meta = s.sync = s.sync || {};
    meta.snap = meta.snap || {}; meta.at = meta.at || {}; meta.del = meta.del || {};
    const recs = records(s);
    Object.keys(recs).forEach(k => {
      const h = hash(JSON.stringify(recs[k]));
      if (meta.snap[k] !== h) { meta.snap[k] = h; meta.at[k] = now; delete meta.del[k]; }
    });
    Object.keys(meta.snap).forEach(k => { if (!(k in recs)) { meta.del[k] = now; delete meta.snap[k]; delete meta.at[k]; } });
    const mh = hash(JSON.stringify(misc(s)));
    if (meta.miscHash !== mh) { meta.miscHash = mh; meta.miscAt = now; }
    Object.keys(meta.del).forEach(k => { if (now - meta.del[k] > KEEP_TOMBSTONES) delete meta.del[k]; });
    return s;
  }
  // combine two copies: for every record keep whichever change (edit or delete) is newest
  function merge(L, R) {
    const lm = L.sync || {}, rm = R.sync || {};
    const lr = records(L), rr = records(R);
    const base = (lm.miscAt || 0) >= (rm.miscAt || 0) ? L : R;
    const out = Object.assign({}, misc(base));
    const meta = { snap: {}, at: {}, del: {}, miscHash: hash(JSON.stringify(misc(base))), miscAt: Math.max(lm.miscAt || 0, rm.miscAt || 0) };
    const keys = new Set([...Object.keys(lr), ...Object.keys(rr), ...Object.keys(lm.del || {}), ...Object.keys(rm.del || {})]);
    const winners = {};
    keys.forEach(k => {
      const opts = [];
      if (k in lr) opts.push({ t: (lm.at || {})[k] || 0, v: lr[k] });
      if (k in rr) opts.push({ t: (rm.at || {})[k] || 0, v: rr[k] });
      if ((lm.del || {})[k]) opts.push({ t: lm.del[k], del: true });
      if ((rm.del || {})[k]) opts.push({ t: rm.del[k], del: true });
      opts.sort((a, b) => b.t - a.t || (a.del ? 1 : -1));   // newest first; on a tie, keep the data
      const w = opts[0];
      if (w.del) meta.del[k] = w.t;
      else { winners[k] = w.v; meta.at[k] = w.t; meta.snap[k] = hash(JSON.stringify(w.v)); }
    });
    // rebuild lists (keep this device's order, then anything new from the other device)
    Object.keys(LISTS).forEach(c => {
      const seen = new Set(), list = [];
      [L, R].forEach(src => (src[c] || []).forEach(x => { const k = c + ':' + LISTS[c](x); if (k in winners && !seen.has(k)) { seen.add(k); list.push(winners[k]); } }));
      out[c] = list;
    });
    out.entries.sort((a, b) => new Date(a.ts) - new Date(b.ts));
    MAPS.forEach(m => { out[m] = {}; Object.keys(winners).filter(k => k.startsWith(m + ':')).forEach(k => { out[m][k.slice(m.length + 1)] = winners[k]; }); });
    out.sync = meta;
    return out;
  }

  // ---- talking to the server ----
  let code = null, keyHash = null, busy = false, again = false, timer = null, status = 'off', lastSync = null, acct = null;
  try { code = localStorage.getItem(CODE_KEY); lastSync = +localStorage.getItem(LAST_KEY) || null; acct = JSON.parse(localStorage.getItem(ACCT_KEY) || 'null'); } catch (e) {}
  const loggedIn = () => !!(acct && /^[a-f0-9]{64}$/.test(acct.token || '') && acct.expiresAt > Date.now());
  if (!loggedIn()) acct = null;   // expired, or saved by an older version
  const on = () => loggedIn() || !!code;
  async function sha256(s) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  const normalize = (c) => String(c).trim().toLowerCase().replace(/\s+/g, '-');

  async function syncNow() {
    if (!on()) return;
    if (busy) { again = true; return; }
    busy = true; setStatus('syncing');
    try {
      const auth = acct ? { 'Authorization': 'Bearer ' + acct.token } : { 'X-Sync-Key': keyHash || (keyHash = await sha256('gentle-plate:' + normalize(code))) };
      const local = stamp(GP.get());
      GP.saveQuiet(local);
      const res = await fetch(API, { headers: auth, cache: 'no-store' });
      if (res.status === 401 && acct) { expire(); return; }
      if (res.status === 503) { setStatus('not-ready'); return; }
      let merged = local;
      const takeAccount = !!(acct && acct.fromAccount);   // a different person logged in: show only their data
      if (res.ok) { const body = await res.json(); if (body && body.data) merged = takeAccount ? stamp(body.data) : merge(local, stamp(body.data)); }
      else if (res.status !== 404) throw new Error('get ' + res.status);
      else if (takeAccount) merged = stamp(GP.fresh());   // new account: start blank
      if (JSON.stringify(merged) !== JSON.stringify(local)) GP.replace(merged);
      const put = await fetch(API, { method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/json' }, auth), body: JSON.stringify({ data: merged }) });
      if (put.status === 401 && acct) { expire(); return; }
      if (put.status === 503) { setStatus('not-ready'); return; }
      if (!put.ok) throw new Error('put ' + put.status);
      if (takeAccount && acct) { delete acct.fromAccount; saveAcct(); }
      lastSync = Date.now(); try { localStorage.setItem(LAST_KEY, String(lastSync)); } catch (e) {}
      setStatus('ok');
    } catch (e) {
      setStatus(navigator.onLine === false ? 'offline' : 'error');
    } finally {
      busy = false;
      if (again) { again = false; setTimeout(syncNow, 300); }
    }
  }
  function changed() { if (!on()) return; clearTimeout(timer); timer = setTimeout(syncNow, 1500); }

  // ---- settings UI ----
  const esc = GP.esc;
  function setStatus(s) { status = s; if (acct) render(); }   // don't redraw the login screen while someone types
  // ---- accounts (email or phone number + password), 24 hour logins ----
  let authMode = 'login', authMsg = '', authBusy = false;
  const AUTH_ERRORS = {
    'bad-login': 'Enter an email address or a phone number (with area code).',
    'bad-password': 'Passwords need at least 8 characters.',
    taken: 'There\'s already an account with that email or phone. Try logging in instead.',
    wrong: 'That email/phone and password don\'t match.',
    locked: 'Too many tries. Please wait 15 minutes and try again.',
    'not-setup': 'Accounts are almost ready. The site needs one setup step in Cloudflare.'
  };
  function saveAcct() { try { if (acct) localStorage.setItem(ACCT_KEY, JSON.stringify(acct)); else localStorage.removeItem(ACCT_KEY); } catch (e) {} }
  // the 24 hours are up (or the server ended the session): back to the login screen
  function expire(msg) {
    if (!acct) return;
    acct = null; saveAcct(); status = 'off';
    authMode = 'login'; authMsg = msg || 'Your login lasts 24 hours. Please log in again.';
    render();
  }
  function checkExpiry() { if (acct && !loggedIn()) expire(); }
  async function submitAuth() {
    if (authBusy) return;
    const gate = document.getElementById('login-gate');
    const login = gate.querySelector('#acct-login').value;
    const password = gate.querySelector('#acct-pass').value;
    const confirmEl = gate.querySelector('#acct-pass2');
    if (authMode === 'signup' && confirmEl && confirmEl.value !== password) { authMsg = 'Those passwords don\'t match.'; render(); return; }
    const keepEl = gate.querySelector('#acct-keep');
    const keep = !!(keepEl && keepEl.checked);
    authBusy = true; authMsg = ''; render();
    try {
      const body = { login, password };
      // only if asked: bring a sync code's data into the new account
      if (authMode === 'signup' && keep && code) body.keepKey = keyHash || await sha256('gentle-plate:' + normalize(code));
      const res = await fetch('/api/auth/' + authMode, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.token) { authMsg = AUTH_ERRORS[out.error] || 'Something went wrong. Please try again.'; return; }
      let last = null; try { last = localStorage.getItem(LAST_LOGIN_KEY); } catch (e) {}
      acct = { login: out.login, type: out.type, token: out.token, expiresAt: out.expiresAt };
      // Same person as last time on this device: combine as usual (keeps changes made offline).
      // Anyone else: this device switches to their own account's data, or a blank app for a new account,
      // unless they ticked "keep what's on this device".
      if (out.login !== last && !keep) acct.fromAccount = true;
      saveAcct();
      try { localStorage.setItem(LAST_LOGIN_KEY, out.login); } catch (e) {}
      try { localStorage.removeItem(CODE_KEY); } catch (e) {}
      code = null; keyHash = null; lastSync = null; status = 'off';
      GP.toast(authMode === 'signup' ? 'Account created. You\'re logged in' : 'Welcome back! You\'re logged in');
      syncNow();
    } catch (e) {
      authMsg = navigator.onLine === false ? 'You\'re offline. Connect to the internet to log in.' : 'Something went wrong. Please try again.';
    } finally { authBusy = false; render(); }
  }
  // offer to keep this device's data only when it has some and nobody has logged in here before
  function showKeep() {
    let last = null; try { last = localStorage.getItem(LAST_LOGIN_KEY); } catch (e) {}
    const s = GP.get();
    return !last && ((s.foods || []).length > 0 || (s.entries || []).length > 0);
  }
  function authForm() {
    const signup = authMode === 'signup';
    return '<form id="acct-form" class="acct-form" novalidate>'
      + '<div class="seg" role="group" aria-label="Log in or create an account"><button type="button" class="' + (signup ? '' : 'on') + '" data-auth="login">Log in</button>'
      + '<button type="button" class="' + (signup ? 'on' : '') + '" data-auth="signup">Create account</button></div>'
      + '<label>Email or phone number<input type="text" id="acct-login" autocomplete="username" autocapitalize="off" spellcheck="false" inputmode="email" placeholder="you@example.com or (555) 123-4567"></label>'
      + '<label>Password<input type="password" id="acct-pass" autocomplete="' + (signup ? 'new-password' : 'current-password') + '" minlength="8"></label>'
      + (signup ? '<label>Confirm password<input type="password" id="acct-pass2" autocomplete="new-password" minlength="8"></label>' : '')
      + (authMsg ? '<p class="acct-msg" role="alert">' + esc(authMsg) + '</p>' : '')
      + '<button type="submit" class="btn"' + (authBusy ? ' disabled' : '') + '>' + (authBusy ? 'One moment…' : signup ? 'Create account' : 'Log in') + '</button>'
      + (showKeep() ? '<label class="acct-keep"><input type="checkbox" id="acct-keep"> Keep the foods and logs already on this device in my account</label>' : '')
      + '<p class="muted">You\'ll stay logged in for 24 hours on this device.</p>'
      + '</form>';
  }
  function statusMsg() {
    const when = lastSync ? new Date(lastSync).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'not yet';
    return {
      syncing: '🔄 Syncing…',
      ok: '✓ Synced · last ' + when,
      'not-ready': '⏳ Sync is almost ready. It needs one setup step in Cloudflare, then it starts on its own.',
      offline: '📴 Offline. Your changes are saved here and will sync when you\'re back online.',
      error: '⚠️ Couldn\'t sync just now. It will try again.',
      off: lastSync ? '✓ Last synced ' + when : 'Connecting…'
    }[status] || '';
  }
  function gateEl() {
    let g = document.getElementById('login-gate');
    if (!g) {
      g = document.createElement('div'); g.id = 'login-gate'; g.className = 'login-gate';
      g.setAttribute('role', 'dialog'); g.setAttribute('aria-modal', 'true'); g.setAttribute('aria-labelledby', 'gate-title');
      document.body.appendChild(g);
    }
    return g;
  }
  function render() {
    const gate = gateEl();
    const box = document.getElementById('sync-box');
    if (!acct) {
      // keep what the person typed when the form redraws
      const prev = gate.querySelector('#acct-login'), typed = prev ? prev.value : '';
      const hadFocus = !!prev;
      gate.innerHTML = '<div class="gate-card">'
        + '<svg class="logo logo-g gate-logo" aria-hidden="true"><use href="#i-logo2"/></svg>'
        + '<h1 id="gate-title">Gentle Plate</h1>'
        + '<p class="gate-sub">Log in to see your plate, plans and favorites.</p>'
        + authForm() + '</div>';
      gate.hidden = false; document.body.classList.add('gated');
      const li = gate.querySelector('#acct-login');
      if (typed) li.value = typed;
      if (!hadFocus) li.focus();
      if (box) box.innerHTML = '';
      return;
    }
    gate.hidden = true; gate.innerHTML = ''; document.body.classList.remove('gated');
    if (!box) return;
    const until = new Date(acct.expiresAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    box.innerHTML = '<p class="acct-who">Logged in as <b>' + esc(acct.login) + '</b></p>'
      + '<p class="sync-status">' + esc(statusMsg()) + '</p>'
      + '<p class="muted">You\'ll stay logged in until ' + esc(until) + '.</p>'
      + '<div class="pb-actions"><button type="button" class="btn small" id="sync-now">Sync now</button>'
      + '<button type="button" class="linkish" id="acct-logout">Log out</button></div>';
  }
  document.addEventListener('click', (ev) => {
    const t = ev.target.closest('button'); if (!t) return;
    if (t.dataset.auth) { authMode = t.dataset.auth; authMsg = ''; render(); return; }
    if (t.id === 'acct-logout') {
      if (!confirm('Log out? You\'ll need to log in again to use Gentle Plate on this device.')) return;
      const token = acct && acct.token;
      syncNow().finally(() => {   // save the latest changes first
        if (token) fetch('/api/auth/logout', { method: 'POST', headers: { 'Authorization': 'Bearer ' + token } }).catch(() => {});
        acct = null; saveAcct(); status = 'off'; authMode = 'login'; authMsg = ''; render();
      });
      return;
    }
    if (t.id === 'sync-now') syncNow();
  });

  document.addEventListener('submit', (ev) => { if (ev.target.id === 'acct-form') { ev.preventDefault(); submitAuth(); } });

  window.GPSync = { changed, syncNow, _merge: merge, _stamp: stamp };
  render();
  if (on()) syncNow();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { checkExpiry(); syncNow(); } });
  window.addEventListener('online', syncNow);
  setInterval(() => { checkExpiry(); if (document.visibilityState === 'visible') syncNow(); }, 60000);
})();
