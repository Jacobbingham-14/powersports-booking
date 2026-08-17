/* ============================================================
   Talus booking widget — the whole integration for an operator:

     <div id="talus-booking"></div>
     <script src="https://…/embed/embed.js" data-tenant="adventourage" defer></script>

   Brand, fleet, prices and live availability come from that tenant's
   row, so operator #2 is an INSERT, not a deploy.

   Presentation only. Pricing, availability, artwork and every
   date/money helper come from TalusCore, which the booking site loads
   too — that is what stops the two drifting apart.

   Styling is the real styles.css injected into the shadow root with
   :root rewritten to :host, so .mcard/.chip/.btn/.cal are the genuine
   components rather than lookalikes.

   Shadow DOM keeps the host page's CSS out and ours in. Most operators
   run WordPress themes with aggressive global styles; without it this
   breaks on contact.
   ============================================================ */
(function () {
  'use strict';

  var script = document.currentScript ||
    (function () { var s = document.getElementsByTagName('script'); return s[s.length - 1]; })();

  var BASE = script.src.replace(/\/embed\/[^/]*$/, '/');
  var TENANT = script.getAttribute('data-tenant') || 'adventourage';
  var MOUNT_ID = script.getAttribute('data-mount') || 'talus-booking';
  var AVAIL_DAYS = 120;   // wide enough for the calendar to shade ahead

  function loadScript(src) {
    return new Promise(function (res, rej) {
      if (document.querySelector('script[src="' + src + '"]')) return res();
      var el = document.createElement('script');
      el.src = src; el.async = false;
      el.onload = res;
      el.onerror = function () { rej(new Error('failed to load ' + src)); };
      document.head.appendChild(el);
    });
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* Only what the design system doesn't already provide. */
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
    /* one slim control instead of two native date fields and a submit */
    '.tw__bar{padding:12px 18px;background:var(--white);border-bottom:1px solid var(--line);',
    '  display:flex;align-items:center;gap:12px;flex-wrap:wrap;position:relative;}',
    '.tw__pill{display:flex;align-items:center;gap:10px;cursor:pointer;background:var(--paper);',
    '  border:1.5px solid var(--line-strong);border-radius:100px;padding:9px 16px;font:inherit;color:inherit;}',
    '.tw__pill:hover{border-color:var(--sage);}',
    '.tw__pill[aria-expanded="true"]{border-color:var(--sage);box-shadow:0 0 0 3px var(--sage-tint);}',
    '.tw__pill b{font-family:var(--font-ui);font-weight:600;font-size:15px;letter-spacing:.02em;}',
    '.tw__pill span{font-size:14px;color:var(--muted);}',
    '.tw__count{font-size:14px;color:var(--muted);}',
    '.tw__pop{position:absolute;top:calc(100% - 4px);left:18px;z-index:20;background:var(--white);',
    '  border:1px solid var(--line-strong);border-radius:var(--r-lg);box-shadow:var(--shadow-2);',
    '  padding:16px;min-width:320px;}',
    '@media(max-width:560px){.tw__pop{left:8px;right:8px;min-width:0;}}',
    '.tw__grid{padding:16px 18px 20px;}',
    '.tw__msg{padding:26px 18px;text-align:center;color:var(--muted);}',
    /* the calendar reuses .cal__* from styles.css; only sizing differs here */
    '.cal__cell{max-height:42px;font-size:14px;}'
  ].join('\n');

  var T, TC;

  function boot() {
    var mount = document.getElementById(MOUNT_ID);
    if (!mount) return;
    var root = mount.attachShadow ? mount.attachShadow({ mode: 'open' }) : mount;

    var state = { ctx: null, css: '', start: null, end: null, picking: false, cursor: null };

    function paint(inner) {
      root.innerHTML = '<style>' + state.css + '\n' +
        (state.ctx ? TC.brandVars(state.ctx.tenant.brand) : '') + '\n' + SHELL_CSS + '</style>' +
        '<div class="tw">' + inner + '</div>';
    }

    paint('<div class="tw__msg">Loading…</div>');

    loadScript(BASE + 'core/talus-config.js')
      .then(function () { return loadScript(BASE + 'core/talus-core.js'); })
      .then(function () { return loadScript(BASE + 'core/talus-checkout.js'); })
      .then(function () {
        T = window.TalusCore; TC = window.TalusCheckout;
        T.init(window.TALUS_CONFIG);
        state.start = T.iso(T.addDays(new Date(), 2));
        state.end   = T.iso(T.addDays(new Date(), 3));
        state.cursor = new Date();
        return Promise.all([TC.designSystem(BASE), T.getTenant(TENANT)]);
      })
      .then(function (r) {
        state.css = r[0];
        var tenant = r[1];
        var origins = tenant.allowed_origins || [];
        if (origins.length && origins.indexOf(window.location.origin) === -1) {
          paint('<div class="tw__msg">This booking widget is not authorised for ' +
                esc(window.location.origin) + '.</div>');
          throw new Error('origin-not-allowed');
        }
        loadFonts(tenant.brand);
        // one wide availability fetch so the calendar can shade ahead
        return T.loadTenantContext(TENANT, T.iso(new Date()), T.iso(T.addDays(new Date(), AVAIL_DAYS)));
      })
      .then(function (ctx) { state.ctx = ctx; draw(); })
      .catch(function (e) {
        if (String(e.message) !== 'origin-not-allowed') {
          paint('<div class="tw__msg">Booking is temporarily unavailable. Please call to reserve.</div>');
          if (window.console) console.error('[talus]', e);
        }
      });

    function loadFonts(b) {
      var fams = [b.fontDisplay, b.fontUi, b.fontBody].filter(Boolean)
        .map(function (f) { return 'family=' + f.replace(/ /g, '+'); }).join('&');
      if (!fams || document.querySelector('link[data-talus-fonts]')) return;
      var l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = 'https://fonts.googleapis.com/css2?' + fams + '&display=swap';
      l.setAttribute('data-talus-fonts', '');
      document.head.appendChild(l);
    }

    function free(m) { return T.isRangeOpen(state.ctx.availability, m.id, state.start, state.end); }
    function priceFor(m) {
      return T.quote(m, { start: state.start, end: state.end, riders: 1 },
                     state.ctx.tenant, state.ctx.rules);
    }

    /* How many machines are free on a given day — the calendar shades by
       this, because the customer hasn't picked a machine yet. A day is
       only closed when nothing at all is available. */
    function freeCountOn(day) {
      var n = 0;
      state.ctx.machines.forEach(function (m) {
        var a = state.ctx.availability[m.id] || {};
        if (a[day] === true) n++;
      });
      return n;
    }

    function draw() {
      var open = state.ctx.machines.filter(free);
      var busy = state.ctx.machines.filter(function (m) { return !free(m); });
      var b = state.ctx.tenant.brand;
      var days = T.eachDay(state.start, state.end).length;

      paint(
        '<div class="tw__hd"><h2>' + esc(b.wordmark || state.ctx.tenant.name) + ' &middot; Book a ride</h2>' +
        '<span class="tw__by">Powered by Talus</span></div>' +
        '<div class="tw__bar">' +
          '<button class="tw__pill" id="pill" aria-expanded="' + (state.picking ? 'true' : 'false') + '">' +
            '<b>' + esc(T.fmtRange(state.start, state.end)) + '</b>' +
            '<span>' + days + ' day' + (days === 1 ? '' : 's') + ' ▾</span>' +
          '</button>' +
          '<span class="tw__count">' + open.length + ' of ' + state.ctx.machines.length + ' available</span>' +
          (state.picking ? '<div class="tw__pop" id="pop">' + calendar() + '</div>' : '') +
        '</div>' +
        '<div class="tw__grid">' +
          (open.length
            ? '<div class="grid">' + open.map(card).join('') + '</div>'
            : '<div class="tw__msg">Nothing open on those dates. Try shifting a day.</div>') +
          (busy.length ? '<div class="grid mt-m">' + busy.map(card).join('') + '</div>' : '') +
        '</div>');
      wire();
    }

    function card(m) {
      var ok = free(m), q = priceFor(m);
      return '<a class="mcard' + (ok ? '' : ' mcard--out') + '" ' +
        (ok ? 'data-pick="' + m.id + '" href="#" ' : '') + '>' +
        '<div class="mcard__art">' + T.artSVG(
            ({ utv: 'utv', atv: 'atv', snowmobile: 'snow', jetski: 'ski' })[m.category] || 'utv', m.code) +
          (m.flag && ok ? '<span class="mcard__flag">' + esc(m.flag) + '</span>' : '') +
        '</div>' +
        '<div class="mcard__body">' +
          '<span class="mcard__brand">' + esc(m.brand || '') + '</span>' +
          '<h3 class="mcard__name">' + esc(m.display_name) + '</h3>' +
          '<div class="mcard__specs">' +
            '<span class="chip chip--sand">' + esc(m.category.toUpperCase()) + '</span>' +
            '<span class="chip chip--ghost">' + m.seats + ' seat' + (m.seats === 1 ? '' : 's') + '</span>' +
          '</div>' +
          '<div class="mcard__foot">' +
            '<p class="price"><b>' + T.money0(q.total) + '</b> <span>' + q.days + ' day' + (q.days === 1 ? '' : 's') + '</span></p>' +
            (ok ? '<span class="btn btn--amber btn--sm">Book</span>'
                : '<span class="chip chip--rust">Unavailable</span>') +
          '</div>' +
        '</div></a>';
    }

    /* ── calendar popover ────────────────────────────────────────
       Same .cal__* markup and classes as the booking site, so it is
       the same component rather than a second calendar. */
    function calendar() {
      var now = new Date(); now.setDate(1); now.setHours(0, 0, 0, 0);
      var atStart = state.cursor <= now;
      return '<div class="cal__months">' +
        month(state.cursor, { nav: true, back: !atStart }) +
        '</div>' +
        '<div class="cal__legend">' +
          '<span><i style="background:var(--white);border:1px solid var(--line)"></i> Open</span>' +
          '<span><i style="background:var(--sage-dark)"></i> Your dates</span>' +
          '<span><i style="background:#F4F1E8"></i> Fully booked</span>' +
        '</div>' +
        '<p class="small mt-s">Tap a start day, then a return day.</p>';
    }

    function month(d, opts) {
      var y = d.getFullYear(), mo = d.getMonth();
      var pad = new Date(y, mo, 1).getDay();
      var total = new Date(y, mo + 1, 0).getDate();
      var today = T.iso(new Date());
      var cells = '';
      for (var i = 0; i < pad; i++) cells += '<div class="cal__cell cal__cell--pad"></div>';
      for (var day = 1; day <= total; day++) {
        var iso = T.iso(new Date(y, mo, day));
        var past = iso < today;
        var n = past ? 0 : freeCountOn(iso);
        var cls = 'cal__cell', disabled = true;
        if (past) cls += ' cal__cell--past';
        else if (n === 0) cls += ' cal__cell--booked';
        else { cls += ' cal__cell--open'; disabled = false; }
        if (!past && state.start) {
          var end = state.end || state.start;
          if (iso === state.start || iso === state.end) cls += ' cal__cell--sel';
          else if (iso > state.start && iso < end) cls += ' cal__cell--range';
        }
        cells += '<button type="button" class="' + cls + '" data-iso="' + iso + '"' +
          (disabled ? ' disabled' : '') +
          ' title="' + (past ? 'Past' : n === 0 ? 'Fully booked' : n + ' available') + '">' +
          day + '</button>';
      }
      return '<div><div class="cal__hd"><div class="cal__month">' +
        d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }).toUpperCase() +
        '</div>' + (opts.nav ? '<div class="cal__nav">' +
          '<button type="button" data-step="-1" aria-label="Previous month"' + (opts.back ? '' : ' disabled') + '>‹</button>' +
          '<button type="button" data-step="1" aria-label="Next month">›</button></div>' : '') +
        '</div><div class="cal__dow">' + ['S','M','T','W','T','F','S'].map(function (x) {
          return '<span>' + x + '</span>'; }).join('') + '</div>' +
        '<div class="cal__grid">' + cells + '</div></div>';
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
            var n = +b.getAttribute('data-step');
            state.cursor = new Date(state.cursor.getFullYear(), state.cursor.getMonth() + n, 1);
            draw();
          });
        });

        Array.prototype.forEach.call(root.querySelectorAll('.cal__cell--open'), function (c) {
          c.addEventListener('click', function () {
            var iso = c.getAttribute('data-iso');
            if (!pendingStart) {
              pendingStart = iso;
              state.start = iso; state.end = iso;
              draw();                       // live: cards update on the first click
            } else {
              if (iso < pendingStart) { state.start = iso; state.end = pendingStart; }
              else { state.start = pendingStart; state.end = iso; }
              pendingStart = null;
              state.picking = false;        // range complete, close
              draw();
            }
          });
        });
      }

      Array.prototype.forEach.call(root.querySelectorAll('[data-pick]'), function (el) {
        el.addEventListener('click', function (e) {
          e.preventDefault();
          var m = state.ctx.machines.filter(function (x) { return x.id === el.getAttribute('data-pick'); })[0];
          if (!m) return;
          window.TalusCheckout.open({
            // document.body, not the mount: the mount has a shadow root, so
            // light-DOM children of it never render without a <slot>. A
            // full-screen overlay also needs to escape any stacking or
            // overflow context the operator's layout imposes.
            root: document.body,
            baseUrl: BASE,
            ctx: state.ctx,
            machine: m,
            start: state.start, end: state.end, riders: 1,
            onBooked: function () {
              T.getAvailability(TENANT, T.iso(new Date()), T.iso(T.addDays(new Date(), AVAIL_DAYS)))
                .then(function (a) { state.ctx.availability = a; draw(); });
            }
          });
        });
      });
    }

    // Clicking outside dismisses the calendar. Guarded by composedPath
    // rather than stopPropagation: selecting a day re-renders the popover
    // mid-dispatch, so a listener on the old node never runs and the
    // calendar would close after the first click — making a date RANGE
    // impossible to pick. composedPath is captured at dispatch, so it
    // survives the re-render.
    document.addEventListener('click', function (e) {
      if (!state.picking) return;
      var path = e.composedPath ? e.composedPath() : [];
      if (path.indexOf(mount) > -1) return;   // originated inside the widget
      state.picking = false; pendingStart = null; draw();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
