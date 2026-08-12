/* ============================================================
   Talus booking widget — the whole integration for an operator:

     <div id="talus-booking"></div>
     <script src="https://…/embed/embed.js" data-tenant="adventourage" defer></script>

   Brand, fleet, prices and live availability all come from that
   tenant's row, so operator #2 is an INSERT, not a deploy.

   This file is presentation only. Pricing, availability and every
   date/money helper come from TalusCore, which the full booking
   site loads too — that is what stops the two drifting apart.

   Rendered in a Shadow DOM so the host page's CSS cannot leak in
   and ours cannot leak out. Most operators run WordPress themes
   with aggressive global styles; without this it breaks on contact.
   ============================================================ */
(function () {
  'use strict';

  var script = document.currentScript ||
    (function () { var s = document.getElementsByTagName('script'); return s[s.length - 1]; })();

  // Resolve core against OUR origin — a relative path would resolve
  // against the operator's site and 404.
  var BASE = script.src.replace(/\/embed\/[^/]*$/, '/');
  var TENANT = script.getAttribute('data-tenant') || 'adventourage';
  var MOUNT_ID = script.getAttribute('data-mount') || 'talus-booking';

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

  function styles(b) {
    return [
      ':host{all:initial;display:block;}',
      '*,*::before,*::after{box-sizing:border-box;}',
      '.w{font-family:"' + (b.fontBody || 'system-ui') + '",system-ui,sans-serif;color:' + b.ink + ';',
      '  background:' + b.paper + ';border:1px solid ' + b.line + ';border-radius:calc(' + b.radius + ' * 1.6);overflow:hidden;}',
      '.hd{background:' + b.primary + ';color:#fff;padding:16px 20px;display:flex;align-items:center;gap:12px;flex-wrap:wrap;}',
      '.hd h2{margin:0;font-family:"' + (b.fontDisplay || 'inherit') + '",Impact,sans-serif;font-size:26px;font-weight:400;letter-spacing:.02em;line-height:1;}',
      '.hd .by{margin-left:auto;font-size:11px;letter-spacing:.14em;text-transform:uppercase;opacity:.6;}',
      '.bar{display:grid;grid-template-columns:1fr 1fr auto auto;gap:10px;padding:14px 20px;background:' + b.surface + ';border-bottom:1px solid ' + b.line + ';align-items:end;}',
      '@media(max-width:640px){.bar{grid-template-columns:1fr 1fr;}}',
      '.f{display:grid;gap:4px;min-width:0;}',
      '.f label{font-family:"' + (b.fontUi || 'inherit') + '",sans-serif;font-size:10px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;opacity:.55;}',
      '.f input,.f select{font:inherit;font-size:15px;padding:9px 10px;border:1px solid ' + b.line + ';border-radius:' + b.radius + ';background:' + b.paper + ';color:inherit;width:100%;}',
      '.btn{font-family:"' + (b.fontUi || 'inherit') + '",sans-serif;font-size:13px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;',
      '  padding:11px 18px;border:0;border-radius:' + b.radius + ';background:' + b.accent + ';color:#2A1C04;cursor:pointer;white-space:nowrap;}',
      '.btn:hover{filter:brightness(1.05);}',
      '.btn--ghost{background:transparent;border:1px solid ' + b.line + ';color:' + b.ink + ';}',
      '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px;padding:16px 20px 20px;}',
      '.c{background:' + b.surface + ';border:1px solid ' + b.line + ';border-radius:' + b.radius + ';padding:13px 14px;display:flex;flex-direction:column;gap:7px;}',
      '.c.out{opacity:.5;}',
      '.c .brand{font-family:"' + (b.fontUi || 'inherit') + '",sans-serif;font-size:10px;letter-spacing:.14em;text-transform:uppercase;opacity:.5;}',
      '.c h3{margin:0;font-family:"' + (b.fontDisplay || 'inherit') + '",Impact,sans-serif;font-size:21px;font-weight:400;line-height:1;}',
      '.tags{display:flex;flex-wrap:wrap;gap:5px;}',
      '.t{font-family:"' + (b.fontUi || 'inherit') + '",sans-serif;font-size:10px;letter-spacing:.08em;text-transform:uppercase;padding:3px 8px;border-radius:99px;background:' + b.paper + ';border:1px solid ' + b.line + ';}',
      '.t.ok{background:' + b.primary + ';color:#fff;border-color:' + b.primary + ';}',
      '.t.no{background:#EFE6E2;color:#8E5A44;border-color:#EFE6E2;}',
      '.foot{display:flex;align-items:flex-end;justify-content:space-between;gap:8px;margin-top:auto;padding-top:4px;}',
      '.price b{font-family:"' + (b.fontDisplay || 'inherit') + '",Impact,sans-serif;font-size:24px;font-weight:400;line-height:1;}',
      '.price span{font-size:12px;opacity:.55;}',
      '.msg{padding:22px 20px;text-align:center;opacity:.65;font-size:15px;}',
      '.sum{padding:16px 20px;background:' + b.surface + ';border-top:1px solid ' + b.line + ';}',
      '.row{display:flex;justify-content:space-between;gap:12px;padding:5px 0;font-size:15px;}',
      '.row.tot{border-top:1px solid ' + b.line + ';margin-top:6px;padding-top:10px;font-weight:700;font-size:17px;}',
      '.note{font-size:13px;opacity:.6;margin-top:8px;}'
    ].join('\n');
  }

  var T;   // TalusCore, once loaded

  function boot() {
    var mount = document.getElementById(MOUNT_ID);
    if (!mount) return;
    var root = mount.attachShadow ? mount.attachShadow({ mode: 'open' }) : mount;

    var fallback = { primary: '#3F5F58', accent: '#FFB033', ink: '#33373D',
                     paper: '#FBF8EF', surface: '#fff', line: '#E3DFD2', radius: '8px' };
    var state = { ctx: null, start: null, end: null, riders: 2, picked: null };

    function render(inner) {
      var b = state.ctx ? state.ctx.tenant.brand : fallback;
      root.innerHTML = '<style>' + styles(b) + '</style><div class="w">' + inner + '</div>';
    }

    render('<div class="msg">Loading…</div>');

    loadScript(BASE + 'core/talus-config.js')
      .then(function () { return loadScript(BASE + 'core/talus-core.js'); })
      .then(function () {
        T = window.TalusCore;
        T.init(window.TALUS_CONFIG);
        state.start = T.iso(T.addDays(new Date(), 2));
        state.end   = T.iso(T.addDays(new Date(), 3));
        return T.getTenant(TENANT);
      })
      .then(function (tenant) {
        // Refuse to mount on a domain the operator hasn't authorised, so the
        // snippet can't be lifted onto someone else's site.
        var origins = tenant.allowed_origins || [];
        if (origins.length && origins.indexOf(window.location.origin) === -1) {
          render('<div class="msg">This booking widget is not authorised for ' +
                 esc(window.location.origin) + '.</div>');
          throw new Error('origin-not-allowed');
        }
        loadFonts(tenant.brand);
        return T.loadTenantContext(TENANT, state.start, state.end);
      })
      .then(function (ctx) { state.ctx = ctx; draw(); })
      .catch(function (e) {
        if (String(e.message) !== 'origin-not-allowed') {
          render('<div class="msg">Booking is temporarily unavailable. Please call to reserve.</div>');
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
      document.head.appendChild(l);   // fonts cannot be scoped to a shadow root
    }

    function refresh() {
      render('<div class="msg">Checking availability…</div>');
      return T.getAvailability(TENANT, state.start, state.end).then(function (a) {
        state.ctx.availability = a;
        draw();
      });
    }

    function free(m) { return T.isRangeOpen(state.ctx.availability, m.id, state.start, state.end); }
    function priceFor(m) { return T.quote(m, { start: state.start, end: state.end, riders: state.riders },
                                          state.ctx.tenant, state.ctx.rules); }

    function draw() {
      var b = state.ctx.tenant.brand;
      var open = state.ctx.machines.filter(free);
      var busy = state.ctx.machines.filter(function (m) { return !free(m); });

      var head =
        '<div class="hd"><h2>' + esc(b.wordmark || state.ctx.tenant.name) + ' &middot; Book a ride</h2>' +
        '<span class="by">Powered by Talus</span></div>' +
        '<div class="bar">' +
          '<div class="f"><label for="s">Pickup</label><input type="date" id="s" value="' + state.start + '" min="' + T.iso(new Date()) + '"></div>' +
          '<div class="f"><label for="e">Return</label><input type="date" id="e" value="' + state.end + '" min="' + state.start + '"></div>' +
          '<div class="f"><label for="r">Riders</label><select id="r">' +
            [1,2,3,4,5,6,8].map(function (n) {
              return '<option value="' + n + '"' + (n === state.riders ? ' selected' : '') + '>' + n + '</option>';
            }).join('') + '</select></div>' +
          '<button class="btn" id="go">Check dates</button>' +
        '</div>';

      var body;
      if (state.picked) {
        body = summary();
      } else if (!open.length) {
        body = '<div class="msg">Nothing open ' + esc(T.fmtRange(state.start, state.end)) +
               '. Try shifting a day.</div>' +
               (busy.length ? '<div class="grid" style="padding-top:0">' + busy.map(card).join('') + '</div>' : '');
      } else {
        body = '<div class="grid">' + open.map(card).join('') + '</div>' +
               (busy.length ? '<div class="grid" style="padding-top:0">' + busy.map(card).join('') + '</div>' : '');
      }

      render(head + body);
      wire();
    }

    function card(m) {
      var ok = free(m), q = priceFor(m);
      return '<div class="c' + (ok ? '' : ' out') + '">' +
        '<span class="brand">' + esc(m.brand || '') + '</span>' +
        '<h3>' + esc(m.display_name) + '</h3>' +
        '<div class="tags"><span class="t">' + esc(m.category.toUpperCase()) + '</span>' +
          '<span class="t">' + m.seats + ' seat' + (m.seats === 1 ? '' : 's') + '</span>' +
          '<span class="t ' + (ok ? 'ok' : 'no') + '">' + (ok ? 'Available' : 'Unavailable') + '</span></div>' +
        '<div class="foot"><span class="price"><b>' + T.money0(m.day_rate_cents) + '</b> <span>/day</span></span>' +
          (ok ? '<button class="btn" data-pick="' + m.id + '">' + T.money0(q.total) + '</button>' : '') +
        '</div></div>';
    }

    function summary() {
      var m = state.ctx.machines.filter(function (x) { return x.id === state.picked; })[0];
      var q = priceFor(m);
      return '<div class="sum">' +
        '<div class="row"><span><b>' + esc(m.display_name) + '</b> &middot; ' + esc(T.fmtRange(state.start, state.end)) + '</span>' +
          '<span>' + q.days + ' day' + (q.days === 1 ? '' : 's') + '</span></div>' +
        '<div class="row"><span>' + T.money0(m.day_rate_cents) + ' × ' + q.days + '</span><span>' + T.money(q.base) + '</span></div>' +
        (q.discount ? '<div class="row"><span>Multi-day discount</span><span>−' + T.money(q.discount) + '</span></div>' : '') +
        '<div class="row"><span>Tax (' + (q.taxBps / 100).toFixed(2) + '%)</span><span>' + T.money(q.tax) + '</span></div>' +
        '<div class="row tot"><span>Total</span><span>' + T.money(q.total) + '</span></div>' +
        '<p class="note">' + T.money0(q.deposit) + ' refundable hold at pickup. The waiver is signed before any payment is taken.</p>' +
        '<div style="display:flex;gap:8px;margin-top:12px">' +
          '<button class="btn btn--ghost" id="back">Back</button>' +
          '<button class="btn" id="cont" style="flex:1">Continue to waiver &amp; payment</button>' +
        '</div></div>';
    }

    function wire() {
      var q = function (sel) { return root.querySelector(sel); };
      if (q('#go')) q('#go').addEventListener('click', function () {
        state.start = q('#s').value;
        state.end = q('#e').value < state.start ? state.start : q('#e').value;
        state.riders = +q('#r').value;
        state.picked = null;
        refresh();
      });
      Array.prototype.forEach.call(root.querySelectorAll('[data-pick]'), function (btn) {
        btn.addEventListener('click', function () { state.picked = btn.getAttribute('data-pick'); draw(); });
      });
      if (q('#back')) q('#back').addEventListener('click', function () { state.picked = null; draw(); });
      if (q('#cont')) q('#cont').addEventListener('click', function () {
        // Placeholder until the shared checkout is mounted here (step 3).
        render('<div class="msg">Checkout — rider details, SMS verification, waiver signature and payment —' +
               ' is the next piece to wire in. It exists on the full booking site today.' +
               '<br><br><button class="btn" id="back2">Back</button></div>');
        if (root.querySelector('#back2')) {
          root.querySelector('#back2').addEventListener('click', function () { draw(); });
        }
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
