/* ============================================================
   Talus booking widget — the whole integration for an operator.
   They paste two lines into their own site:

     <div id="talus-booking"></div>
     <script src="https://…/embed/embed.js" data-tenant="adventourage" defer></script>

   Everything else — brand, fleet, prices, live availability — comes
   from that tenant's row in the database. Onboarding operator #2 is
   an INSERT, not a deploy.

   Rendered inside a Shadow DOM so the host page's CSS cannot leak in
   and the widget's cannot leak out. That matters because most
   operators are on WordPress themes with aggressive global styles.
   ============================================================ */
(function () {
  'use strict';

  var SUPABASE_URL = 'https://tnfkziynccuwbfktucgo.supabase.co';
  // Publishable key: safe in client code *because* RLS is the boundary.
  // Verified: this key reads tenants + machines and returns zero rows
  // for bookings, customers, payments, telemetry, waivers and alerts.
  var SUPABASE_KEY = 'sb_publishable_gZDAnLBYKC7_pqK4UQKqGQ__pcnNKD_';

  var script = document.currentScript ||
    (function () { var s = document.getElementsByTagName('script'); return s[s.length - 1]; })();
  var TENANT = (script && script.getAttribute('data-tenant')) || 'adventourage';
  var MOUNT_ID = (script && script.getAttribute('data-mount')) || 'talus-booking';

  function api(path, params) {
    var url = SUPABASE_URL + '/rest/v1/' + path;
    if (params) url += (url.indexOf('?') > -1 ? '&' : '?') + params;
    return fetch(url, { headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY } })
      .then(function (r) { if (!r.ok) throw new Error(path + ' ' + r.status); return r.json(); });
  }
  function rpc(fn, body) {
    return fetch(SUPABASE_URL + '/rest/v1/rpc/' + fn, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) { if (!r.ok) throw new Error(fn + ' ' + r.status); return r.json(); });
  }

  function iso(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function addDays(d, n) { var x = new Date(d); x.setDate(x.getDate() + n); return x; }
  function fmtDate(s) {
    return new Date(s + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  }
  function money(cents) { return '$' + (cents / 100).toLocaleString('en-US', { maximumFractionDigits: 0 }); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function eachDay(a, b) {
    var out = [], d = new Date(a + 'T12:00:00'), end = new Date(b + 'T12:00:00');
    while (d <= end) { out.push(iso(d)); d.setDate(d.getDate() + 1); }
    return out;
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
      '.t.no{background:#F0E2DD;color:#8E3A25;border-color:#F0E2DD;}',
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

  function boot() {
    var mount = document.getElementById(MOUNT_ID);
    if (!mount) return;
    var root = mount.attachShadow ? mount.attachShadow({ mode: 'open' }) : mount;

    var state = { tenant: null, machines: [], avail: {}, start: iso(addDays(new Date(), 2)), end: iso(addDays(new Date(), 3)), riders: 2, picked: null };

    function render(inner) {
      root.innerHTML = '<style>' + styles(state.tenant ? state.tenant.brand : fallbackBrand()) + '</style>' +
        '<div class="w">' + inner + '</div>';
    }
    function fallbackBrand() {
      return { primary: '#3F5F58', accent: '#FFB033', ink: '#33373D', paper: '#FBF8EF', surface: '#fff', line: '#E3DFD2', radius: '8px' };
    }

    render('<div class="msg">Loading availability…</div>');

    api('tenants', 'slug=eq.' + encodeURIComponent(TENANT) + '&select=id,slug,name,brand,contact,allowed_origins,tax_rate_bps')
      .then(function (rows) {
        if (!rows.length) throw new Error('Unknown tenant: ' + TENANT);
        state.tenant = rows[0];

        // Refuse to mount on a domain the operator hasn't authorised, so a
        // third party can't lift the snippet and run someone else's flow.
        var origins = state.tenant.allowed_origins || [];
        if (origins.length && origins.indexOf(window.location.origin) === -1) {
          render('<div class="msg">This booking widget is not authorised for ' + esc(window.location.origin) + '.</div>');
          throw new Error('origin not allowed');
        }
        loadFonts(state.tenant.brand);
        return api('machines', 'tenant_id=eq.' + state.tenant.id + '&state=eq.in_service&select=id,code,display_name,brand,category,seats,day_rate_cents,deposit_cents,specs&order=day_rate_cents.desc');
      })
      .then(function (m) { state.machines = m; return refreshAvailability(); })
      .catch(function (e) {
        if (String(e.message).indexOf('origin') === -1) {
          render('<div class="msg">Booking is temporarily unavailable. Please call to reserve.</div>');
        }
        if (window.console) console.error('[talus]', e);
      });

    function loadFonts(b) {
      var fams = [b.fontDisplay, b.fontUi, b.fontBody].filter(Boolean)
        .map(function (f) { return 'family=' + f.replace(/ /g, '+'); }).join('&');
      if (!fams) return;
      var href = 'https://fonts.googleapis.com/css2?' + fams + '&display=swap';
      if (document.querySelector('link[data-talus-fonts]')) return;
      var l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = href; l.setAttribute('data-talus-fonts', '');
      document.head.appendChild(l);   // fonts can't be scoped to a shadow root
    }

    function refreshAvailability() {
      return rpc('get_availability', { p_tenant_slug: TENANT, p_from: state.start, p_to: state.end })
        .then(function (rows) {
          var map = {};
          rows.forEach(function (r) { (map[r.machine_id] = map[r.machine_id] || {})[r.day] = r.available; });
          state.avail = map;
          draw();
        });
    }

    function isFree(mid) {
      var days = eachDay(state.start, state.end), a = state.avail[mid] || {};
      return days.length > 0 && days.every(function (d) { return a[d] === true; });
    }
    function nights() { return eachDay(state.start, state.end).length; }
    function quote(m) {
      var d = nights(), base = m.day_rate_cents * d;
      var disc = d >= 3 ? Math.round(base * 0.10) : 0;
      var sub = base - disc;
      var tax = Math.round(sub * (state.tenant.tax_rate_bps / 10000));
      return { days: d, base: base, disc: disc, sub: sub, tax: tax, total: sub + tax };
    }

    function draw() {
      var free = state.machines.filter(function (m) { return isFree(m.id); });
      var busy = state.machines.filter(function (m) { return !isFree(m.id); });
      var b = state.tenant.brand;

      var head =
        '<div class="hd"><h2>' + esc(b.wordmark || state.tenant.name) + ' &middot; Book a ride</h2>' +
        '<span class="by">Powered by Talus</span></div>' +
        '<div class="bar">' +
          fld('start', 'Pickup', '<input type="date" id="s" value="' + state.start + '" min="' + iso(new Date()) + '">') +
          fld('end', 'Return', '<input type="date" id="e" value="' + state.end + '" min="' + state.start + '">') +
          fld('riders', 'Riders', '<select id="r">' + [1,2,3,4,5,6,8].map(function (n) {
            return '<option value="' + n + '"' + (n === state.riders ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select>') +
          '<button class="btn" id="go">Check dates</button>' +
        '</div>';

      var body;
      if (state.picked) {
        var m = state.machines.find(function (x) { return x.id === state.picked; });
        var q = quote(m);
        body = '<div class="sum">' +
          '<div class="row"><span><b>' + esc(m.display_name) + '</b> &middot; ' + esc(fmtDate(state.start)) + ' – ' + esc(fmtDate(state.end)) + '</span><span>' + q.days + ' day' + (q.days === 1 ? '' : 's') + '</span></div>' +
          '<div class="row"><span>' + money(m.day_rate_cents) + ' × ' + q.days + '</span><span>' + money(q.base) + '</span></div>' +
          (q.disc ? '<div class="row"><span>Multi-day discount</span><span>−' + money(q.disc) + '</span></div>' : '') +
          '<div class="row"><span>Tax</span><span>' + money(q.tax) + '</span></div>' +
          '<div class="row tot"><span>Total</span><span>' + money(q.total) + '</span></div>' +
          '<p class="note">' + money(m.deposit_cents) + ' refundable hold at pickup. Waiver is signed before payment.</p>' +
          '<div style="display:flex;gap:8px;margin-top:12px">' +
            '<button class="btn btn--ghost" id="back">Back</button>' +
            '<button class="btn" id="cont" style="flex:1">Continue to waiver &amp; payment</button>' +
          '</div></div>';
      } else if (!free.length) {
        body = '<div class="msg">Nothing open ' + esc(fmtDate(state.start)) + ' – ' + esc(fmtDate(state.end)) + '. Try shifting a day.</div>';
      } else {
        body = '<div class="grid">' + free.map(card).join('') + '</div>' +
          (busy.length ? '<div class="grid" style="padding-top:0">' + busy.map(card).join('') + '</div>' : '');
      }
      render(head + body);
      wire();
    }

    function fld(id, label, control) {
      return '<div class="f"><label for="' + id + '">' + label + '</label>' + control + '</div>';
    }

    function card(m) {
      var free = isFree(m.id), q = quote(m);
      return '<div class="c' + (free ? '' : ' out') + '">' +
        '<span class="brand">' + esc(m.brand || '') + '</span>' +
        '<h3>' + esc(m.display_name) + '</h3>' +
        '<div class="tags"><span class="t">' + esc(m.category.toUpperCase()) + '</span>' +
          '<span class="t">' + m.seats + ' seat' + (m.seats === 1 ? '' : 's') + '</span>' +
          '<span class="t ' + (free ? 'ok' : 'no') + '">' + (free ? 'Available' : 'Booked') + '</span></div>' +
        '<div class="foot"><span class="price"><b>' + money(m.day_rate_cents) + '</b> <span>/day</span></span>' +
          (free ? '<button class="btn" data-pick="' + m.id + '">' + money(q.total) + '</button>' : '') +
        '</div></div>';
    }

    function wire() {
      var s = root.getElementById ? root.getElementById('s') : root.querySelector('#s');
      var q = function (sel) { return root.querySelector(sel); };
      if (q('#go')) q('#go').addEventListener('click', function () {
        state.start = q('#s').value; state.end = q('#e').value; state.riders = +q('#r').value;
        if (state.end < state.start) state.end = state.start;
        state.picked = null;
        render('<div class="msg">Checking availability…</div>');
        refreshAvailability();
      });
      Array.prototype.forEach.call(root.querySelectorAll('[data-pick]'), function (btn) {
        btn.addEventListener('click', function () { state.picked = btn.getAttribute('data-pick'); draw(); });
      });
      if (q('#back')) q('#back').addEventListener('click', function () { state.picked = null; draw(); });
      if (q('#cont')) q('#cont').addEventListener('click', function () {
        alert('Next: rider details, SMS verification, waiver signature, then payment.\n\nThat flow is built — see the full booking site. Wiring it to this widget is the next step.');
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
