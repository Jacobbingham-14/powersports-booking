/* ============================================================
   TALUS CORE — the single implementation of everything both
   surfaces need. Loaded by the full booking site AND by the
   embedded widget, so pricing and availability cannot drift
   between them.

   Deliberately a plain script attaching to window.TalusCore
   rather than an ES module: the whole project is no-build, and
   the widget has to load this from inside a stranger's page
   where relative module paths would resolve against their origin.

   Money is integer cents everywhere in here, matching the
   database. Dollars only exist at the moment of display.
   ============================================================ */
(function (global) {
  'use strict';

  var cfg = { url: null, key: null };

  /* ── dates ────────────────────────────────────────────────── */
  function iso(d) {
    return d.getFullYear() + '-' +
           String(d.getMonth() + 1).padStart(2, '0') + '-' +
           String(d.getDate()).padStart(2, '0');
  }
  function fromISO(s) { return new Date(s + 'T12:00:00'); }
  function addDays(d, n) { var x = new Date(d); x.setDate(x.getDate() + n); return x; }
  function eachDay(a, b) {
    var out = [], d = fromISO(a), end = fromISO(b);
    while (d <= end) { out.push(iso(d)); d.setDate(d.getDate() + 1); }
    return out;
  }
  function fmtDate(s, opts) {
    return fromISO(s).toLocaleDateString('en-US', opts || { weekday: 'short', month: 'short', day: 'numeric' });
  }
  function fmtRange(a, b) {
    if (a === b) return fmtDate(a);
    var A = fromISO(a), B = fromISO(b);
    return fmtDate(a) + ' – ' + fmtDate(b, A.getMonth() === B.getMonth()
      ? { day: 'numeric' } : { month: 'short', day: 'numeric' });
  }

  /* ── money ────────────────────────────────────────────────── */
  function money(cents) {
    return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function money0(cents) {
    return '$' + Math.round(cents / 100).toLocaleString('en-US');
  }

  /* ============================================================
     PRICING — the single authority.

     Previously implemented twice (app.js and embed.js), which meant
     changing the multi-day discount in one place silently made the
     other wrong. Everything that shows a number calls this.
     ============================================================ */
  var ADDONS = [
    { key: 'delivery', label: 'Trailhead delivery', note: 'We tow it out and meet you. Within 30 mi.', cents: 12500, per: 'trip' },
    { key: 'helmets',  label: 'Helmets & goggles',  note: 'Sized on arrival. One set per seat.',      cents: 1500,  per: 'rider/day' },
    { key: 'fuel',     label: 'Prepaid fuel',       note: 'Return it however you like.',             cents: 6500,  per: 'day' },
    { key: 'guide',    label: 'Lead guide (2 hrs)', note: 'Rides ahead, picks the route.',           cents: 18000, per: 'trip' }
  ];

  /**
   * @param {object} m       machine, DB shape (day_rate_cents, deposit_cents, …)
   * @param {object} sel     { start, end, riders, addons:[key], insurance:bool }
   * @param {object} tenant  { tax_rate_bps }
   * @param {array}  rules   pricing_rules rows; multiDay is applied here
   */
  function quote(m, sel, tenant, rules) {
    var days   = eachDay(sel.start, sel.end).length;
    var riders = sel.riders || 1;
    var base   = m.day_rate_cents * days;

    var multiDay = (rules || []).filter(function (r) { return r.key === 'multiDay' && r.enabled; })[0];
    var discount = (multiDay && days >= 3) ? Math.round(base * Math.abs(multiDay.pct) / 100) : 0;

    var addonLines = (sel.addons || []).map(function (key) {
      var a = ADDONS.filter(function (x) { return x.key === key; })[0];
      if (!a) return null;
      var amt = a.cents;
      if (a.per === 'day') amt = a.cents * days;
      if (a.per === 'rider/day') amt = a.cents * days * riders;
      return { key: a.key, label: a.label, per: a.per, amount: amt };
    }).filter(Boolean);

    var addonsTotal = addonLines.reduce(function (s, l) { return s + l.amount; }, 0);
    var insurance   = sel.insurance ? (m.insurance_cents_per_day || 0) * days : 0;
    var subtotal    = base - discount + addonsTotal + insurance;
    var taxBps      = (tenant && tenant.tax_rate_bps) || 0;
    var tax         = Math.round(subtotal * taxBps / 10000);

    return {
      days: days, riders: riders,
      base: base, discount: discount,
      addonLines: addonLines, addonsTotal: addonsTotal,
      insurance: insurance, subtotal: subtotal,
      tax: tax, taxBps: taxBps,
      total: subtotal + tax,
      deposit: m.deposit_cents || 0
    };
  }

  /* ============================================================
     DATA — one Supabase layer, used by both surfaces.
     ============================================================ */
  function init(opts) { cfg.url = opts.url; cfg.key = opts.key; }

  function headers() {
    return { apikey: cfg.key, Authorization: 'Bearer ' + cfg.key };
  }
  function get(path, params) {
    var url = cfg.url + '/rest/v1/' + path + (params ? '?' + params : '');
    return fetch(url, { headers: headers() }).then(function (r) {
      if (!r.ok) throw new Error('GET ' + path + ' → ' + r.status);
      return r.json();
    });
  }
  function rpc(fn, body) {
    return fetch(cfg.url + '/rest/v1/rpc/' + fn, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers()),
      body: JSON.stringify(body)
    }).then(function (r) {
      if (!r.ok) throw new Error('RPC ' + fn + ' → ' + r.status);
      return r.json();
    });
  }

  function getTenant(slug) {
    return get('tenants', 'slug=eq.' + encodeURIComponent(slug) +
      '&select=id,slug,name,brand,contact,allowed_origins,tax_rate_bps,timezone')
      .then(function (rows) {
        if (!rows.length) throw new Error('Unknown tenant: ' + slug);
        return rows[0];
      });
  }

  function getMachines(tenantId) {
    return get('machines', 'tenant_id=eq.' + tenantId + '&state=eq.in_service' +
      '&select=id,code,display_name,brand,category,seats,day_rate_cents,half_rate_cents,' +
      'deposit_cents,insurance_cents_per_day,specs,photos,blurb,flag&order=day_rate_cents.desc');
  }

  function getPricingRules(tenantId) {
    return get('pricing_rules', 'tenant_id=eq.' + tenantId + '&select=key,label,pct,enabled')
      .catch(function () { return []; });   // not readable by anon yet; pricing still works
  }

  /**
   * Free/busy per machine per day. Comes from a security-definer
   * function so no booking row is ever exposed to the browser.
   * Returns { machineId: { 'YYYY-MM-DD': true|false } }
   */
  function getAvailability(slug, from, to) {
    return rpc('get_availability', { p_tenant_slug: slug, p_from: from, p_to: to })
      .then(function (rows) {
        var map = {};
        rows.forEach(function (r) {
          (map[r.machine_id] = map[r.machine_id] || {})[r.day] = r.available;
        });
        return map;
      });
  }

  /** Every day in the range open for this machine. */
  function isRangeOpen(avail, machineId, start, end) {
    var a = avail[machineId] || {}, days = eachDay(start, end);
    return days.length > 0 && days.every(function (d) { return a[d] === true; });
  }

  /* ============================================================
     AUTH — email identity.

     Customers do not verify anything to book; payment plus a signed
     waiver is the proof. This exists so they can come back later, on
     another device, and see the reservation localStorage could never
     have carried.

     Deliberately no SMS: US carriers require A2P 10DLC registration
     even for login codes, which is weeks out. Supabase Auth supports a
     phone provider too, so this is an addition, not a replacement.
     ============================================================ */
  var SESSION_KEY = 'talus.session';

  function session() {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); }
    catch (e) { return null; }
  }
  function setSession(s) {
    try {
      if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
      else localStorage.removeItem(SESSION_KEY);
    } catch (e) {}
  }
  function signedInEmail() {
    var s = session();
    return s && s.user && s.user.email ? s.user.email : null;
  }

  function sendEmailCode(email) {
    return fetch(cfg.url + '/auth/v1/otp', {
      method: 'POST',
      headers: { apikey: cfg.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email, create_user: true })
    }).then(function (r) {
      if (!r.ok) return r.json().then(function (b) {
        throw new Error(b.msg || b.error_description || 'Could not send the code');
      });
      return true;
    });
  }

  function verifyEmailCode(email, token) {
    return fetch(cfg.url + '/auth/v1/verify', {
      method: 'POST',
      headers: { apikey: cfg.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email, token: token, type: 'email' })
    }).then(function (r) {
      return r.json().then(function (b) {
        if (!r.ok || !b.access_token) throw new Error(b.msg || 'That code did not work');
        setSession(b);
        return b;
      });
    });
  }

  function signOut() { setSession(null); }

  /** Same as get(), but as the signed-in customer so RLS can see them. */
  function authedGet(path, params) {
    var s = session();
    if (!s) return Promise.reject(new Error('not signed in'));
    return fetch(cfg.url + '/rest/v1/' + path + (params ? '?' + params : ''), {
      headers: { apikey: cfg.key, Authorization: 'Bearer ' + s.access_token }
    }).then(function (r) {
      if (r.status === 401) { signOut(); throw new Error('session expired'); }
      if (!r.ok) throw new Error('GET ' + path + ' -> ' + r.status);
      return r.json();
    });
  }

  function authedPatch(path, params, body) {
    var s = session();
    if (!s) return Promise.reject(new Error('not signed in'));
    return fetch(cfg.url + '/rest/v1/' + path + (params ? '?' + params : ''), {
      method: 'PATCH',
      headers: {
        apikey: cfg.key, Authorization: 'Bearer ' + s.access_token,
        'Content-Type': 'application/json', Prefer: 'return=representation'
      },
      body: JSON.stringify(body)
    }).then(function (r) {
      if (!r.ok) throw new Error('PATCH ' + path + ' -> ' + r.status);
      return r.json();
    });
  }

  function myBookings() {
    return authedGet('bookings',
      'select=id,code,starts_on,ends_on,rider_count,status,payment_status,' +
      'total_cents,deposit_hold_cents,machines(code,display_name,brand,category)' +
      '&order=starts_on.desc');
  }

  function cancelBooking(id) {
    return authedPatch('bookings', 'id=eq.' + id, { status: 'cancelled' });
  }

  /* Loads everything a booking surface needs in one call. */
  function loadTenantContext(slug, from, to) {
    var ctx = {};
    return getTenant(slug)
      .then(function (t) {
        ctx.tenant = t;
        return Promise.all([getMachines(t.id), getPricingRules(t.id), getAvailability(slug, from, to)]);
      })
      .then(function (r) {
        ctx.machines = r[0]; ctx.rules = r[1]; ctx.availability = r[2];
        return ctx;
      });
  }

  global.TalusCore = {
    init: init,
    // data
    getTenant: getTenant,
    getMachines: getMachines,
    getPricingRules: getPricingRules,
    getAvailability: getAvailability,
    loadTenantContext: loadTenantContext,
    isRangeOpen: isRangeOpen,
    // auth
    session: session, signedInEmail: signedInEmail, signOut: signOut,
    sendEmailCode: sendEmailCode, verifyEmailCode: verifyEmailCode,
    myBookings: myBookings, cancelBooking: cancelBooking,
    // pricing
    quote: quote,
    ADDONS: ADDONS,
    // helpers
    iso: iso, fromISO: fromISO, addDays: addDays, eachDay: eachDay,
    fmtDate: fmtDate, fmtRange: fmtRange, money: money, money0: money0
  };
})(typeof window !== 'undefined' ? window : this);
