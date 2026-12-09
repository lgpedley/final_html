/* Gentle Plate: phone layout helpers.
   On small screens (700px wide or less) this:
   - shows the Plan one day at a time, with a Mon-Sun day picker
   - lets you fold any card by tapping its heading (remembered per card)
   - adds a count to the shopping list heading
   - puts icons on the tab bar, which CSS moves to the bottom of the screen
   On bigger screens nothing changes. */
(function () {
  'use strict';
  const PHONE = window.matchMedia('(max-width: 700px)');
  const FOLD_KEY = 'gentleplate.folds';
  // cards that start folded on a phone until you open them
  const START_FOLDED = ['grocery-card', 'extras-card', 'settings', 'history-card'];
  let folds = {};
  try { folds = JSON.parse(localStorage.getItem(FOLD_KEY) || '{}') || {}; } catch (e) {}
  const saveFolds = () => { try { localStorage.setItem(FOLD_KEY, JSON.stringify(folds)); } catch (e) {} };

  /* ---------- tab bar icons ---------- */
  const TAB_ICONS = { today: 'sun', week: 'chart', plan: 'calendar', recipe: 'pan', ideas: 'bulb', learn: 'broccoli', foods: 'heart' };
  const TAB_SHORT = { week: 'Week', learn: 'Groups', foods: 'Foods' };
  document.querySelectorAll('.tabs button[data-tab]').forEach(b => {
    const k = b.dataset.tab, full = b.textContent.trim();
    b.innerHTML = '<svg class="tab-ico" aria-hidden="true"><use href="#i-' + (TAB_ICONS[k] || 'plate') + '"/></svg>'
      + '<span class="tab-full">' + full + '</span><span class="tab-short" aria-hidden="true">' + (TAB_SHORT[k] || full) + '</span>';
    b.addEventListener('click', () => { if (PHONE.matches) window.scrollTo(0, 0); });
  });

  /* ---------- fold-up cards ---------- */
  function cardKey(card) {
    if (card.dataset.fold) return card.dataset.fold;
    if (card.id) return card.id;
    const h = card.querySelector(':scope > h2');
    return h ? 'h:' + h.textContent.replace(/[^\w ]/g, '').trim().toLowerCase().slice(0, 40) : '';
  }
  function foldable(card) {
    return !card.matches('.howto-card, .recipe, .inner') && !card.parentElement.closest('.card')
      && !!card.querySelector(':scope > h2');
  }
  function applyFolds() {
    document.querySelectorAll('main .card').forEach(card => {
      if (!foldable(card)) { card.classList.remove('foldable', 'folded'); return; }
      const key = cardKey(card); if (!key) return;
      const h = card.querySelector(':scope > h2');
      card.classList.add('foldable');
      if (!h.querySelector(':scope > .fold-ico')) h.insertAdjacentHTML('afterbegin', '<span class="fold-ico" aria-hidden="true">▾</span>');
      const folded = key in folds ? folds[key] : (START_FOLDED.includes(key) || card.classList.contains('group-card'));
      card.classList.toggle('folded', folded);
      h.setAttribute('role', 'button'); h.setAttribute('tabindex', '0'); h.setAttribute('aria-expanded', String(!folded));
    });
  }
  function toggle(h) {
    if (!PHONE.matches) return;
    const card = h.parentElement; if (!card.classList.contains('foldable')) return;
    const folded = !card.classList.contains('folded');
    folds[cardKey(card)] = folded; saveFolds();
    card.classList.toggle('folded', folded); h.setAttribute('aria-expanded', String(!folded));
  }
  document.addEventListener('click', e => {
    const h = e.target.closest('main .card.foldable > h2');
    if (h && !e.target.closest('button, a, input, label')) toggle(h);
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const h = e.target.closest && e.target.closest('main .card.foldable > h2');
    if (h) { e.preventDefault(); toggle(h); }
  });

  /* ---------- long notes and research facts: 2 lines, tap for more ---------- */
  document.querySelectorAll('#tab-plan > p.muted').forEach(p => p.classList.add('clamp'));
  document.addEventListener('click', e => {
    if (!PHONE.matches) return;
    const el = e.target.closest('main .clamp, main .fact');
    if (el && !e.target.closest('button, a, input, label')) el.classList.toggle('open');
  });

  /* ---------- idea cards: swipe hint ---------- */
  document.querySelectorAll('.idea-grid').forEach(g => g.insertAdjacentHTML('beforebegin', '<p class="swipe-hint" aria-hidden="true">Swipe for more →</p>'));

  /* ---------- plan: one day at a time ---------- */
  const grid = document.getElementById('plan-grid');
  let pickedDay = null;   // index 0-6, null = today (or Monday)
  const strip = document.createElement('div');
  strip.className = 'day-strip'; strip.setAttribute('role', 'tablist'); strip.setAttribute('aria-label', 'Pick a day');
  if (grid) grid.before(strip);
  function showDay() {
    if (!grid) return;
    const days = [...grid.querySelectorAll('.plan-day')];
    if (!days.length) { strip.innerHTML = ''; return; }
    let idx = pickedDay;
    if (idx == null || idx >= days.length) { idx = days.findIndex(d => d.classList.contains('today')); if (idx < 0) idx = 0; }
    days.forEach((d, i) => d.classList.toggle('show', i === idx));
    grid.classList.add('one-day');
    strip.innerHTML = days.map((d, i) => {
      const h = d.querySelector('h3'), name = h ? h.firstChild.textContent.trim() : '';
      const date = h && h.querySelector('.muted') ? h.querySelector('.muted').textContent.replace(/[^\d]/g, '') : '';
      const filled = d.querySelectorAll('.slot-items .pitem').length > 0;
      return '<button type="button" role="tab" data-day="' + i + '" aria-selected="' + (i === idx) + '" class="' + (i === idx ? 'on' : '')
        + (d.classList.contains('today') ? ' today' : '') + (filled ? ' filled' : '') + '" aria-label="' + name + '">'
        + '<span>' + name.slice(0, 3) + '</span><b>' + date + '</b></button>';
    }).join('');
  }
  strip.addEventListener('click', e => {
    const b = e.target.closest('button[data-day]'); if (!b) return;
    pickedDay = +b.dataset.day; showDay();
  });
  // switching between "This week" / "Next week" goes back to today / Monday
  document.querySelectorAll('#plan-week button').forEach(b => b.addEventListener('click', () => { pickedDay = null; }, true));

  /* ---------- shopping list heading count ---------- */
  const grocery = document.getElementById('grocery');
  const grocCard = grocery && grocery.closest('.card');
  if (grocCard) grocCard.dataset.fold = 'grocery-card';
  function grocCount() {
    if (!grocCard) return;
    const h = grocCard.querySelector(':scope > h2'); if (!h) return;
    const left = grocery.querySelectorAll('input[type="checkbox"]:not(:checked)').length;
    let c = h.querySelector('.groc-count');
    if (!c) { c = document.createElement('span'); c.className = 'groc-count'; h.appendChild(c); }
    c.textContent = left ? left + ' to get' : '';
  }
  if (grocery) grocery.addEventListener('change', grocCount);

  /* ---------- tag the cards that start folded ---------- */
  const tagCard = (sel, key) => { const el = document.querySelector(sel); const c = el && el.closest('.card'); if (c) c.dataset.fold = key; };
  tagCard('.extras-card', 'extras-card');
  tagCard('#settings', 'settings');
  document.querySelectorAll('main .card > h2').forEach(h => {
    const t = h.textContent.trim().toLowerCase();
    if (t === 'history') h.parentElement.dataset.fold = 'history-card';
  });

  /* ---------- keep everything in step as the app redraws ---------- */
  let queued = false;
  function refresh() { queued = false; applyFolds(); showDay(); grocCount(); }
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(refresh); } };
  const main = document.querySelector('main');
  if (main) new MutationObserver(muts => {
    // ignore our own day-strip / count redraws
    if (muts.every(m => strip.contains(m.target) || (m.target.closest && m.target.closest('.groc-count')))) return;
    later();
  }).observe(main, { childList: true, subtree: true });
  refresh();
})();
