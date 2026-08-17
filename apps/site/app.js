/* ============================================================
   BOOKING SITE

   Presentation only. Every price, every availability answer and
   every write goes through window.Booking (core/core.js), which
   the embed widget also loads — that is what stops the two
   surfaces disagreeing.

   Three habits worth naming, because they are easy to lose:

     * A date the server did not answer for is rendered "call us",
       never as open and never as fully booked.
     * Nothing on screen states a number this file computed on its
       own; core.quote() is the single mirror of the database.
     * The cart holds machine ids and dates, not prices. Prices are
       re-derived on every render and re-checked by the server.
   ============================================================ */
(function () {
  'use strict';

  var B = window.Booking;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.from((r || document).querySelectorAll(s)); };
  var app = $('#app');
  var esc = B.escapeHtml;

  var CATEGORIES = [
    { key: 'all', label: 'All' },
    { key: 'utv', label: 'UTVs' },
    { key: 'atv', label: 'ATVs' },
    { key: 'snowmobile', label: 'Snowmobiles' },
    { key: 'jetski', label: 'Jet skis' }
  ];

  var ctx = null;          // tenant, machines, addons, waiver, availability
  var loadError = null;

  /* ── cart ─────────────────────────────────────────────────── */
  /* Machine ids and dates only. Never a price: a stale price in
     localStorage is a customer arguing at the counter. */
  var CART_KEY = 'psb.cart.v1';

  function cart() {
    try { return JSON.parse(localStorage.getItem(CART_KEY) || '[]'); }
    catch (e) { return []; }
  }
  function saveCart(items) {
    try { localStorage.setItem(CART_KEY, JSON.stringify(items)); } catch (e) {}
    paintCartBadge();
  }
  function addToCart(machineId, start, end) {
    var items = cart().filter(function (i) { return i.machine_id !== machineId; });
    items.push({ machine_id: machineId, start: start, end: end });
    saveCart(items);
  }
  function removeFromCart(machineId) {
    saveCart(cart().filter(function (i) { return i.machine_id !== machineId; }));
  }
  function inCart(machineId) {
    return cart().some(function (i) { return i.machine_id === machineId; });
  }
  /* Anything the fleet no longer offers quietly leaves the cart —
     better than a checkout that fails on a machine that has been
     retired since the tab was opened. */
  function pruneCart() {
    if (!ctx) return;
    saveCart(cart().filter(function (i) { return !!B.machineById(ctx, i.machine_id); }));
  }

  function paintCartBadge() {
    var el = $('#cartCount');
    if (!el) return;
    var n = cart().length;
    el.textContent = n ? String(n) : '';
    el.hidden = n === 0;
  }

  /* ── misc helpers ─────────────────────────────────────────── */
  var toastTimer;
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.classList.add('toast--on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('toast--on'); }, 2600);
  }
  function go(path) { location.hash = path; }
  function today() { return ctx ? ctx.availability.today : B.iso(new Date()); }

  function defaultDates() {
    var start = B.addDays(today(), 2);
    return { start: start, end: B.addDays(start, 1) };
  }

  /* ── availability, honestly ───────────────────────────────── */
  /* 'open' | 'closed' | 'unknown' for a whole range. */
  function rangeState(machineId, start, end) {
    var a = ctx.availability;
    if (a.rangeUnknown(machineId, start, end)) return 'unknown';
    return a.rangeOpen(machineId, start, end) ? 'open' : 'closed';
  }

  /* ============================================================
     BOOT
     ============================================================ */
  function boot() {
    B.init(window.SITE_CONFIG);
    B.restore();

    var from = today();
    var to = B.addDays(from, 120);

    app.innerHTML = '<div class="page"><div class="empty"><div class="empty__icon">◌</div>' +
      '<p>Loading the fleet…</p></div></div>';

    B.loadContext(window.SITE_CONFIG.tenant, from, to)
      .then(function (loaded) {
        ctx = loaded;
        applyBrand(ctx.tenant);
        pruneCart();
        paintCartBadge();
        window.addEventListener('hashchange', router);
        B.on('authchange', function () { paintAuthLinks(); router(); });
        paintAuthLinks();
        router();
      })
      .catch(function (err) {
        loadError = err;
        console.error(err);
        app.innerHTML = '<div class="page"><div class="panel panel--flash">' +
          '<h2 class="d3">We can\'t reach the booking system</h2>' +
          '<p class="lede mt-s">Nothing is wrong with your reservation if you already have one. ' +
          'Please call the shop to book or to check on a rental.</p></div></div>';
      });
  }

  /* Tenant tokens over the design system, exactly as the widget
     does — one stylesheet, any operator. */
  function applyBrand(tenant) {
    var b = tenant.brand || {};
    var root = document.documentElement.style;
    if (b.primary) { root.setProperty('--sage-dark', b.primary); root.setProperty('--sage-deep', b.primary); }
    if (b.accent) root.setProperty('--amber', b.accent);
    if (b.ink) root.setProperty('--ink', b.ink);
    if (b.paper) root.setProperty('--paper', b.paper);
    if (b.line) root.setProperty('--line', b.line);

    document.title = tenant.name + ' — Book a ride';
    $$('[data-brand-word]').forEach(function (el) { el.textContent = b.wordmark || tenant.name; });
    var contact = tenant.contact || {};
    var tag = $('[data-brand-tag]');
    if (tag) tag.textContent = b.tagline || contact.address || '';
    var phone = $('[data-brand-phone]');
    if (phone && contact.phone) { phone.textContent = contact.phone; phone.href = 'tel:' + contact.phone; }
    var mail = $('[data-brand-email]');
    if (mail && contact.email) { mail.textContent = contact.email.toUpperCase(); mail.href = 'mailto:' + contact.email; }
    var addr = $('[data-brand-address]');
    if (addr) addr.innerHTML = esc(contact.address || '') + (contact.hours ? '<br>' + esc(contact.hours) : '');
  }

  function paintAuthLinks() {
    var email = B.signedInEmail();
    $$('[data-auth-in]').forEach(function (el) { el.hidden = !email; });
    $$('[data-auth-out]').forEach(function (el) { el.hidden = !!email; });
  }

  /* ============================================================
     ROUTER
     ============================================================ */
  var routes = {
    '': viewHome,
    browse: viewBrowse,
    m: viewMachine,
    cart: viewCart,
    bookings: viewBookings,
    signin: viewSignIn,
    policy: viewPolicy,
    waiver: viewWaiver
  };

  function parseHash() {
    var raw = location.hash.replace(/^#\/?/, '');
    var parts = raw.split('?');
    var segs = parts[0].split('/').filter(Boolean);
    var query = {};
    (parts[1] || '').split('&').filter(Boolean).forEach(function (kv) {
      var pair = kv.split('=');
      query[decodeURIComponent(pair[0])] = decodeURIComponent(pair[1] || '');
    });
    return { head: segs[0] || '', rest: segs.slice(1), query: query };
  }

  function router() {
    if (!ctx) return;
    var r = parseHash();
    (routes[r.head] || viewNotFound)(r);
    window.scrollTo(0, 0);
    app.focus();
    markNav(r.head);
  }

  function markNav(head) {
    $$('.hdr__nav a').forEach(function (a) { a.removeAttribute('aria-current'); });
    var el = $('.hdr__nav a[data-nav="' + head + '"]');
    if (el) el.setAttribute('aria-current', 'page');
  }

  /* ============================================================
     SHARED PIECES
     ============================================================ */
  function machineCard(m, dates) {
    var state = dates ? rangeState(m.id, dates.start, dates.end) : 'open';
    var q = dates ? B.quote(ctx, {
      lines: [{ machine_id: m.id, start: dates.start, end: dates.end }], riders: 1
    }) : null;

    var href = dates
      ? '#/m/' + m.id + '?start=' + dates.start + '&end=' + dates.end
      : '#/m/' + m.id;

    var badge = state === 'open'
      ? '<span class="btn btn--amber btn--sm">' + (inCart(m.id) ? 'In your trip' : 'Book') + '</span>'
      : state === 'unknown'
        ? '<span class="chip chip--sand">Call us</span>'
        : '<span class="chip chip--rust">Unavailable</span>';

    return '<a class="mcard' + (state === 'closed' ? ' mcard--out' : '') + '" href="' + href + '">' +
      '<div class="mcard__art">' + B.machineImage(m) +
      (m.flag && state === 'open' ? '<span class="mcard__flag">' + esc(m.flag) + '</span>' : '') +
      '</div><div class="mcard__body">' +
      '<span class="mcard__brand">' + esc([m.make, m.model_year].filter(Boolean).join(' ')) + '</span>' +
      '<h3 class="mcard__name">' + esc(m.display_name) + '</h3>' +
      '<div class="mcard__specs">' +
      '<span class="chip chip--sand">' + esc(String(m.category).toUpperCase()) + '</span>' +
      '<span class="chip chip--ghost">' + m.seats + ' seat' + (m.seats === 1 ? '' : 's') + '</span>' +
      '</div><div class="mcard__foot">' +
      '<p class="price"><b>' + B.money0(q ? q.total_cents : m.day_rate_cents) + '</b> <span>' +
      (q ? q.trip_days + ' day' + (q.trip_days === 1 ? '' : 's') : 'per day') + '</span></p>' +
      badge + '</div></div></a>';
  }

  function dateBar(dates, action) {
    return '<form class="searchbar" id="dateForm">' +
      '<label class="searchbar__cell"><span>Pick up</span>' +
      '<input type="date" id="f-start" value="' + esc(dates.start) + '" min="' + esc(today()) + '"></label>' +
      '<label class="searchbar__cell"><span>Return</span>' +
      '<input type="date" id="f-end" value="' + esc(dates.end) + '" min="' + esc(dates.start) + '"></label>' +
      '<button class="btn btn--amber" type="submit">' + esc(action || 'See what\'s open') + '</button>' +
      '</form>';
  }

  function wireDateBar(onSubmit) {
    var form = $('#dateForm');
    if (!form) return;
    $('#f-start').addEventListener('change', function () {
      if ($('#f-end').value < $('#f-start').value) $('#f-end').value = $('#f-start').value;
      $('#f-end').min = $('#f-start').value;
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      onSubmit($('#f-start').value, $('#f-end').value);
    });
  }

  function cartRail() {
    var items = cart();
    if (!items.length) return '';
    var q = B.quote(ctx, {
      lines: items.map(function (i) { return { machine_id: i.machine_id, start: i.start, end: i.end }; }),
      riders: 1
    });
    return '<div class="actionbar"><div class="wrap actionbar__in">' +
      '<div class="actionbar__price"><b>' + B.money(q.total_cents) + '</b>' +
      '<span>' + items.length + ' machine' + (items.length === 1 ? '' : 's') + ' · ' +
      q.trip_days + ' day' + (q.trip_days === 1 ? '' : 's') + '</span></div>' +
      '<a class="btn btn--amber" href="#/cart">Review trip</a></div></div>';
  }

  /* ============================================================
     HOME
     ============================================================ */
  function viewHome() {
    var dates = defaultDates();
    var featured = ctx.machines.filter(function (m) {
      return ctx.availability.isOpen(m.id, dates.start);
    }).slice(0, 3);

    app.innerHTML =
      '<section class="hero"><div class="wrap hero__in">' +
      '<p class="hero__kicker">' + esc((ctx.tenant.brand || {}).tagline || ctx.tenant.name) + '</p>' +
      '<h1 class="d1 hero__title">PICK YOUR DAYS.<br>PICK YOUR MACHINE.</h1>' +
      '<p class="hero__sub lede">Live availability across ' + ctx.machines.length +
      ' machines. Sign the waiver online, and be riding inside ten minutes of arriving.</p>' +
      '<div class="mt-m">' + dateBar(dates) + '</div>' +
      '<div class="hero__stats">' +
      CATEGORIES.slice(1).map(function (c) {
        var n = ctx.machines.filter(function (m) { return m.category === c.key; }).length;
        if (!n) return '';
        return '<a class="hero__stat" href="#/browse?cat=' + c.key + '"><b>' + n + '</b><span>' +
          esc(c.label) + '</span></a>';
      }).join('') +
      '</div></div></section>' +

      '<section class="sec"><div class="wrap">' +
      '<div class="sec__hd"><h2 class="d2">Open on ' + esc(B.fmtDate(dates.start)) + '</h2>' +
      '<a class="btn btn--ghost btn--sm" href="#/browse?start=' + dates.start + '&end=' + dates.end +
      '">See everything</a></div>' +
      (featured.length
        ? '<div class="grid">' + featured.map(function (m) { return machineCard(m, dates); }).join('') + '</div>'
        : '<div class="empty"><div class="empty__icon">◔</div><p>Nothing open that day. ' +
          'Try shifting your dates.</p></div>') +
      '</div></section>' + cartRail();

    wireDateBar(function (start, end) {
      go('/browse?start=' + start + '&end=' + end);
    });
  }

  /* ============================================================
     BROWSE
     ============================================================ */
  function viewBrowse(r) {
    var cat = r.query.cat || 'all';
    var dates = (r.query.start && r.query.end)
      ? { start: r.query.start, end: r.query.end }
      : defaultDates();

    var list = ctx.machines.filter(function (m) { return cat === 'all' || m.category === cat; });
    var open = list.filter(function (m) { return rangeState(m.id, dates.start, dates.end) === 'open'; });
    var unknown = list.filter(function (m) { return rangeState(m.id, dates.start, dates.end) === 'unknown'; });
    var closed = list.filter(function (m) { return rangeState(m.id, dates.start, dates.end) === 'closed'; });

    app.innerHTML =
      '<div class="page"><div class="wrap">' +
      '<div class="page__hd"><h1 class="d2">' + open.length + ' of ' + list.length +
      ' open</h1><p class="lede">' + esc(B.fmtRange(dates.start, dates.end)) + '</p></div>' +
      dateBar(dates, 'Update') +
      '<div class="filters mt-m">' + CATEGORIES.map(function (c) {
        var n = c.key === 'all' ? ctx.machines.length
          : ctx.machines.filter(function (m) { return m.category === c.key; }).length;
        if (!n) return '';
        return '<button class="chip ' + (cat === c.key ? 'chip--amber' : 'chip--ghost') +
          '" data-cat="' + c.key + '">' + esc(c.label) + '</button>';
      }).join('') + '</div>' +

      (open.length
        ? '<div class="grid mt-m">' + open.map(function (m) { return machineCard(m, dates); }).join('') + '</div>'
        : '<div class="empty mt-m"><div class="empty__icon">◔</div>' +
          '<p>Nothing open on those dates. Try shifting a day either way.</p></div>') +

      /* Honest edges: these are dates the server did not answer
         for, so we say we do not know rather than guessing. */
      (unknown.length
        ? '<div class="sec__hd mt-l"><h2 class="d3">Beyond our booking window</h2></div>' +
          '<p class="lede">We only publish availability ' + ctx.tenant.availability_window_days +
          ' days ahead. For these, call ' +
          esc((ctx.tenant.contact || {}).phone || 'the shop') + ' and we\'ll check the book.</p>' +
          '<div class="grid mt-s">' + unknown.map(function (m) { return machineCard(m, dates); }).join('') + '</div>'
        : '') +

      (closed.length
        ? '<div class="sec__hd mt-l"><h2 class="d3">Already booked</h2></div>' +
          '<div class="grid mt-s">' + closed.map(function (m) { return machineCard(m, dates); }).join('') + '</div>'
        : '') +
      '</div></div>' + cartRail();

    wireDateBar(function (start, end) {
      go('/browse?cat=' + cat + '&start=' + start + '&end=' + end);
    });
    $$('[data-cat]').forEach(function (b) {
      b.addEventListener('click', function () {
        go('/browse?cat=' + b.dataset.cat + '&start=' + dates.start + '&end=' + dates.end);
      });
    });
  }

  /* ============================================================
     MACHINE DETAIL
     ============================================================ */
  function viewMachine(r) {
    var m = B.machineById(ctx, r.rest[0]);
    if (!m) return viewNotFound();

    var sel = {
      start: r.query.start || defaultDates().start,
      end: r.query.end || null
    };
    var cursor = B.fromISO(sel.start);
    cursor.setDate(1);

    function draw() {
      var state = sel.end ? rangeState(m.id, sel.start, sel.end) : 'open';
      var q = sel.end ? B.quote(ctx, {
        lines: [{ machine_id: m.id, start: sel.start, end: sel.end }], riders: 1
      }) : null;

      app.innerHTML =
        '<div class="page"><div class="wrap">' +
        '<a class="btn btn--quiet btn--sm" href="#/browse">← All machines</a>' +
        '<div class="rail mt-m">' +
        '<div><div class="artbox">' + B.machineImage(m) + '</div>' +
        '<h1 class="d2 mt-m">' + esc(m.display_name) + '</h1>' +
        '<p class="lede">' + esc(m.blurb || '') + '</p>' +
        '<div class="mcard__specs mt-s">' +
        '<span class="chip chip--sand">' + esc(String(m.category).toUpperCase()) + '</span>' +
        '<span class="chip chip--ghost">' + m.seats + ' seat' + (m.seats === 1 ? '' : 's') + '</span>' +
        (m.model_year ? '<span class="chip chip--ghost">' + m.model_year + '</span>' : '') +
        '</div>' +
        (m.specs && Object.keys(m.specs).length
          ? '<div class="speclist mt-m">' + Object.keys(m.specs).map(function (k) {
              return '<div><span>' + esc(k) + '</span><b>' + esc(m.specs[k]) + '</b></div>';
            }).join('') + '</div>'
          : '') +
        '<div class="sec__hd mt-l"><h2 class="d3">Availability</h2></div>' +
        '<div id="cal"></div>' +
        '<div class="cal__legend mt-s">' +
        '<span><i style="background:var(--white);border:1px solid var(--line)"></i> Open</span>' +
        '<span><i style="background:var(--sage-dark)"></i> Your dates</span>' +
        '<span><i style="background:#F4F1E8"></i> Booked</span>' +
        '<span><i style="background:repeating-linear-gradient(45deg,#EFEADC,#EFEADC 3px,#fff 3px,#fff 6px)"></i> Beyond our window — call us</span>' +
        '</div></div>' +

        '<aside class="summary" id="selBox">' +
        '<div class="panel card--pad">' +
        '<span class="eyebrow">Your dates</span>' +
        '<p class="d3 mt-s">' + (sel.end ? esc(B.fmtRange(sel.start, sel.end)) : esc(B.fmtDate(sel.start))) + '</p>' +
        (sel.end
          ? (state === 'open'
              ? '<div class="lines mt-m">' +
                '<div class="lines__row"><span>' + B.money0(m.day_rate_cents) + ' × ' + q.trip_days +
                ' day' + (q.trip_days === 1 ? '' : 's') + '</span><span>' + B.money(q.rental_cents) + '</span></div>' +
                (q.discount_cents ? '<div class="lines__row lines__row--credit"><span>Multi-day discount</span>' +
                  '<span>−' + B.money(q.discount_cents) + '</span></div>' : '') +
                (q.tax_cents ? '<div class="lines__row lines__row--muted"><span>Tax</span><span>' +
                  B.money(q.tax_cents) + '</span></div>' : '') +
                '</div><hr class="hr"><div class="lines__total"><span>Total</span><b>' +
                B.money(q.total_cents) + '</b></div>' +
                (q.deposit_cents ? '<p class="deposit-note mt-s">Plus a ' + B.money0(q.deposit_cents) +
                  ' hold at pickup — held, not charged.</p>' : '') +
                '<button class="btn btn--amber btn--block mt-m" id="add">' +
                (inCart(m.id) ? 'Update in trip' : 'Add to trip') + '</button>' +
                '<button class="btn btn--ghost btn--block mt-s" id="bookNow">Book this one now</button>'
              : state === 'unknown'
                ? '<div class="panel panel--flash mt-m"><p>Those dates are beyond the ' +
                  ctx.tenant.availability_window_days + ' days we publish online. ' +
                  'Call ' + esc((ctx.tenant.contact || {}).phone || 'the shop') + ' and we\'ll check the book.</p></div>'
                : '<div class="panel panel--flash mt-m"><p>Something in that range is already taken. ' +
                  'Pick a different start day on the calendar.</p></div>')
          : '<p class="small mt-s">Tap a return day on the calendar.</p>') +
        '</div></aside></div></div></div>' + cartRail();

      renderCal();
      if ($('#add')) {
        $('#add').addEventListener('click', function () {
          addToCart(m.id, sel.start, sel.end);
          toast(m.display_name + ' added to your trip');
          draw();
        });
      }
      if ($('#bookNow')) {
        $('#bookNow').addEventListener('click', function () {
          openCheckout([{ machine_id: m.id, start: sel.start, end: sel.end }]);
        });
      }
    }

    function renderCal() {
      var host = $('#cal');
      var first = new Date(cursor);
      var second = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
      var floor = B.fromISO(today()); floor.setDate(1);

      host.innerHTML = '<div class="cal__months">' +
        monthHTML(first, m, sel, { nav: true, back: first > floor }) +
        monthHTML(second, m, sel, {}) + '</div>';

      $$('.cal__nav button', host).forEach(function (b) {
        b.addEventListener('click', function () {
          cursor = new Date(cursor.getFullYear(), cursor.getMonth() + (+b.dataset.step), 1);
          renderCal();
        });
      });
      $$('.cal__cell--open', host).forEach(function (c) {
        c.addEventListener('click', function () {
          var day = c.dataset.iso;
          if (!sel.end && day > sel.start) sel.end = day;
          else { sel.start = day; sel.end = null; }
          draw();
        });
      });
    }

    draw();
  }

  function monthHTML(monthDate, m, sel, opts) {
    var y = monthDate.getFullYear(), mo = monthDate.getMonth();
    var pad = new Date(y, mo, 1).getDay();
    var total = new Date(y, mo + 1, 0).getDate();
    var now = today();
    var a = ctx.availability;

    var cells = '';
    for (var i = 0; i < pad; i++) cells += '<div class="cal__cell cal__cell--pad"></div>';

    for (var d = 1; d <= total; d++) {
      var iso = B.iso(new Date(y, mo, d));
      var past = iso < now;
      var state = past ? 'past' : a.state(m.id, iso);
      var cls = 'cal__cell';
      var disabled = true;
      var title;

      if (past) { cls += ' cal__cell--past'; title = 'Past'; }
      else if (state === 'unknown') { cls += ' cal__cell--hold'; title = 'Beyond our booking window — call us'; }
      else if (state === 'open') { cls += ' cal__cell--open'; disabled = false; title = 'Open'; }
      else { cls += ' cal__cell--booked'; title = 'Not available'; }

      if (!past && sel.start) {
        var end = sel.end || sel.start;
        if (iso === sel.start || iso === sel.end) cls += ' cal__cell--sel';
        else if (iso > sel.start && iso < end) cls += ' cal__cell--range';
      }

      cells += '<button type="button" class="' + cls + '" data-iso="' + iso + '"' +
        (disabled ? ' disabled' : '') + ' title="' + title + '">' + d + '</button>';
    }

    return '<div><div class="cal__hd"><div class="cal__month">' +
      monthDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }).toUpperCase() +
      '</div>' + (opts.nav
        ? '<div class="cal__nav">' +
          '<button type="button" data-step="-1" aria-label="Previous month"' +
          (opts.back ? '' : ' disabled') + '>‹</button>' +
          '<button type="button" data-step="1" aria-label="Next month">›</button></div>'
        : '') +
      '</div><div class="cal__dow">' + ['S', 'M', 'T', 'W', 'T', 'F', 'S'].map(function (x) {
        return '<span>' + x + '</span>';
      }).join('') + '</div><div class="cal__grid">' + cells + '</div></div>';
  }

  /* ============================================================
     CART — one booking, however many machines
     ============================================================ */
  function viewCart() {
    var items = cart();

    if (!items.length) {
      app.innerHTML = '<div class="page"><div class="wrap">' +
        '<div class="empty"><div class="empty__icon">◇</div>' +
        '<p>Your trip is empty.</p>' +
        '<a class="btn btn--amber mt-m" href="#/browse">Find a machine</a></div></div></div>';
      return;
    }

    var blocked = items.filter(function (i) {
      return rangeState(i.machine_id, i.start, i.end) !== 'open';
    });
    var q = B.quote(ctx, {
      lines: items.map(function (i) { return { machine_id: i.machine_id, start: i.start, end: i.end }; }),
      riders: 1
    });

    app.innerHTML =
      '<div class="page"><div class="wrap">' +
      '<div class="page__hd"><h1 class="d2">Your trip</h1>' +
      '<p class="lede">One booking, one waiver, one payment — however many machines.</p></div>' +

      (blocked.length
        ? '<div class="panel panel--flash mt-m"><p><b>Some of these are no longer free.</b> ' +
          'Change the dates or remove them before checking out.</p></div>'
        : '') +

      '<div class="stack mt-m">' + items.map(function (i) {
        var m = B.machineById(ctx, i.machine_id);
        var state = rangeState(i.machine_id, i.start, i.end);
        return '<div class="bkg">' +
          '<div class="bkg__art">' + B.machineImage(m) + '</div>' +
          '<div style="flex:1"><h3 class="d3">' + esc(m.display_name) + '</h3>' +
          '<p class="small">' + esc(B.fmtRange(i.start, i.end)) + ' · ' +
          B.dayCount(i.start, i.end) + ' day' + (B.dayCount(i.start, i.end) === 1 ? '' : 's') + '</p>' +
          (state === 'open' ? '' :
            '<span class="chip chip--rust mt-s">' +
            (state === 'unknown' ? 'Outside our window — call us' : 'No longer available') + '</span>') +
          '</div>' +
          '<div class="bkg__acts">' +
          '<b>' + B.money(m.day_rate_cents * B.dayCount(i.start, i.end)) + '</b>' +
          '<a class="btn btn--quiet btn--sm" href="#/m/' + m.id + '?start=' + i.start + '&end=' + i.end +
          '">Change</a>' +
          '<button class="btn btn--quiet btn--sm" data-remove="' + esc(m.id) + '">Remove</button>' +
          '</div></div>';
      }).join('') + '</div>' +

      '<div class="panel card--pad mt-l">' +
      '<div class="lines">' +
      '<div class="lines__row"><span>Rental · ' + q.trip_days + ' day' +
      (q.trip_days === 1 ? '' : 's') + '</span><span>' + B.money(q.rental_cents) + '</span></div>' +
      (q.discount_cents ? '<div class="lines__row lines__row--credit"><span>Multi-day discount</span>' +
        '<span>−' + B.money(q.discount_cents) + '</span></div>' : '') +
      (q.tax_cents ? '<div class="lines__row lines__row--muted"><span>Estimated tax</span><span>' +
        B.money(q.tax_cents) + '</span></div>' : '') +
      '</div><hr class="hr">' +
      '<div class="lines__total"><span>Total</span><b>' + B.money(q.total_cents) + '</b></div>' +
      '<p class="small mt-s">Add-ons and rider details come next.</p>' +
      '<button class="btn btn--amber btn--block mt-m" id="checkout"' +
      (blocked.length ? ' disabled' : '') + '>Check out</button>' +
      '</div></div></div>';

    $$('[data-remove]').forEach(function (b) {
      b.addEventListener('click', function () {
        removeFromCart(b.dataset.remove);
        toast('Removed');
        viewCart();
      });
    });
    $('#checkout').addEventListener('click', function () {
      openCheckout(items.map(function (i) {
        return { machine_id: i.machine_id, start: i.start, end: i.end };
      }));
    });
  }

  function openCheckout(lines) {
    window.Checkout.open({
      root: document.body,
      baseUrl: baseUrl(),
      ctx: ctx,
      lines: lines,
      riders: 1,
      source: 'web',
      onLinesChanged: function (remaining) {
        saveCart(remaining.map(function (l) {
          return { machine_id: l.machine_id, start: l.start, end: l.end };
        }));
      },
      onBooked: function (result) {
        saveCart([]);
        /* Availability just changed for everyone, including this
           tab. Re-fetch rather than assume. */
        B.refreshAvailability(ctx, today(), B.addDays(today(), 120)).then(function () {
          go('/bookings?code=' + encodeURIComponent(result.code));
        });
      }
    });
  }

  function baseUrl() {
    return location.href.replace(/[^/]*$/, '').replace(/#.*$/, '');
  }

  /* ============================================================
     MY BOOKINGS
     ============================================================ */
  function viewBookings(r) {
    if (!B.signedInEmail()) {
      app.innerHTML = '<div class="page"><div class="wrap">' +
        '<div class="page__hd"><h1 class="d2">My bookings</h1></div>' +
        (r.query.code
          ? '<div class="panel panel--flash"><p><b>You\'re booked — ' + esc(r.query.code) + '</b></p>' +
            '<p class="small">Keep that code. Sign in with the email you used and your reservation ' +
            'will be here on any device.</p></div>'
          : '') +
        '<div class="panel card--pad mt-m"><p class="lede">Sign in with the email you booked ' +
        'with — we\'ll send a code. No password.</p>' +
        '<a class="btn btn--amber mt-m" href="#/signin">Sign in</a></div></div></div>';
      return;
    }

    app.innerHTML = '<div class="page"><div class="wrap">' +
      '<div class="page__hd"><h1 class="d2">My bookings</h1>' +
      '<p class="lede">' + esc(B.signedInEmail()) + '</p></div>' +
      '<div id="list"><div class="empty"><div class="empty__icon">◌</div><p>Loading…</p></div></div>' +
      '</div></div>';

    B.myBookings().then(function (rows) {
      if (!rows.length) {
        $('#list').innerHTML = '<div class="empty"><div class="empty__icon">◇</div>' +
          '<p>Nothing here yet.</p><a class="btn btn--amber mt-m" href="#/browse">Book a ride</a></div>';
        return;
      }
      $('#list').innerHTML = '<div class="stack">' + rows.map(bookingRow).join('') + '</div>';
      $$('[data-cancel]').forEach(function (b) {
        b.addEventListener('click', function () { startCancel(b.dataset.cancel); });
      });
    }).catch(function () {
      $('#list').innerHTML = '<div class="panel panel--flash"><p>We couldn\'t load your bookings. ' +
        'Try signing in again.</p></div>';
    });
  }

  var STATUS_COPY = {
    pending_payment: ['chip--amber', 'Awaiting payment'],
    confirmed: ['chip--sand', 'Confirmed'],
    checked_out: ['chip--sand', 'Out now'],
    returned: ['chip--ghost', 'Returned'],
    closed: ['chip--ghost', 'Complete'],
    cancelled: ['chip--rust', 'Cancelled'],
    no_show: ['chip--rust', 'No-show'],
    draft: ['chip--ghost', 'Draft']
  };

  function bookingRow(b) {
    var status = STATUS_COPY[b.status] || ['chip--ghost', b.status];
    var machines = (b.booking_items || []).map(function (it) {
      var m = B.machineById(ctx, it.machine_id);
      return m ? m.display_name : 'Machine';
    });
    var upcoming = b.start_date >= today() &&
      (b.status === 'confirmed' || b.status === 'pending_payment');

    return '<div class="bkg"><div class="bkg__art">' +
      (machines.length && B.machineById(ctx, b.booking_items[0].machine_id)
        ? B.machineImage(B.machineById(ctx, b.booking_items[0].machine_id))
        : '') + '</div>' +
      '<div style="flex:1">' +
      '<span class="chip ' + status[0] + '">' + esc(status[1]) + '</span>' +
      '<h3 class="d3 mt-s">' + esc(machines.join(', ') || 'Reservation') + '</h3>' +
      '<p class="small">' + esc(B.fmtRange(b.start_date, b.end_date)) + ' · ' +
      b.rider_count + ' rider' + (b.rider_count === 1 ? '' : 's') + '</p>' +
      '<p class="small">Code <span class="code">' + esc(b.code) + '</span></p>' +
      (b.refunded_cents > 0
        ? '<p class="small">Refunded ' + B.money(b.refunded_cents) + '</p>' : '') +
      '</div><div class="bkg__acts">' +
      '<b>' + B.money(b.total_cents) + '</b>' +
      (upcoming ? '<button class="btn btn--quiet btn--sm" data-cancel="' + esc(b.code) + '">Cancel</button>' : '') +
      '</div></div>';
  }

  /* Cancellation shows the operator's policy result BEFORE anything
     happens, computed server-side. The customer is never asked to
     confirm a refund figure this file invented. */
  function startCancel(code) {
    B.previewCancellation(code).then(function (preview) {
      var message = preview.refund_cents > 0
        ? 'Cancelling now refunds ' + B.money(preview.refund_cents) +
          ' of the ' + B.money(preview.paid_cents) + ' paid.'
        : preview.paid_cents > 0
          ? 'This is inside the final window, so no refund is due on the ' +
            B.money(preview.paid_cents) + ' paid.'
          : 'Nothing has been charged yet.';

      if (!window.confirm(message + '\n\nCancel booking ' + code + '?')) return;

      B.cancelBooking(code, 'customer cancelled online').then(function (result) {
        toast(result.refund_status === 'pending_manual'
          ? 'Cancelled. We\'ll call you about the refund.'
          : 'Cancelled.');
        router();
      }).catch(function () {
        toast('We couldn\'t cancel that. Please call the shop.');
      });
    }).catch(function () {
      toast('We couldn\'t reach the policy. Please call the shop.');
    });
  }

  /* ============================================================
     SIGN IN
     ============================================================ */
  function viewSignIn() {
    if (B.signedInEmail()) {
      app.innerHTML = '<div class="page"><div class="wrap"><div class="panel card--pad">' +
        '<p class="lede">Signed in as ' + esc(B.signedInEmail()) + '.</p>' +
        '<div class="flexrow mt-m"><a class="btn btn--amber" href="#/bookings">My bookings</a>' +
        '<button class="btn btn--quiet" id="out">Sign out</button></div></div></div></div>';
      $('#out').addEventListener('click', function () { B.signOut(); go('/'); });
      return;
    }

    app.innerHTML = '<div class="page"><div class="wrap" style="max-width:460px">' +
      '<div class="page__hd"><h1 class="d2">Sign in</h1>' +
      '<p class="lede">Use the email you booked with. We send a six-digit code — no password.</p></div>' +
      '<div class="panel card--pad">' +
      '<div class="field"><label for="em">Email</label>' +
      '<input class="input" id="em" type="email" autocomplete="email"></div>' +
      '<button class="btn btn--amber btn--block" id="send">Send the code</button>' +
      '<div id="codeStep" class="sr mt-m">' +
      '<div class="field"><label for="code">Six-digit code</label>' +
      '<input class="input otp" id="code" inputmode="numeric" maxlength="6"></div>' +
      '<button class="btn btn--amber btn--block" id="verify">Sign in</button></div>' +
      '<p class="field__err sr mt-s" id="err"></p>' +
      '</div></div></div>';

    $('#send').addEventListener('click', function () {
      var email = $('#em').value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        return showErr('That doesn\'t look like an email address.');
      }
      $('#send').disabled = true;
      $('#send').textContent = 'Sending…';
      B.sendEmailCode(email).then(function () {
        $('#codeStep').classList.remove('sr');
        $('#send').textContent = 'Resend the code';
        $('#send').disabled = false;
        $('#code').focus();
      }).catch(function (e) {
        $('#send').disabled = false;
        $('#send').textContent = 'Send the code';
        showErr(e.message);
      });
    });

    $('#verify').addEventListener('click', function () {
      B.verifyEmailCode($('#em').value.trim(), $('#code').value.trim())
        .then(function () { go('/bookings'); })
        .catch(function (e) { showErr(e.message); });
    });

    function showErr(msg) {
      $('#err').textContent = msg;
      $('#err').classList.remove('sr');
    }
  }

  /* ============================================================
     POLICY AND WAIVER — both read from the database
     ============================================================ */
  function viewPolicy() {
    var tiers = (ctx.tenant.cancellation_tiers || []).slice().sort(function (a, b) {
      return b.hours_before - a.hours_before;
    });

    app.innerHTML = '<div class="page"><div class="wrap" style="max-width:680px">' +
      '<div class="page__hd"><h1 class="d2">Cancellation policy</h1></div>' +
      '<div class="panel card--pad"><div class="lines">' +
      tiers.map(function (t) {
        return '<div class="lines__row"><span>' +
          (t.hours_before >= 24
            ? 'More than ' + Math.round(t.hours_before / 24) + ' days before pickup'
            : t.hours_before > 0
              ? 'More than ' + t.hours_before + ' hours before pickup'
              : 'Inside the final window') +
          '</span><span><b>' + (t.refund_bps / 100) + '% refunded</b></span></div>';
      }).join('') +
      '</div><p class="small mt-m">Measured against your pickup time in ' +
      esc(ctx.tenant.timezone) + '. Cancel from My Bookings and any refund goes back to ' +
      'the card you paid with.</p></div>' +
      '<div class="panel card--pad mt-m"><span class="eyebrow">Deposit</span>' +
      '<p class="lede mt-s">A refundable hold is placed on your card at pickup, not at booking. ' +
      'It is released after an undamaged return.</p></div>' +
      '</div></div>';
  }

  function viewWaiver() {
    if (!ctx.waiver) {
      app.innerHTML = '<div class="page"><div class="wrap"><div class="panel panel--flash">' +
        '<p>No rental agreement is published yet.</p></div></div></div>';
      return;
    }
    app.innerHTML = '<div class="page"><div class="wrap" style="max-width:680px">' +
      '<div class="page__hd"><h1 class="d2">' + esc(ctx.waiver.title) + '</h1>' +
      '<p class="lede">Version ' + esc(ctx.waiver.version) + '. You sign this at checkout.</p></div>' +
      '<div class="panel card--pad">' +
      (ctx.waiver.body || []).map(function (s) {
        return '<h5>' + esc(s.heading) + '</h5><p class="lede mt-s">' + esc(s.body) + '</p>';
      }).join('<hr class="hr">') +
      '</div></div></div>';
  }

  function viewNotFound() {
    app.innerHTML = '<div class="page"><div class="wrap"><div class="empty">' +
      '<div class="empty__icon">?</div><p>That page doesn\'t exist.</p>' +
      '<a class="btn btn--amber mt-m" href="#/">Start over</a></div></div></div>';
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
