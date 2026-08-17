/* ============================================================
   BOOKING WIDGET — the whole integration for an operator:

     <div id="booking-widget"></div>
     <script src="https://…/embed/embed.js" data-tenant="adventourage" defer></script>

   Two lines. Brand, fleet, prices and live availability all come
   from that tenant's row, so operator #2 is an INSERT, not a
   deploy.

   PRESENTATION ONLY. Pricing, availability, artwork and every
   date/money helper come from core.js, which the full booking site
   loads too — that is what stops the two drifting apart. There is
   no second implementation of anything here.

   Shadow DOM keeps the host page's CSS out and ours in. Most
   operators run WordPress themes with aggressive global styles;
   without it this breaks on contact.

   Dependency-free vanilla JS, on purpose: this file runs inside a
   stranger's page and must not fight their bundler, their jQuery,
   or their Content Security Policy any more than it has to.
   ============================================================ */
(function () {
  'use strict';

  var script = document.currentScript ||
    (function () { var s = document.getElementsByTagName('script'); return s[s.length - 1]; })();

  var BASE = script.src.replace(/\/embed\/[^/]*$/, '/');
  var TENANT = script.getAttribute('data-tenant') || '';
  var MOUNT_ID = script.getAttribute('data-mount') || 'booking-widget';
  var AVAIL_DAYS = 120;

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[src="' + src + '"]');
      if (existing) {
        if (existing.dataset.loaded) return resolve();
        existing.addEventListener('load', function () { resolve(); });
        existing.addEventListener('error', function () { reject(new Error('failed to load ' + src)); });
        return;
      }
      var el = document.createElement('script');
      el.src = src;
      el.async = false;
      el.onload = function () { el.dataset.loaded = '1'; resolve(); };
      el.onerror = function () { reject(new Error('failed to load ' + src)); };
      document.head.appendChild(el);
    });
  }

  /* Only what the design system does not already provide. Every
     .mcard, .chip, .btn and .cal__* below is the genuine component
     from styles.css, not a lookalike. */
  var SHELL_CSS = [
    ':host{all:initial;display:block;}',
    '*,*::before,*::after{box-sizing:border-box;}',
    '.tw{font-family:var(--font-body);color:var(--ink);background:var(--paper);',
    '  border:1px solid var(--line);border-radius:var(--r-lg);overflow:hidden;}',
    '.tw__hd{display:flex;align-items:center;gap:12px;flex-wrap:wrap;',
    '  padding:14px 18px;background:var(--sage-dark);color:#fff;}',
    '.tw__hd h2{font-family:var(--font-display);font-size:23px;font-weight:400;line-height:1;margin:0;}',
    '.tw__by{margin-left:auto;font-family:var(--font-ui);font-size:10px;letter-spacing:.14em;',
    '  text-transform:uppercase;opacity:.55;}',
    '.tw__bar{padding:12px 18px;background:var(--white);border-bottom:1px solid var(--line);',
    '  display:flex;align-items:center;gap:12px;flex-wrap:wrap;position:relative;}',
    '.tw__pill{display:flex;align-items:center;gap:10px;cursor:pointer;background:var(--paper);',
    '  border:1.5px solid var(--line-strong);border-radius:100px;padding:9px 16px;font:inherit;color:inherit;}',
    '.tw__pill:hover{border-color:var(--sage);}',
    '.tw__pill[aria-expanded="true"]{border-color:var(--sage);box-shadow:0 0 0 3px var(--sage-tint);}',
    '.tw__pill b{font-family:var(--font-ui);font-weight:600;font-size:15px;letter-spacing:.02em;}',
    '.tw__pill span{font-size:14px;color:var(--muted);}',
    '.tw__count{font-size:14px;color:var(--muted);}',
    '.tw__cart{margin-left:auto;display:flex;align-items:center;gap:10px;}',
    '.tw__pop{position:absolute;top:calc(100% - 4px);left:18px;z-index:20;background:var(--white);',
    '  border:1px solid var(--line-strong);border-radius:var(--r-lg);box-shadow:var(--shadow-2);',
    '  padding:16px;min-width:320px;}',
    '@media(max-width:560px){.tw__pop{left:8px;right:8px;min-width:0;}}',
    '.tw__grid{padding:16px 18px 20px;}',
    '.tw__msg{padding:26px 18px;text-align:center;color:var(--muted);}',
    '.tw__note{padding:0 18px 16px;color:var(--muted);font-size:14px;}',
    '.cal__cell{max-height:42px;font-size:14px;}'
  ].join('\n');

  var B, C;

  function boot() {
    var mount = document.getElementById(MOUNT_ID);
    if (!mount) return;
    if (!TENANT) {
      mount.textContent = 'Booking widget: add data-tenant="your-slug" to the script tag.';
      return;
    }

    var root = mount.attachShadow ? mount.attachShadow({ mode: 'open' }) : mount;
    var state = {
      ctx: null, css: '', start: null, end: null,
      picking: false, cursor: null, selected: []
    };

    function paint(inner) {
      root.innerHTML = '<style>' + state.css + '\n' +
        (state.ctx ? C.brandVars(state.ctx.tenant.brand) : '') + '\n' + SHELL_CSS + '</style>' +
        '<div class="tw">' + inner + '</div>';
    }

    paint('<div class="tw__msg">Loading…</div>');

    loadScript(BASE + 'core/config.js')
      .then(function () { return loadScript(BASE + 'core/core.js'); })
      .then(function () { return loadScript(BASE + 'core/checkout.js'); })
      .then(function () {
        B = window.Booking;
        C = window.Checkout;
        B.init({ url: window.SITE_CONFIG.url, key: window.SITE_CONFIG.key, tenant: TENANT });
        B.restore();
        return Promise.all([C.designSystem(BASE), B.getTenant(TENANT)]);
      })
      .then(function (r) {
        state.css = r[0];
        var tenant = r[1];

        /* Origin gate: a third party must not be able to mount a
           paying operator's booking flow on their own site. The
           Edge Function enforces the same list server-side; this is
           the courteous half. */
        var origins = tenant.allowed_origins || [];
        if (origins.length && origins.indexOf(window.location.origin) === -1) {
          paint('<div class="tw__msg">This booking widget is not authorised for ' +
            B.escapeHtml(window.location.origin) + '.</div>');
          throw new Error('origin-not-allowed');
        }

        loadFonts(tenant.brand);
        var from = B.iso(new Date());
        return B.loadContext(TENANT, from, B.addDays(from, AVAIL_DAYS));
      })
      .then(function (ctx) {
        state.ctx = ctx;
        state.start = B.addDays(ctx.availability.today, 2);
        state.end = B.addDays(state.start, 1);
        state.cursor = B.fromISO(state.start);
        state.cursor.setDate(1);
        draw();
      })
      .catch(function (e) {
        if (String(e.message) !== 'origin-not-allowed') {
          paint('<div class="tw__msg">Booking is temporarily unavailable. ' +
            'Please call to reserve.</div>');
          if (window.console) console.error('[booking-widget]', e);
        }
      });

    function loadFonts(brand) {
      var families = [brand.fontDisplay, brand.fontUi, brand.fontBody].filter(Boolean)
        .map(function (f) { return 'family=' + f.replace(/ /g, '+'); }).join('&');
      if (!families || document.querySelector('link[data-booking-fonts]')) return;
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = 'https://fonts.googleapis.com/css2?' + families + '&display=swap';
      link.setAttribute('data-booking-fonts', '');
      document.head.appendChild(link);
    }

    /* ── availability, with the same honesty as the site ────── */
    function rangeState(machineId) {
      var a = state.ctx.availability;
      if (a.rangeUnknown(machineId, state.start, state.end)) return 'unknown';
      return a.rangeOpen(machineId, state.start, state.end) ? 'open' : 'closed';
    }

    function priceFor(m) {
      return B.quote(state.ctx, {
        lines: [{ machine_id: m.id, start: state.start, end: state.end }],
        riders: 1
      });
    }

    function draw() {
      var machines = state.ctx.machines;
      var open = machines.filter(function (m) { return rangeState(m.id) === 'open'; });
      var unknown = machines.filter(function (m) { return rangeState(m.id) === 'unknown'; });
      var closed = machines.filter(function (m) { return rangeState(m.id) === 'closed'; });
      var brand = state.ctx.tenant.brand || {};
      var days = B.dayCount(state.start, state.end);

      var selectedQuote = state.selected.length ? B.quote(state.ctx, {
        lines: state.selected.map(function (id) {
          return { machine_id: id, start: state.start, end: state.end };
        }),
        riders: 1
      }) : null;

      paint(
        '<div class="tw__hd"><h2>' + B.escapeHtml(brand.wordmark || state.ctx.tenant.name) +
        ' &middot; Book a ride</h2></div>' +

        '<div class="tw__bar">' +
        '<button class="tw__pill" id="pill" aria-expanded="' + (state.picking ? 'true' : 'false') + '">' +
        '<b>' + B.escapeHtml(B.fmtRange(state.start, state.end)) + '</b>' +
        '<span>' + days + ' day' + (days === 1 ? '' : 's') + ' ▾</span></button>' +
        '<span class="tw__count">' + open.length + ' of ' + machines.length + ' available</span>' +
        (selectedQuote
          ? '<span class="tw__cart"><b>' + B.money(selectedQuote.total_cents) + '</b>' +
            '<button class="btn btn--amber btn--sm" id="checkout">Book ' + state.selected.length +
            ' machine' + (state.selected.length === 1 ? '' : 's') + '</button></span>'
          : '') +
        (state.picking ? '<div class="tw__pop" id="pop">' + calendar() + '</div>' : '') +
        '</div>' +

        '<div class="tw__grid">' +
        (open.length
          ? '<div class="grid">' + open.map(card).join('') + '</div>'
          : '<div class="tw__msg">Nothing open on those dates. Try shifting a day.</div>') +
        (closed.length ? '<div class="grid mt-m">' + closed.map(card).join('') + '</div>' : '') +
        '</div>' +

        /* Never rendered as open, never as booked. */
        (unknown.length
          ? '<div class="tw__note">' + unknown.length + ' more machine' +
            (unknown.length === 1 ? '' : 's') + ' may be free — those dates are beyond the ' +
            state.ctx.tenant.availability_window_days + ' days we publish online. Call ' +
            B.escapeHtml((state.ctx.tenant.contact || {}).phone || 'the shop') + ' to check.</div>'
          : ''));

      wire();
    }

    function card(m) {
      var st = rangeState(m.id);
      var q = priceFor(m);
      var chosen = state.selected.indexOf(m.id) > -1;

      return '<a class="mcard' + (st === 'closed' ? ' mcard--out' : '') + '"' +
        (st === 'open' ? ' data-pick="' + B.escapeHtml(m.id) + '" href="#"' : '') + '>' +
        '<div class="mcard__art">' + B.machineImage(m) +
        (m.flag && st === 'open' ? '<span class="mcard__flag">' + B.escapeHtml(m.flag) + '</span>' : '') +
        '</div><div class="mcard__body">' +
        '<span class="mcard__brand">' + B.escapeHtml(m.make || '') + '</span>' +
        '<h3 class="mcard__name">' + B.escapeHtml(m.display_name) + '</h3>' +
        '<div class="mcard__specs">' +
        '<span class="chip chip--sand">' + B.escapeHtml(String(m.category).toUpperCase()) + '</span>' +
        '<span class="chip chip--ghost">' + m.seats + ' seat' + (m.seats === 1 ? '' : 's') + '</span>' +
        '</div><div class="mcard__foot">' +
        '<p class="price"><b>' + B.money0(q.total_cents) + '</b> <span>' + q.trip_days +
        ' day' + (q.trip_days === 1 ? '' : 's') + '</span></p>' +
        (st === 'open'
          ? '<span class="btn ' + (chosen ? 'btn--ghost' : 'btn--amber') + ' btn--sm">' +
            (chosen ? '✓ Added' : 'Add') + '</span>'
          : '<span class="chip chip--rust">Unavailable</span>') +
        '</div></div></a>';
    }

    /* ── calendar popover ────────────────────────────────────── */
    function calendar() {
      var floor = B.fromISO(state.ctx.availability.today);
      floor.setDate(1);
      return '<div class="cal__months">' +
        month(state.cursor, { nav: true, back: state.cursor > floor }) + '</div>' +
        '<div class="cal__legend">' +
        '<span><i style="background:var(--white);border:1px solid var(--line)"></i> Open</span>' +
        '<span><i style="background:var(--sage-dark)"></i> Your dates</span>' +
        '<span><i style="background:#F4F1E8"></i> Fully booked</span>' +
        '</div><p class="small mt-s">Tap a start day, then a return day.</p>';
    }

    function month(d, opts) {
      var y = d.getFullYear(), mo = d.getMonth();
      var pad = new Date(y, mo, 1).getDay();
      var total = new Date(y, mo + 1, 0).getDate();
      var a = state.ctx.availability;
      var todayIso = a.today;
      var cells = '';

      for (var i = 0; i < pad; i++) cells += '<div class="cal__cell cal__cell--pad"></div>';

      for (var day = 1; day <= total; day++) {
        var iso = B.iso(new Date(y, mo, day));
        var past = iso < todayIso;
        var known = a.knows(iso);
        var free = past ? 0 : a.freeCount(iso);

        var cls = 'cal__cell';
        var disabled = true;
        var title;

        if (past) { cls += ' cal__cell--past'; title = 'Past'; }
        else if (!known) { cls += ' cal__cell--hold'; title = 'Beyond our booking window — call us'; }
        else if (free === 0) { cls += ' cal__cell--booked'; title = 'Fully booked'; }
        else { cls += ' cal__cell--open'; disabled = false; title = free + ' available'; }

        if (!past && state.start) {
          var end = state.end || state.start;
          if (iso === state.start || iso === state.end) cls += ' cal__cell--sel';
          else if (iso > state.start && iso < end) cls += ' cal__cell--range';
        }

        cells += '<button type="button" class="' + cls + '" data-iso="' + iso + '"' +
          (disabled ? ' disabled' : '') + ' title="' + title + '">' + day + '</button>';
      }

      return '<div><div class="cal__hd"><div class="cal__month">' +
        d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }).toUpperCase() +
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

    var pendingStart = null;

    function wire() {
      var q = function (s) { return root.querySelector(s); };

      q('#pill').addEventListener('click', function () {
        state.picking = !state.picking;
        pendingStart = null;
        draw();
      });

      if (state.picking) {
        Array.prototype.forEach.call(root.querySelectorAll('.cal__nav button'), function (b) {
          b.addEventListener('click', function () {
            var step = +b.getAttribute('data-step');
            state.cursor = new Date(state.cursor.getFullYear(), state.cursor.getMonth() + step, 1);
            draw();
          });
        });

        Array.prototype.forEach.call(root.querySelectorAll('.cal__cell--open'), function (c) {
          c.addEventListener('click', function () {
            var iso = c.getAttribute('data-iso');
            if (!pendingStart) {
              pendingStart = iso;
              state.start = iso;
              state.end = iso;
              draw();                       // cards update live on the first click
            } else {
              if (iso < pendingStart) { state.start = iso; state.end = pendingStart; }
              else { state.start = pendingStart; state.end = iso; }
              pendingStart = null;
              state.picking = false;
              /* Dates moved, so anything selected under the old
                 dates may no longer be free. Re-check rather than
                 carry a stale selection into checkout. */
              state.selected = state.selected.filter(function (id) {
                return rangeState(id) === 'open';
              });
              draw();
            }
          });
        });
      }

      Array.prototype.forEach.call(root.querySelectorAll('[data-pick]'), function (el) {
        el.addEventListener('click', function (e) {
          e.preventDefault();
          var id = el.getAttribute('data-pick');
          var i = state.selected.indexOf(id);
          if (i > -1) state.selected.splice(i, 1); else state.selected.push(id);
          draw();
        });
      });

      if (q('#checkout')) {
        q('#checkout').addEventListener('click', function () {
          window.Checkout.open({
            /* document.body, not the mount: the mount has a shadow
               root, so light-DOM children of it never render without
               a <slot>. A full-screen overlay also needs to escape
               any stacking or overflow context the operator's layout
               imposes. */
            root: document.body,
            baseUrl: BASE,
            ctx: state.ctx,
            source: 'widget',
            lines: state.selected.map(function (id) {
              return { machine_id: id, start: state.start, end: state.end };
            }),
            riders: 1,
            onLinesChanged: function (remaining) {
              state.selected = remaining.map(function (l) { return l.machine_id; });
            },
            onBooked: function () {
              state.selected = [];
              var from = state.ctx.availability.today;
              B.refreshAvailability(state.ctx, from, B.addDays(from, AVAIL_DAYS)).then(draw);
            }
          });
        });
      }
    }

    /* Clicking outside dismisses the calendar. Guarded by
       composedPath rather than stopPropagation: selecting a day
       re-renders the popover mid-dispatch, so a listener on the old
       node never runs and the calendar would close after the first
       click — making a date RANGE impossible to pick. composedPath
       is captured at dispatch, so it survives the re-render. */
    document.addEventListener('click', function (e) {
      if (!state.picking) return;
      var path = e.composedPath ? e.composedPath() : [];
      if (path.indexOf(mount) > -1) return;
      state.picking = false;
      pendingStart = null;
      draw();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
