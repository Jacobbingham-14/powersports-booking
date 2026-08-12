/* ============================================================
   Adventourage Booking — client app
   Hash router + view renderers. All data comes from data.js,
   which is the seam where the real API drops in.
   ============================================================ */

const $  = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const app = $('#app');

/* ── store ─────────────────────────────────────────────────── */
const DEFAULT_STORE = {
  session: { phone: '', verified: false, name: '', email: '' },
  search:  { start: '', end: '', riders: 2, cat: 'all', mode: 'date' },
  draft:   null,
  bookings: null,
  lastCode: null
};

let store = load();

function load() {
  try {
    const raw = localStorage.getItem('adv.booking.v1');
    const s = raw ? Object.assign({}, DEFAULT_STORE, JSON.parse(raw)) : Object.assign({}, DEFAULT_STORE);
    if (!s.bookings) s.bookings = SEED_BOOKINGS.slice();
    return s;
  } catch (e) {
    const s = Object.assign({}, DEFAULT_STORE);
    s.bookings = SEED_BOOKINGS.slice();
    return s;
  }
}
function save() {
  try { localStorage.setItem('adv.booking.v1', JSON.stringify(store)); } catch (e) {}
}

/* ── tiny helpers ──────────────────────────────────────────── */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('toast--on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('toast--on'), 2800);
}
function go(path) { location.hash = path; }
function machine(id) { return MACHINES.find(m => m.id === id); }
function fmtPhone(v) {
  const d = String(v).replace(/\D/g, '').slice(0, 10);
  if (d.length <= 3) return d;
  if (d.length <= 6) return '(' + d.slice(0, 3) + ') ' + d.slice(3);
  return '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6);
}

/* ============================================================
   PRICING — delegates to TalusCore so the widget and this site
   can never disagree. Core works in integer cents (matching the
   database); the views here render dollars, so this converts at
   the boundary and nowhere else.
   ============================================================ */
function quote(draft) {
  const m = machine(draft.machineId);
  const core = window.TalusCore.quote(
    {
      day_rate_cents: Math.round(m.dayRate * 100),
      deposit_cents: Math.round(m.deposit * 100),
      insurance_cents_per_day: Math.round(m.insurance * 100)
    },
    {
      start: draft.start, end: draft.end, riders: draft.riders,
      addons: draft.addons, insurance: draft.insurance
    },
    TENANT, PRICING_RULES
  );
  const d = c => c / 100;
  return {
    m, days: core.days, riders: core.riders,
    base: d(core.base), discount: d(core.discount),
    addonLines: core.addonLines.map(l => ({ id: l.key, label: l.label, per: l.per, amount: d(l.amount) })),
    addonsTotal: d(core.addonsTotal), insurance: d(core.insurance),
    subtotal: d(core.subtotal), tax: d(core.tax), taxBps: core.taxBps,
    total: d(core.total), deposit: d(core.deposit)
  };
}

/* ============================================================
   ROUTER
   ============================================================ */
const routes = {
  '':               viewHome,
  'browse':         viewBrowse,
  'm':              viewMachine,
  'book':           viewBook,
  'done':           viewDone,
  'signin':         viewSignin,
  'bookings':       viewBookings,
  'policy':         viewPolicy,
  'waiver-preview': viewWaiverPreview
};

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [pathPart, queryPart] = raw.split('?');
  const segs = pathPart.split('/').filter(Boolean);
  const query = {};
  new URLSearchParams(queryPart || '').forEach((v, k) => (query[k] = v));
  return { head: segs[0] || '', rest: segs.slice(1), query };
}

function router() {
  const r = parseHash();
  const view = routes[r.head] || viewNotFound;
  app.innerHTML = '';
  view(r);
  markNav(r.head);
  window.scrollTo({ top: 0, behavior: 'instant' in document.documentElement.style ? 'instant' : 'auto' });
}

function markNav(head) {
  $$('.hdr__nav a').forEach(a => a.removeAttribute('aria-current'));
  const map = { browse: 'browse', bookings: 'bookings' };
  const el = $('.hdr__nav a[data-nav="' + (map[head] || '') + '"]');
  if (el) el.setAttribute('aria-current', 'page');
}

window.addEventListener('hashchange', router);

/* ============================================================
   SHARED PARTIALS
   ============================================================ */
function machineCard(m, dates) {
  const open = !dates || isRangeOpen(m.id, dates.start, dates.end);
  const href = dates
    ? '#/m/' + m.id + '?start=' + dates.start + '&end=' + dates.end
    : '#/m/' + m.id;
  return `
  <a class="mcard ${open ? '' : 'mcard--out'}" href="${open ? href : href}">
    <div class="mcard__art">
      ${artSVG(m.art, m.id)}
      ${m.flag ? `<span class="mcard__flag">${esc(m.flag)}</span>` : ''}
    </div>
    <div class="mcard__body">
      <span class="mcard__brand">${esc(m.brand)}</span>
      <h3 class="mcard__name">${esc(m.name)}</h3>
      <div class="mcard__specs">
        <span class="chip chip--sand">${esc(m.catLabel)}</span>
        <span class="chip chip--ghost">${m.seats} ${m.seats === 1 ? 'seat' : 'seats'}</span>
      </div>
      <div class="mcard__foot">
        <p class="price"><b>${money0(m.dayRate)}</b> <span>/ day</span></p>
        ${open
          ? '<span class="btn btn--ghost btn--sm">Details</span>'
          : '<span class="chip chip--rust">Booked those dates</span>'}
      </div>
    </div>
  </a>`;
}

/* Weather is tied to the selected dates, never shown speculatively.
   Renders nothing before a date is picked, a short honest note when the
   trip is past the forecast horizon, and the actual rental days when
   it isn't. */
function weatherPanel(startISO, endISO) {
  if (!startISO) return '';
  const f = forecastFor(startISO, endISO || startISO);

  if (!f.days.length) {
    return `
    <div class="wx wx--note">
      <span class="eyebrow" style="color:var(--sage-deep)">Conditions</span>
      <p class="mt-s">Your dates are past the ${WEATHER.horizonDays}-day forecast, so we won't guess.
      <b>We'll text you the conditions two days before you ride</b> — and weather closures are always refunded in full.</p>
    </div>`;
  }

  return `
  <div class="panel wx">
    <div class="panel__hd">
      <span class="eyebrow" style="color:rgba(255,255,255,.7)">Your dates · ${esc(WEATHER.place)}</span>
      <span class="small" style="color:rgba(255,255,255,.6)">Updated 12 min ago</span>
    </div>
    <div class="wx__days" style="grid-template-columns:repeat(${Math.min(f.days.length, 5)},1fr)">
      ${f.days.map(d => `
        <div class="wx__day wx__day--in">
          <b>${esc(fmtDate(d.date, { weekday: 'short' })).toUpperCase()}</b>
          <i>${d.icon}</i>
          <span>${d.hi}°</span>
          <em>${d.lo}°</em>
          <small>💧 ${d.precipPct}%</small>
        </div>`).join('')}
    </div>
    <p class="wx__meta mt-s">${esc(WEATHER.detail)}</p>
    ${f.beyond > 0 ? `<p class="wx__meta">First ${f.days.length} of ${f.total} days shown — the rest are past the forecast.</p>` : ''}
  </div>`;
}

function stepper(current) {
  const labels = ['Trip', 'Rider', 'Waiver', 'Payment'];
  return `<div class="stepper">${labels.map((l, i) => {
    const n = i + 1;
    const cls = n < current ? 'stepper__i--done' : n === current ? 'stepper__i--now' : '';
    return `<div class="stepper__i ${cls}"><div class="stepper__bar"></div><span>${n}. ${l}</span></div>`;
  }).join('')}</div>`;
}

function summaryPanel(q, draft, opts) {
  opts = opts || {};
  return `
  <div class="panel summary">
    <div class="panel__hd"><span class="eyebrow">Your reservation</span>
      ${opts.editable ? '<a class="btn btn--quiet btn--sm" href="#/m/' + draft.machineId + '">Change</a>' : ''}
    </div>
    <div class="flexrow" style="gap:12px;align-items:flex-start">
      <div class="artbox" style="width:76px;aspect-ratio:16/10;border-radius:8px;flex:none">${artSVG(q.m.art, q.m.id)}</div>
      <div>
        <span class="mcard__brand">${esc(q.m.brand)}</span>
        <h3 style="font-family:var(--font-display);font-size:23px;line-height:1">${esc(q.m.name)}</h3>
        <p class="small">${esc(fmtRange(draft.start, draft.end))} · ${q.days} ${q.days === 1 ? 'day' : 'days'} · ${q.riders} ${q.riders === 1 ? 'rider' : 'riders'}</p>
      </div>
    </div>
    <hr class="hr">
    <div class="lines">
      <div class="lines__row"><span>${money0(q.m.dayRate)} × ${q.days} ${q.days === 1 ? 'day' : 'days'}</span><span>${money(q.base)}</span></div>
      ${q.discount ? `<div class="lines__row lines__row--credit"><span>3+ day discount (10%)</span><span>−${money(q.discount)}</span></div>` : ''}
      ${q.addonLines.map(l => `<div class="lines__row"><span>${esc(l.label)}</span><span>${money(l.amount)}</span></div>`).join('')}
      ${q.insurance ? `<div class="lines__row"><span>Damage waiver</span><span>${money(q.insurance)}</span></div>` : ''}
      <div class="lines__row lines__row--muted"><span>Sales tax (${(q.taxBps/100).toFixed(2)}%)</span><span>${money(q.tax)}</span></div>
    </div>
    <hr class="hr">
    <div class="lines__total"><span>Due today</span><b>${money(q.total)}</b></div>
    <p class="deposit-note mt-m"><b>${money0(q.deposit)} refundable hold</b> is placed on your card at pickup and released within 5 business days of an undamaged return. It is not a charge.</p>
  </div>`;
}

/* ============================================================
   HOME
   ============================================================ */
function viewHome() {
  const s = store.search;
  const featured = MACHINES.filter(m => m.status === 'available').slice(0, 3);

  app.innerHTML = `
  <section class="hero">
    <div class="wrap hero__in">
      <div>
        <p class="eyebrow hero__kicker">Midway · Wasatch back · 2M acres</p>
        <h1 class="d1 hero__title">PICK YOUR MACHINE.<br><em>WE'LL HANDLE THE REST.</em></h1>
        <p class="lede hero__sub">Real-time availability on every rig in the yard. Sign the waiver on your phone, pay once, and show up ready to ride.</p>
        <div class="hero__stats">
          <div class="hero__stat"><b>9</b><span>Machines in fleet</span></div>
          <div class="hero__stat"><b>2 min</b><span>Average booking</span></div>
          <div class="hero__stat"><b>7a–8p</b><span>Pickup daily</span></div>
        </div>
      </div>
      <div class="hero__art" style="padding-bottom:34px">
        <div class="modeswitch" role="group" aria-label="How would you like to start?">
          <button type="button" data-mode="date"    aria-pressed="${s.mode === 'date'}">Start with dates</button>
          <button type="button" data-mode="machine" aria-pressed="${s.mode === 'machine'}">Start with a machine</button>
        </div>
        <div id="entry"></div>
      </div>
    </div>
  </section>

  <div class="wrap page">
    <div class="sec__hd">
      <div>
        <p class="eyebrow">Top rentals</p>
        <h2 class="d2">MOST POPULAR</h2>
      </div>
      <a class="btn btn--ghost btn--sm" href="#/browse">See all 9</a>
    </div>
    <div class="grid">${featured.map(m => machineCard(m)).join('')}</div>

    <div class="sec">
      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(240px,1fr))">
        ${[
          ['📅', 'No double-booking, ever', 'Availability is live off the yard. If the calendar says open, the machine is sitting there with your name on it.'],
          ['✍️', 'Waiver before payment', 'Everyone signs on their phone before a card is touched. Nobody shows up to a clipboard.'],
          ['💬', 'Managed by text', 'Cancel, reschedule, or add a day by replying to your confirmation. No app, no password.']
        ].map(([i, t, b]) => `
          <div class="card card--pad">
            <div style="font-size:26px">${i}</div>
            <h3 class="d3 mt-s">${t}</h3>
            <p class="lede mt-s" style="font-size:16px">${b}</p>
          </div>`).join('')}
      </div>
    </div>
  </div>`;

  $$('.modeswitch button').forEach(b => b.addEventListener('click', () => {
    store.search.mode = b.dataset.mode; save(); renderEntry();
  }));
  renderEntry();
}

function renderEntry() {
  const s = store.search;
  const host = $('#entry');
  if (!host) return;

  // the toggle lives outside #entry, so it has to be re-synced here or the
  // pill never moves off "dates" even though the form below it swapped
  $$('.modeswitch button').forEach(b =>
    b.setAttribute('aria-pressed', String(b.dataset.mode === s.mode)));

  if (s.mode === 'date') {
    host.innerHTML = `
      <form class="searchbar" id="dateForm">
        <div class="searchbar__cell">
          <label for="f-start">Pickup</label>
          <input type="date" id="f-start" min="${isoOffset(0)}" value="${s.start || isoOffset(2)}" required>
        </div>
        <div class="searchbar__cell">
          <label for="f-end">Return</label>
          <input type="date" id="f-end" min="${isoOffset(0)}" value="${s.end || isoOffset(3)}" required>
        </div>
        <div class="searchbar__cell">
          <label for="f-riders">Riders</label>
          <select id="f-riders">
            ${[1,2,3,4,5,6,8,10].map(n => `<option value="${n}" ${n === +s.riders ? 'selected' : ''}>${n} rider${n > 1 ? 's' : ''}</option>`).join('')}
          </select>
        </div>
        <button class="btn btn--amber" type="submit">See what's open</button>
      </form>
      <p class="small mt-s" style="color:rgba(255,255,255,.7)">Availability updates the moment a machine is returned or pulled for service.</p>`;

    $('#dateForm').addEventListener('submit', e => {
      e.preventDefault();
      const start = $('#f-start').value, end = $('#f-end').value;
      if (!start || !end) return toast('Pick both dates first');
      if (fromISO(end) < fromISO(start)) return toast('Return date is before pickup');
      Object.assign(store.search, { start, end, riders: +$('#f-riders').value });
      save();
      go('/browse?start=' + start + '&end=' + end);
    });
  } else {
    host.innerHTML = `
      <div class="searchbar" style="grid-template-columns:1fr auto">
        <div class="searchbar__cell">
          <label for="f-cat">What do you want to ride?</label>
          <select id="f-cat">
            ${CATEGORIES.map(c => `<option value="${c.id}">${c.label}</option>`).join('')}
          </select>
        </div>
        <button class="btn btn--amber" id="catGo" type="button">Browse the fleet</button>
      </div>
      <p class="small mt-s" style="color:rgba(255,255,255,.7)">Pick the rig first, then choose from its open dates.</p>`;
    $('#catGo').addEventListener('click', () => go('/browse?cat=' + $('#f-cat').value));
  }
}

/* ============================================================
   BROWSE
   ============================================================ */
function viewBrowse(r) {
  const cat = r.query.cat || 'all';
  const start = r.query.start || '';
  const end = r.query.end || '';
  const dated = !!(start && end);
  const list = MACHINES.filter(m => cat === 'all' || m.cat === cat);
  const open = dated ? list.filter(m => isRangeOpen(m.id, start, end)) : list;
  const closed = dated ? list.filter(m => !isRangeOpen(m.id, start, end)) : [];

  app.innerHTML = `
  <div class="wrap page">
    <div class="page__hd">
      <p class="eyebrow">${dated ? 'Available ' + esc(fmtRange(start, end)) : 'The fleet'}</p>
      <h1 class="d2">${dated ? open.length + ' MACHINE' + (open.length === 1 ? '' : 'S') + ' OPEN' : 'BROWSE EVERYTHING'}</h1>
      ${dated ? `<p class="lede mt-s">Prices shown are per day. ${eachDay(start, end).length >= 3 ? 'Your dates qualify for the 10% multi-day discount.' : ''}</p>` : ''}
    </div>

    <div class="filters mt-m" role="group" aria-label="Filter by type">
      ${CATEGORIES.map(c => `<button type="button" data-cat="${c.id}" aria-pressed="${c.id === cat}">${c.label}</button>`).join('')}
    </div>

    ${dated ? `
      <div class="card card--pad mt-m spread" style="flex-wrap:wrap">
        <div>
          <span class="eyebrow">Your dates</span>
          <p style="font-weight:600">${esc(fmtRange(start, end))} · ${eachDay(start, end).length} days</p>
        </div>
        <a class="btn btn--ghost btn--sm" href="#/">Change dates</a>
      </div>` : ''}

    <div class="grid mt-l">${open.map(m => machineCard(m, dated ? { start, end } : null)).join('')}</div>

    ${open.length === 0 ? `
      <div class="empty">
        <div class="empty__icon">🏔️</div>
        <h3 class="d3">Nothing open in that window</h3>
        <p class="lede mt-s">Try shifting a day either direction — midweek almost always has room.</p>
        <a class="btn btn--ghost mt-m" href="#/">Pick new dates</a>
      </div>` : ''}

    ${closed.length ? `
      <div class="sec">
        <p class="eyebrow">Booked for your dates</p>
        <h2 class="d3 mt-s">Open on other days</h2>
        <div class="grid mt-m">${closed.map(m => machineCard(m)).join('')}</div>
      </div>` : ''}
  </div>`;

  $$('.filters button').forEach(b => b.addEventListener('click', () => {
    const q = ['cat=' + b.dataset.cat];
    if (dated) q.push('start=' + start, 'end=' + end);
    go('/browse?' + q.join('&'));
  }));
}

/* ============================================================
   MACHINE DETAIL + CALENDAR
   ============================================================ */
function viewMachine(r) {
  const m = machine(r.rest[0]);
  if (!m) return viewNotFound();

  const sel = {
    start: r.query.start && isRangeOpen(m.id, r.query.start, r.query.end || r.query.start) ? r.query.start : null,
    end: r.query.end && isRangeOpen(m.id, r.query.start, r.query.end) ? r.query.end : null
  };
  let cursor = new Date();
  cursor.setDate(1);

  app.innerHTML = `
  <div class="wrap page">
    <a class="btn btn--quiet btn--sm" href="#/browse" style="margin-left:-8px">← Back to fleet</a>
    <div class="checkout mt-m">
      <div>
        <div class="card" style="overflow:hidden">
          <div class="artbox" style="aspect-ratio:16/7;max-height:300px">${artSVG(m.art, m.id)}</div>
          <div class="card--pad">
            <span class="mcard__brand">${esc(m.brand)}</span>
            <h1 class="d2" style="margin:4px 0 8px">${esc(m.name).toUpperCase()}</h1>
            <div class="flexrow">
              <span class="chip chip--sand">${esc(m.catLabel)}</span>
              <span class="chip chip--ghost">${m.seats} ${m.seats === 1 ? 'seat' : 'seats'}</span>
              <span class="chip">In the yard</span>
            </div>
            <p class="lede mt-m">${esc(m.blurb)}</p>
            <dl class="speclist mt-m">
              ${Object.entries(m.specs).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}
            </dl>
          </div>
        </div>

        <div class="panel mt-l scroll-anchor" id="calPanel" tabindex="-1">
          <div class="panel__hd">
            <div>
              <span class="eyebrow">Live availability</span>
              <h2 class="d3">PICK YOUR DAYS</h2>
            </div>
          </div>
          <div id="cal"></div>
          <div class="cal__legend">
            <span><i style="background:var(--white);border:1px solid var(--line)"></i> Open</span>
            <span><i style="background:var(--sage-dark)"></i> Your dates</span>
            <span><i style="background:#F4F1E8"></i> Booked</span>
            <span><i style="background:var(--rust-tint)"></i> Maintenance hold</span>
          </div>
        </div>

        <div class="panel mt-l">
          <span class="eyebrow">Included with every rental</span>
          <div class="stack--sm mt-s">
            ${['Trailer and tie-downs', 'Route map and current trail closures', 'Pre-ride walkthrough (about 10 minutes)', 'Roadside recovery inside our service area']
              .map(x => `<p>✓ ${x}</p>`).join('')}
          </div>
        </div>
      </div>

      <div class="rail">
        <div class="panel">
          <p class="price"><b>${money0(m.dayRate)}</b> <span>/ day</span></p>
          <p class="small">Half day ${money0(m.halfRate)} · ${money0(m.deposit)} refundable hold</p>
          <hr class="hr">
          <div id="selBox"></div>
          <button class="btn btn--amber btn--block btn--lg mt-m" id="startBook">Pick your dates</button>
          <p class="small mt-s" style="text-align:center">No charge until step 4. Waiver first.</p>
        </div>
        <div id="wxSlot"></div>
      </div>
    </div>
  </div>`;

  renderCal();
  renderSel();

  function renderCal() {
    const host = $('#cal');
    const now = new Date(); now.setDate(1); now.setHours(0, 0, 0, 0);
    const atStart = cursor <= now;
    host.innerHTML = '<div class="cal__months">' +
      monthHTML(cursor, m, sel, { nav: true, back: !atStart }) +
      monthHTML(addMonth(cursor, 1), m, sel, { nav: false }) + '</div>';
    $$('#cal .cal__nav button').forEach(b => b.addEventListener('click', () => {
      cursor = addMonth(cursor, +b.dataset.step);
      renderCal();
    }));
    $$('#cal .cal__cell--open').forEach(c => c.addEventListener('click', () => {
      const iso = c.dataset.iso;
      if (!sel.start || sel.end || fromISO(iso) < fromISO(sel.start)) {
        sel.start = iso; sel.end = null;
      } else if (isRangeOpen(m.id, sel.start, iso)) {
        sel.end = iso;
      } else {
        toast('Something is booked in between — pick a shorter stretch');
        sel.start = iso; sel.end = null;
      }
      renderCal(); renderSel();
    }));
  }

  function renderSel() {
    const box = $('#selBox');
    const btn = $('#startBook');
    $('#wxSlot').innerHTML = weatherPanel(sel.start, sel.end || sel.start);

    if (!sel.start) {
      box.innerHTML = '<p class="small">Tap a start day on the calendar. Tap again to set your return.</p>';
      // stays enabled — it jumps to the calendar instead of doing nothing
      btn.textContent = 'Pick your dates ↓';
      return;
    }
    const end = sel.end || sel.start;
    const days = eachDay(sel.start, end).length;
    const est = m.dayRate * days * (days >= 3 ? 0.9 : 1);
    box.innerHTML = `
      <div class="lines">
        <div class="lines__row"><span>Pickup</span><span>${esc(fmtDate(sel.start))} · 8:00a</span></div>
        <div class="lines__row"><span>Return</span><span>${esc(fmtDate(end))} · 6:00p</span></div>
        <div class="lines__row"><span>${days} ${days === 1 ? 'day' : 'days'}</span><span>${money0(est)}</span></div>
      </div>
      ${!sel.end ? '<p class="small mt-s">Same-day return. Tap a later day to extend.</p>' : ''}`;
    btn.textContent = 'Continue →';
  }

  $('#startBook').addEventListener('click', () => {
    if (!sel.start) {
      // no dates yet: take them to the calendar rather than dead-ending
      const panel = $('#calPanel');
      panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      panel.focus({ preventScroll: true });   // also the feedback for keyboard/SR users
      panel.classList.remove('panel--flash');
      void panel.offsetWidth;                 // restart the animation
      panel.classList.add('panel--flash');    // covers "already in view", where nothing moves
      return;
    }
    store.draft = {
      machineId: m.id,
      start: sel.start,
      end: sel.end || sel.start,
      riders: Math.min(+store.search.riders || 1, m.seats * (m.cat === 'atv' ? 4 : 1)) || 1,
      addons: [],
      insurance: true,
      signature: null,
      name: store.session.name, phone: store.session.phone, email: store.session.email
    };
    save();
    go('/book/1');
  });
}

function addMonth(d, n) { const x = new Date(d); x.setDate(1); x.setMonth(x.getMonth() + n); return x; }

function monthHTML(monthDate, m, sel, opts) {
  opts = opts || {};
  const y = monthDate.getFullYear(), mo = monthDate.getMonth();
  const first = new Date(y, mo, 1);
  const pad = first.getDay();
  const total = new Date(y, mo + 1, 0).getDate();
  const today = toISO(new Date());

  let cells = '';
  for (let i = 0; i < pad; i++) cells += '<div class="cal__cell cal__cell--pad"></div>';
  for (let d = 1; d <= total; d++) {
    const iso = toISO(new Date(y, mo, d));
    const past = iso < today;
    const st = past ? 'past' : dayStatus(m.id, iso);
    let cls = 'cal__cell';
    let disabled = true;
    if (past) cls += ' cal__cell--past';
    else if (st === 'booked') cls += ' cal__cell--booked';
    else if (st === 'hold') cls += ' cal__cell--hold';
    else { cls += ' cal__cell--open'; disabled = false; }

    if (!past && sel.start) {
      const end = sel.end || sel.start;
      if (iso === sel.start || iso === sel.end) cls += ' cal__cell--sel';
      else if (iso > sel.start && iso < end) cls += ' cal__cell--range';
    }
    const title = past ? 'Past' : st === 'booked' ? 'Already booked' : st === 'hold' ? 'Held for maintenance' : 'Open';
    cells += `<button type="button" class="${cls}" data-iso="${iso}" ${disabled ? 'disabled' : ''} title="${title}"><span>${d}</span></button>`;
  }

  return `
  <div>
    <div class="cal__hd">
      <div class="cal__month">${monthDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }).toUpperCase()}</div>
      ${opts.nav ? `<div class="cal__nav">
        <button type="button" data-step="-1" aria-label="Previous month" ${opts.back ? '' : 'disabled'}>‹</button>
        <button type="button" data-step="1" aria-label="Next month">›</button>
      </div>` : ''}
    </div>
    <div class="cal__dow">${['S','M','T','W','T','F','S'].map(d => `<span>${d}</span>`).join('')}</div>
    <div class="cal__grid">${cells}</div>
  </div>`;
}

/* ============================================================
   CHECKOUT — 4 steps, waiver gated ahead of payment (PRD §3)
   ============================================================ */
function viewBook(r) {
  const step = Math.min(4, Math.max(1, parseInt(r.rest[0] || '1', 10)));
  const draft = store.draft;
  if (!draft || !machine(draft.machineId)) {
    app.innerHTML = `<div class="wrap page"><div class="empty">
      <div class="empty__icon">🧭</div><h2 class="d3">No reservation in progress</h2>
      <p class="lede mt-s">Pick a machine to get started.</p>
      <a class="btn btn--amber mt-m" href="#/browse">Browse the fleet</a></div></div>`;
    return;
  }
  // can't skip ahead
  if (step >= 3 && !(draft.name && draft.phone && draft.email)) return go('/book/2');
  if (step === 4 && !draft.signature) return go('/book/3');

  const q = quote(draft);
  const bodies = { 1: stepTrip, 2: stepRider, 3: stepWaiver, 4: stepPay };

  app.innerHTML = `
  <div class="wrap page">
    ${stepper(step)}
    <div class="checkout">
      <div id="stepBody"></div>
      ${summaryPanel(q, draft, { editable: step === 1 })}
    </div>
  </div>`;

  bodies[step](draft, q);
}

/* — Step 1 · Trip ——————————————————————————————— */
function stepTrip(draft, q) {
  const m = q.m;
  const maxRiders = m.cat === 'atv' ? 8 : m.seats;
  $('#stepBody').innerHTML = `
    <div class="panel">
      <span class="eyebrow">Step 1 of 4</span>
      <h1 class="d2 mt-s">CONFIRM YOUR TRIP</h1>
      <p class="lede mt-s">Pickup at 700 N Homestead Dr. Machines go out at 8:00a and come back by 6:00p on your return day.</p>

      <hr class="hr">
      <div class="row2">
        <div class="field">
          <label for="t-start">Pickup day</label>
          <input class="input" type="date" id="t-start" value="${draft.start}" min="${isoOffset(0)}">
        </div>
        <div class="field">
          <label for="t-end">Return day</label>
          <input class="input" type="date" id="t-end" value="${draft.end}" min="${draft.start}">
        </div>
      </div>
      <div class="field">
        <label for="t-riders">How many riders</label>
        <select class="select" id="t-riders">
          ${Array.from({ length: maxRiders }, (_, i) => i + 1).map(n =>
            `<option value="${n}" ${n === draft.riders ? 'selected' : ''}>${n} rider${n > 1 ? 's' : ''}</option>`).join('')}
        </select>
        <p class="field__hint">${esc(m.name)} seats ${m.seats}. Add another machine after checkout if your group is bigger.</p>
      </div>
    </div>

    <div class="panel mt-l">
      <span class="eyebrow">Add-ons</span>
      <h2 class="d3 mt-s">ANYTHING ELSE?</h2>
      <div class="mt-m">
        ${ADDONS.map(a => {
          const on = draft.addons.includes(a.id);
          return `
          <label class="check ${on ? 'check--on' : ''}" data-addon="${a.id}">
            <input type="checkbox" ${on ? 'checked' : ''}>
            <span style="flex:1">
              <b>${esc(a.label)}</b>
              <p>${esc(a.note)}</p>
            </span>
            <span style="font-weight:700;white-space:nowrap">${money0(a.price)}<span class="small"> /${esc(a.per)}</span></span>
          </label>`;
        }).join('')}
      </div>
      <hr class="hr">
      <label class="check ${draft.insurance ? 'check--on' : ''}" id="insBox">
        <input type="checkbox" ${draft.insurance ? 'checked' : ''}>
        <span style="flex:1">
          <b>Damage waiver — recommended</b>
          <p>Caps your out-of-pocket at ${money0(500)} instead of the full ${money0(q.m.deposit)} hold. Covers rollover, body panels, and windshield.</p>
        </span>
        <span style="font-weight:700;white-space:nowrap">${money0(m.insurance)}<span class="small"> /day</span></span>
      </label>
    </div>

    <div class="actionbar">
      <div class="actionbar__in">
        <div class="actionbar__price"><b id="abTotal">${money(q.total)}</b><span>Due today</span></div>
        <a class="btn btn--amber btn--lg" href="#/book/2">Continue to rider info</a>
      </div>
    </div>`;

  const refresh = () => { save(); viewBook({ rest: ['1'], query: {} }); };

  $('#t-start').addEventListener('change', e => {
    const v = e.target.value;
    if (!isRangeOpen(draft.machineId, v, draft.end < v ? v : draft.end)) {
      toast('That stretch is not fully open — check the calendar');
      e.target.value = draft.start; return;
    }
    draft.start = v;
    if (draft.end < v) draft.end = v;
    refresh();
  });
  $('#t-end').addEventListener('change', e => {
    const v = e.target.value;
    if (!isRangeOpen(draft.machineId, draft.start, v)) {
      toast('Something is booked in that window');
      e.target.value = draft.end; return;
    }
    draft.end = v; refresh();
  });
  $('#t-riders').addEventListener('change', e => { draft.riders = +e.target.value; refresh(); });

  $$('[data-addon]').forEach(el => el.addEventListener('change', () => {
    const id = el.dataset.addon;
    const i = draft.addons.indexOf(id);
    if (i > -1) draft.addons.splice(i, 1); else draft.addons.push(id);
    refresh();
  }));
  $('#insBox').addEventListener('change', () => { draft.insurance = !draft.insurance; refresh(); });
}

/* — Step 2 · Rider (phone is the account, PRD §4) ————————— */
function stepRider(draft, q) {
  const verified = store.session.verified && store.session.phone === draft.phone;
  $('#stepBody').innerHTML = `
    <div class="panel">
      <span class="eyebrow">Step 2 of 4</span>
      <h1 class="d2 mt-s">WHO'S RIDING?</h1>
      <p class="lede mt-s">Your phone number is your account — no password to make or forget. We text your confirmation and you can manage the booking by replying to it.</p>
      <hr class="hr">
      <form id="riderForm" novalidate>
        <div class="field">
          <label for="r-name">Name on the reservation</label>
          <input class="input" id="r-name" type="text" autocomplete="name" placeholder="Jacob Bingham" value="${esc(draft.name)}">
          <p class="field__err sr" id="e-name">Enter the name of the person picking up</p>
        </div>
        <div class="field">
          <label for="r-phone">Mobile number</label>
          <input class="input" id="r-phone" type="tel" inputmode="numeric" autocomplete="tel" placeholder="(435) 555-0142" value="${esc(fmtPhone(draft.phone))}">
          <p class="field__hint">Used to reach you about this rental — we'll call or text about pickup,
          returns, or weather. No marketing, and you can opt out any time by replying STOP.</p>
          <p class="field__err sr" id="e-phone">Enter a 10-digit mobile number</p>
        </div>
        <div class="field">
          <label for="r-email">Email for the receipt</label>
          <input class="input" id="r-email" type="email" autocomplete="email" placeholder="you@email.com" value="${esc(draft.email)}">
          <p class="field__err sr" id="e-email">Enter a valid email</p>
        </div>

        <div id="otpZone">
          ${verified ? `<p class="chip">✓ ${esc(fmtPhone(draft.phone))} verified</p>` : ''}
        </div>

        <div class="actionbar">
          <div class="actionbar__in">
            <a class="btn btn--ghost" href="#/book/1">← Back</a>
            <div class="actionbar__price" style="margin-left:auto"><b>${money(q.total)}</b><span>Due today</span></div>
            <button class="btn btn--amber btn--lg" type="submit" id="riderNext">${verified ? 'Continue to waiver' : 'Text me a code'}</button>
          </div>
        </div>
      </form>
    </div>`;

  const phoneEl = $('#r-phone');
  phoneEl.addEventListener('input', () => {
    phoneEl.value = fmtPhone(phoneEl.value);
    // editing the number invalidates a code already sent
    if ($('#otp')) {
      $('#otpZone').innerHTML = '';
      const b = $('#riderNext');
      b.disabled = false;
      b.textContent = 'Text me a code';
    }
  });

  $('#riderForm').addEventListener('submit', e => {
    e.preventDefault();
    const name = $('#r-name').value.trim();
    const phone = $('#r-phone').value.replace(/\D/g, '');
    const email = $('#r-email').value.trim();
    let ok = true;
    const flag = (id, bad) => {
      $('#e-' + id).classList.toggle('sr', !bad);
      $('#r-' + id).classList.toggle('input--err', bad);
      if (bad) ok = false;
    };
    flag('name', name.length < 2);
    flag('phone', phone.length !== 10);
    flag('email', !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email));
    if (!ok) return toast('Check the highlighted fields');

    Object.assign(draft, { name, phone, email });
    save();

    if (store.session.verified && store.session.phone === phone) {
      Object.assign(store.session, { name, email }); save();
      return go('/book/3');
    }
    renderOtp(phone, () => {
      Object.assign(store.session, { phone, verified: true, name, email });
      save(); go('/book/3');
    });
  });
}

/* Reusable 6-digit OTP block. POST /api/auth/start → /api/auth/verify */
function renderOtp(phone, onDone) {
  const zone = $('#otpZone');
  const submitBtn = $('#riderNext');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Waiting for your code…'; }
  zone.innerHTML = `
    <div class="card card--pad mt-m" style="background:var(--sage-tint);border-color:var(--sage)">
      <span class="eyebrow">Verify your number</span>
      <h3 class="d3 mt-s">CODE SENT TO ${esc(fmtPhone(phone))}</h3>
      <p class="small">Enter the 6 digits we just texted you.</p>
      <div class="otp mt-m" id="otp">
        ${Array.from({ length: 6 }).map((_, i) =>
          `<input type="text" inputmode="numeric" maxlength="1" aria-label="Digit ${i + 1}">`).join('')}
      </div>
      <p class="field__hint mt-s">Prototype build — any 6 digits will verify. <button type="button" class="btn btn--quiet btn--sm" id="resend">Resend code</button></p>
    </div>`;
  const inputs = $$('#otp input');
  inputs[0].focus();
  inputs.forEach((inp, i) => {
    inp.addEventListener('input', () => {
      inp.value = inp.value.replace(/\D/g, '');
      if (inp.value && i < 5) inputs[i + 1].focus();
      if (inputs.every(x => x.value)) setTimeout(() => { toast('Number verified'); onDone(); }, 260);
    });
    inp.addEventListener('keydown', e => {
      if (e.key === 'Backspace' && !inp.value && i > 0) inputs[i - 1].focus();
    });
    inp.addEventListener('paste', e => {
      const d = (e.clipboardData.getData('text') || '').replace(/\D/g, '').slice(0, 6);
      if (!d) return;
      e.preventDefault();
      d.split('').forEach((ch, j) => { if (inputs[j]) inputs[j].value = ch; });
      if (d.length === 6) setTimeout(() => { toast('Number verified'); onDone(); }, 260);
    });
  });
  $('#resend').addEventListener('click', () => toast('New code sent'));
  zone.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/* — Step 3 · Waiver, signed before any card is touched ————— */
function stepWaiver(draft, q) {
  $('#stepBody').innerHTML = `
    <div class="panel">
      <span class="eyebrow">Step 3 of 4</span>
      <h1 class="d2 mt-s">SIGN THE WAIVER</h1>
      <p class="lede mt-s">Required before payment — we never take a card against an unsigned rental. ${esc(draft.name.split(' ')[0])} signs on behalf of all ${q.riders} rider${q.riders === 1 ? '' : 's'}.</p>

      <div class="waiver__doc mt-m" id="waiverDoc" tabindex="0">
        ${WAIVER.map(([h, b]) => `<h5>${esc(h)}</h5><p>${esc(b)}</p>`).join('')}
      </div>
      <p class="field__hint mt-s" id="scrollNote">Scroll to the bottom to enable signing.</p>

      <hr class="hr">
      <div class="field">
        <label for="w-legal">Type your full legal name</label>
        <input class="input" id="w-legal" type="text" placeholder="${esc(draft.name)}" value="${esc(draft.name)}" disabled>
      </div>
      <label class="field"><span>Sign with your finger or mouse</span></label>
      <div class="sig" id="sigWrap">
        <canvas id="sigPad" aria-label="Signature area"></canvas>
        <div class="sig__line"></div>
        <div class="sig__hint" id="sigHint">Sign here</div>
      </div>
      <div class="flexrow mt-s">
        <button class="btn btn--quiet btn--sm" id="sigClear" type="button">Clear</button>
        <span class="small" id="sigStamp"></span>
      </div>

      <label class="check mt-m" id="agreeBox">
        <input type="checkbox" id="agree" disabled>
        <span><b>I have read and agree to the rental agreement above.</b>
        <p>Signed electronically on ${esc(fmtDate(isoOffset(0), { month: 'long', day: 'numeric', year: 'numeric' }))}.</p></span>
      </label>

      <div class="actionbar">
        <div class="actionbar__in">
          <a class="btn btn--ghost" href="#/book/2">← Back</a>
          <div class="actionbar__price" style="margin-left:auto"><b>${money(q.total)}</b><span>Due today</span></div>
          <button class="btn btn--amber btn--lg" id="toPay" disabled>Continue to payment</button>
        </div>
      </div>
    </div>`;

  /* gate 1: read to the bottom */
  const doc = $('#waiverDoc');
  let read = false;
  const checkRead = () => {
    if (read) return;
    if (doc.scrollTop + doc.clientHeight >= doc.scrollHeight - 12) {
      read = true;
      $('#scrollNote').textContent = '✓ Agreement read in full.';
      $('#w-legal').disabled = false;
      $('#agree').disabled = false;
    }
  };
  doc.addEventListener('scroll', checkRead);
  setTimeout(checkRead, 0); // short viewports

  /* gate 2: an actual signature */
  const pad = signaturePad($('#sigPad'), () => {
    $('#sigWrap').classList.add('sig--signed');
    $('#sigHint').style.display = 'none';
    $('#sigStamp').textContent = 'Captured ' + new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    gate();
  });
  $('#sigClear').addEventListener('click', () => {
    pad.clear();
    $('#sigWrap').classList.remove('sig--signed');
    $('#sigHint').style.display = '';
    $('#sigStamp').textContent = '';
    gate();
  });

  $('#agree').addEventListener('change', () => {
    $('#agreeBox').classList.toggle('check--on', $('#agree').checked);
    gate();
  });

  function gate() {
    $('#toPay').disabled = !(read && pad.hasInk() && $('#agree').checked);
  }

  $('#toPay').addEventListener('click', () => {
    draft.signature = pad.toDataURL();
    draft.signedAt = new Date().toISOString();
    save();
    go('/book/4');
  });
}

function signaturePad(canvas, onInk) {
  const ctx = canvas.getContext('2d');
  let drawing = false, inked = false;

  function size() {
    const r = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const data = inked ? canvas.toDataURL() : null;
    canvas.width = r.width * dpr;
    canvas.height = r.height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#1F2933';
    if (data) { const img = new Image(); img.onload = () => ctx.drawImage(img, 0, 0, r.width, r.height); img.src = data; }
  }
  size();
  window.addEventListener('resize', size);

  const pt = e => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  canvas.addEventListener('pointerdown', e => {
    drawing = true;
    canvas.setPointerCapture(e.pointerId);
    const p = pt(e);
    ctx.beginPath(); ctx.moveTo(p.x, p.y);
    e.preventDefault();
  });
  canvas.addEventListener('pointermove', e => {
    if (!drawing) return;
    const p = pt(e);
    ctx.lineTo(p.x, p.y); ctx.stroke();
    if (!inked) { inked = true; onInk && onInk(); }
    e.preventDefault();
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev =>
    canvas.addEventListener(ev, () => { drawing = false; }));

  return {
    hasInk: () => inked,
    clear() { ctx.clearRect(0, 0, canvas.width, canvas.height); inked = false; },
    toDataURL: () => canvas.toDataURL('image/png')
  };
}

/* — Step 4 · Payment ——————————————————————————————— */
function stepPay(draft, q) {
  $('#stepBody').innerHTML = `
    <div class="panel">
      <span class="eyebrow">Step 4 of 4</span>
      <h1 class="d2 mt-s">PAYMENT</h1>
      <div class="sms mt-m">
        ✓ Waiver signed by <b>${esc(draft.name)}</b> at ${esc(new Date(draft.signedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }))}. A copy goes out with your confirmation text.
      </div>

      <hr class="hr">
      <div class="lines">
        <div class="lines__row"><span>${esc(q.m.name)} · ${q.days} ${q.days === 1 ? 'day' : 'days'}</span><span>${money(q.base)}</span></div>
        ${q.discount ? `<div class="lines__row lines__row--credit"><span>Multi-day discount</span><span>−${money(q.discount)}</span></div>` : ''}
        ${q.addonLines.map(l => `<div class="lines__row"><span>${esc(l.label)}</span><span>${money(l.amount)}</span></div>`).join('')}
        ${q.insurance ? `<div class="lines__row"><span>Damage waiver · ${q.days} × ${money0(q.m.insurance)}</span><span>${money(q.insurance)}</span></div>` : ''}
        <div class="lines__row"><span>Subtotal</span><span>${money(q.subtotal)}</span></div>
        <div class="lines__row lines__row--muted"><span>Sales tax</span><span>${money(q.tax)}</span></div>
      </div>
      <hr class="hr">
      <div class="lines__total"><span>Charged today</span><b>${money(q.total)}</b></div>
      <p class="deposit-note mt-m">Plus a <b>${money0(q.deposit)} authorization hold</b> at pickup — held, not charged, released within 5 business days.</p>

      <hr class="hr">
      <form id="payForm" novalidate>
        <div class="field">
          <label for="p-num">Card number</label>
          <input class="input" id="p-num" inputmode="numeric" autocomplete="cc-number" placeholder="0000 0000 0000 0000">
        </div>
        <div class="row2">
          <div class="field">
            <label for="p-exp">Expires</label>
            <input class="input" id="p-exp" inputmode="numeric" autocomplete="cc-exp" placeholder="MM / YY">
          </div>
          <div class="field">
            <label for="p-cvc">Security code</label>
            <input class="input" id="p-cvc" inputmode="numeric" autocomplete="cc-csc" placeholder="123">
          </div>
        </div>
        <div class="field">
          <label for="p-zip">Billing ZIP</label>
          <input class="input" id="p-zip" inputmode="numeric" autocomplete="postal-code" placeholder="84049" style="max-width:180px">
        </div>
        <p class="field__hint">🔒 Prototype only — this form is not wired to a processor and no card is stored or charged. Live build hands off to Stripe Elements so card data never touches our server.</p>

        <div class="actionbar">
          <div class="actionbar__in">
            <a class="btn btn--ghost" href="#/book/3">← Back</a>
            <div class="actionbar__price" style="margin-left:auto"><b>${money(q.total)}</b><span>Charged today</span></div>
            <button class="btn btn--amber btn--lg" type="submit" id="payBtn">Confirm & pay ${money(q.total)}</button>
          </div>
        </div>
      </form>
    </div>`;

  $('#payForm').addEventListener('submit', e => {
    e.preventDefault();
    const btn = $('#payBtn');
    btn.disabled = true;
    btn.textContent = 'Reserving your machine…';

    // The server re-prices from the database and refuses if our number
    // disagrees, so a total edited in devtools cannot become a booking.
    fetch(window.TALUS_CONFIG.url + '/functions/v1/create-booking', {
      method: 'POST',
      headers: {
        apikey: window.TALUS_CONFIG.key,
        Authorization: 'Bearer ' + window.TALUS_CONFIG.key,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        tenant_slug: TENANT_SLUG,
        machine_code: draft.machineId,
        start: draft.start,
        end: draft.end,
        riders: draft.riders,
        addons: draft.addons,
        insurance: draft.insurance,
        name: draft.name,
        phone: draft.phone,
        email: draft.email,
        signature: draft.signature,
        waiver_version: 'v1-2026-08',
        client_total_cents: Math.round(q.total * 100)
      })
    })
      .then(r => r.json().then(body => ({ ok: r.ok, body })))
      .then(({ ok, body }) => {
        if (!ok) throw body;

        store.bookings.unshift({
          code: body.code,
          machineId: draft.machineId,
          start: draft.start, end: draft.end,
          riders: draft.riders, addons: draft.addons.slice(),
          insurance: draft.insurance,
          total: body.totals.total_cents / 100,
          status: 'confirmed', paid: true,
          name: draft.name, phone: draft.phone, email: draft.email
        });
        store.lastCode = body.code;
        store.draft = null;
        Object.assign(store.session, { phone: draft.phone, name: draft.name, email: draft.email, verified: true });
        save();
        return refreshAvailability().catch(() => {}).then(() => go('/done'));
      })
      .catch(err => {
        btn.disabled = false;
        btn.textContent = 'Confirm & pay ' + money(q.total);

        // Postgres refused an overlap — someone took these dates while
        // this customer was filling in the form.
        if (err && err.error === 'dates_taken') {
          toast('Those dates were just taken — pick again');
          refreshAvailability().then(() => go('/m/' + draft.machineId));
          return;
        }
        if (err && err.error === 'price_mismatch') {
          toast('Price changed — reloading the current rate');
          refreshAvailability().then(() => viewBook({ rest: ['1'], query: {} }));
          return;
        }
        console.error('[talus] booking failed', err);
        toast((err && err.message) || 'Could not complete the booking. Please call us.');
      });
  });
}

/* ============================================================
   CONFIRMATION
   ============================================================ */
function viewDone() {
  const b = store.bookings.find(x => x.code === store.lastCode);
  if (!b) return go('/');
  const m = machine(b.machineId);

  app.innerHTML = `
  <div class="wrap page" style="max-width:680px">
    <div class="panel" style="text-align:center">
      <div class="confirm__seal">✓</div>
      <span class="eyebrow">You're on the books</span>
      <h1 class="d2 mt-s">SEE YOU ${esc(fmtDate(b.start, { weekday: 'long' })).toUpperCase()}</h1>
      <p class="lede mt-s">${esc(m.name)} · ${esc(fmtRange(b.start, b.end))} · ${b.riders} rider${b.riders === 1 ? '' : 's'}</p>
      <div class="mt-m"><span class="code">${esc(b.code)}</span></div>
      <p class="small mt-s">Show this code at the counter, or just give your phone number.</p>
    </div>

    <div class="sms mt-l">
      <b>📲 Text sent to ${esc(fmtPhone(b.phone || store.session.phone))}</b>
      <p class="mt-s">"Adventourage: You're confirmed for ${esc(m.name)} on ${esc(fmtDate(b.start))}. Pickup 8:00a at Homestead. Reply <b>C</b> to cancel, <b>R</b> to reschedule, <b>X</b> to add a day. Waiver copy: adv.co/w/${esc(b.code.toLowerCase())}"</p>
    </div>

    <div class="panel mt-l">
      <span class="eyebrow">Before you show up</span>
      <div class="stack--sm mt-s">
        <p>✓ Bring a valid driver license for every operator</p>
        <p>✓ Arrive 20 minutes early for the walkthrough</p>
        <p>✓ Closed-toe shoes, sunglasses, and more water than you think</p>
        <p>✓ Free cancellation until ${esc(fmtDate(toISO(new Date(fromISO(b.start).getTime() - 2 * 86400000))))} — 48 hours before pickup. See the <a href="#/policy" style="text-decoration:underline">full policy</a></p>
      </div>
    </div>

    <div class="flexrow mt-l" style="justify-content:center">
      <a class="btn btn--ghost" href="#/bookings">View my bookings</a>
      <a class="btn btn--amber" href="#/browse">Add another machine</a>
    </div>
  </div>`;
}

/* ============================================================
   SIGN IN — phone + OTP, no passwords (PRD §4)
   ============================================================ */
function viewSignin() {
  app.innerHTML = `
  <div class="wrap page" style="max-width:520px">
    <div class="panel">
      <span class="eyebrow">My bookings</span>
      <h1 class="d2 mt-s">SIGN IN BY TEXT</h1>
      <p class="lede mt-s">No password. Enter the mobile number you booked with and we'll text you a code.</p>
      <form id="siForm" class="mt-m" novalidate>
        <div class="field">
          <label for="si-phone">Mobile number</label>
          <input class="input" id="si-phone" type="tel" inputmode="numeric" autocomplete="tel"
                 placeholder="(435) 555-0142" value="${esc(fmtPhone(store.session.phone))}">
          <p class="field__err sr" id="e-si">Enter a 10-digit number</p>
        </div>
        <div id="otpZone"></div>
        <button class="btn btn--amber btn--block btn--lg" type="submit" id="riderNext">Text me a code</button>
      </form>
    </div>
  </div>`;

  const el = $('#si-phone');
  el.addEventListener('input', () => { el.value = fmtPhone(el.value); });
  $('#siForm').addEventListener('submit', e => {
    e.preventDefault();
    const phone = el.value.replace(/\D/g, '');
    const bad = phone.length !== 10;
    $('#e-si').classList.toggle('sr', !bad);
    el.classList.toggle('input--err', bad);
    if (bad) return;
    renderOtp(phone, () => {
      Object.assign(store.session, { phone, verified: true });
      save(); go('/bookings');
    });
  });
}

/* ============================================================
   MY BOOKINGS — cancel / reschedule / extend (PRD §4)
   ============================================================ */
function viewBookings() {
  if (!store.session.verified) return viewSignin();

  const today = toISO(new Date());
  const upcoming = store.bookings.filter(b => b.end >= today && b.status !== 'cancelled');
  const past = store.bookings.filter(b => b.end < today || b.status === 'cancelled');

  app.innerHTML = `
  <div class="wrap page">
    <div class="page__hd spread" style="flex-wrap:wrap">
      <div>
        <span class="eyebrow">${esc(fmtPhone(store.session.phone))}</span>
        <h1 class="d2 mt-s">MY BOOKINGS</h1>
      </div>
      <button class="btn btn--quiet btn--sm" id="signout">Sign out</button>
    </div>

    <h2 class="d3 mt-l">UPCOMING</h2>
    <div class="stack mt-m">
      ${upcoming.length ? upcoming.map(b => bookingCard(b, true)).join('') : `
        <div class="card card--pad empty">
          <div class="empty__icon">🛻</div>
          <p class="lede">Nothing on the calendar yet.</p>
          <a class="btn btn--amber mt-m" href="#/browse">Book a machine</a>
        </div>`}
    </div>

    ${past.length ? `
      <h2 class="d3 mt-l">PAST & CANCELLED</h2>
      <div class="stack mt-m">${past.map(b => bookingCard(b, false)).join('')}</div>` : ''}

    <div class="panel mt-l">
      <span class="eyebrow">Or just text us</span>
      <h3 class="d3 mt-s">EVERYTHING HERE WORKS BY SMS TOO</h3>
      <p class="lede mt-s">Reply to any confirmation with <b>C</b> to cancel, <b>R</b> to reschedule, or <b>X</b> to add a day. Same rules, same confirmation.</p>
    </div>
  </div>`;

  $('#signout').addEventListener('click', () => {
    store.session = { phone: '', verified: false, name: '', email: '' };
    save(); toast('Signed out'); go('/');
  });

  $$('[data-act]').forEach(btn => btn.addEventListener('click', () => {
    const b = store.bookings.find(x => x.code === btn.dataset.code);
    if (!b) return;
    const act = btn.dataset.act;
    if (act === 'cancel') {
      if (!confirm('Cancel ' + b.code + '? Free cancellation applies more than 48 hours out.')) return;
      b.status = 'cancelled';
      refreshAvailability().then(() => {});
      save(); toast('Cancelled — refund text sent'); viewBookings();
    }
    if (act === 'extend') {
      const next = isoOffset(0);
      const newEnd = toISO(new Date(fromISO(b.end).getTime() + 86400000));
      if (dayStatus(b.machineId, newEnd) !== 'open') return toast('Next day is already booked on that machine');
      b.end = newEnd;
      refreshAvailability().then(() => {});
      // re-price the whole booking so multi-day discounts and per-day
      // add-ons stay consistent with what checkout would have quoted
      b.total = quote(b).total;
      save(); toast('Added a day — new total texted to you'); viewBookings();
    }
    if (act === 'reschedule') {
      toast('Reschedule opens the calendar — pick new dates');
      go('/m/' + b.machineId);
    }
  }));
}

function bookingCard(b, active) {
  const m = machine(b.machineId);
  if (!m) return `<div class="card card--pad"><span class="mcard__brand">${esc(b.code)}</span>
    <p class="small">This machine is no longer in the fleet. Call us about this reservation.</p></div>`;
  const statusChip = b.status === 'cancelled' ? '<span class="chip chip--rust">Cancelled</span>'
    : b.status === 'completed' ? '<span class="chip chip--sand">Completed</span>'
    : '<span class="chip">Confirmed</span>';
  return `
  <div class="card bkg">
    <div class="bkg__art">${artSVG(m.art, m.id)}</div>
    <div>
      <div class="spread" style="align-items:flex-start">
        <div>
          <span class="mcard__brand">${esc(b.code)}</span>
          <h3 style="font-family:var(--font-display);font-size:24px;line-height:1.05">${esc(m.name)}</h3>
          <p class="small">${esc(fmtRange(b.start, b.end))} · ${b.riders} rider${b.riders === 1 ? '' : 's'} · ${money(b.total)}</p>
        </div>
        ${statusChip}
      </div>
      ${active ? `
        <div class="bkg__acts">
          <button class="btn btn--ghost btn--sm" data-act="reschedule" data-code="${b.code}">Reschedule</button>
          <button class="btn btn--ghost btn--sm" data-act="extend" data-code="${b.code}">Add a day</button>
          <button class="btn btn--quiet btn--sm" data-act="cancel" data-code="${b.code}" style="color:var(--rust)">Cancel</button>
        </div>` : ''}
    </div>
  </div>`;
}

/* ============================================================
   STATIC PAGES
   ============================================================ */
function viewPolicy() {
  app.innerHTML = `
  <div class="wrap page" style="max-width:680px">
    <span class="eyebrow">Fine print</span>
    <h1 class="d2 mt-s">CANCELLATION & RESCHEDULING</h1>
    <div class="panel mt-l">
      ${CANCEL_POLICY.map(([w, t], i) => `
        ${i ? '<hr class="hr">' : ''}
        <div class="spread" style="align-items:flex-start;gap:20px">
          <b style="font-family:var(--font-ui);font-size:15px;letter-spacing:.03em;min-width:180px">${esc(w)}</b>
          <p style="flex:1">${esc(t)}</p>
        </div>`).join('')}
    </div>
    <p class="small mt-m">Policy windows are placeholders pending the decision flagged in the PRD's open items.</p>
  </div>`;
}

function viewWaiverPreview() {
  app.innerHTML = `
  <div class="wrap page" style="max-width:680px">
    <span class="eyebrow">Read before you book</span>
    <h1 class="d2 mt-s">RENTAL AGREEMENT</h1>
    <div class="panel mt-l">
      ${WAIVER.map(([h, b]) => `<h5 style="font-family:var(--font-ui);font-size:13px;letter-spacing:.1em;text-transform:uppercase;margin:18px 0 4px">${esc(h)}</h5><p style="color:var(--ink-2)">${esc(b)}</p>`).join('')}
    </div>
    <a class="btn btn--amber mt-l" href="#/browse">Start a booking</a>
  </div>`;
}

function viewNotFound() {
  app.innerHTML = `
  <div class="wrap page"><div class="empty">
    <div class="empty__icon">🧭</div>
    <h1 class="d2">WRONG TRAIL</h1>
    <p class="lede mt-s">That page doesn't exist.</p>
    <a class="btn btn--amber mt-m" href="#/">Back to the yard</a>
  </div></div>`;
}

/* ── boot ──────────────────────────────────────────────────────
   Wait for the live fleet before the first render, or the home page
   paints an empty grid and then jumps. */
app.innerHTML = '<div class="wrap page"><p class="lede">Loading…</p></div>';
TALUS_READY
  .then(() => { router(); })
  .catch(err => {
    console.error('[talus]', err);
    app.innerHTML = '<div class="wrap page"><div class="empty">' +
      '<div class="empty__icon">\u26A0\uFE0F</div><h2 class="d3">Can\'t reach the booking service</h2>' +
      '<p class="lede mt-s">Please call to reserve while we sort this out.</p></div></div>';
  });
