/* ============================================================
   CORE — the one implementation of everything both customer
   surfaces need. Loaded by the full booking site AND by the
   embedded widget, so price, availability and the rules around
   them cannot drift between them.

   Deliberately a plain script attaching to window.Booking rather
   than an ES module: the whole customer side is no-build, and the
   widget loads this from inside a stranger's page where relative
   module paths would resolve against their origin.

   Three rules this file exists to keep:

     * Money is integer cents. Dollars appear only in money().
       quote() mirrors app.price_booking() in the database
       exactly, and the server re-prices and rejects any
       disagreement, so a bug here is a rejected checkout rather
       than an undercharge.

     * Rental length is calendar days, counted inclusively. Never
       a subtraction of two instants.

     * Availability is only known INSIDE the window the server
       returned. Outside it the answer is 'unknown', and callers
       must render that as "call us" — never as open, never as
       fully booked.
   ============================================================ */
(function (global) {
  'use strict';

  var cfg = { url: null, key: null, tenant: null };

  /* ── dates ────────────────────────────────────────────────── */
  /* Parsed at noon so a DST shift can never roll a date back a day. */
  function iso(d) {
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }
  function fromISO(s) { return new Date(s + 'T12:00:00'); }
  function addDays(d, n) {
    var x = typeof d === 'string' ? fromISO(d) : new Date(d);
    x.setDate(x.getDate() + n);
    return typeof d === 'string' ? iso(x) : x;
  }
  function eachDay(a, b) {
    var out = [], d = fromISO(a), end = fromISO(b);
    while (d <= end) { out.push(iso(d)); d.setDate(d.getDate() + 1); }
    return out;
  }
  function dayCount(a, b) { return eachDay(a, b).length; }
  function fmtDate(s, opts) {
    return fromISO(s).toLocaleDateString('en-US',
      opts || { weekday: 'short', month: 'short', day: 'numeric' });
  }
  function fmtRange(a, b) {
    if (a === b) return fmtDate(a);
    var A = fromISO(a), B = fromISO(b);
    return fmtDate(a) + ' – ' + fmtDate(b,
      A.getMonth() === B.getMonth() ? { day: 'numeric' } : { month: 'short', day: 'numeric' });
  }

  /* ── money ────────────────────────────────────────────────── */
  function money(cents) {
    return '$' + (cents / 100).toLocaleString('en-US',
      { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function money0(cents) {
    return '$' + Math.round(cents / 100).toLocaleString('en-US');
  }
  /* Basis points, integer, truncating — the same arithmetic as
     app.apply_bps() in the database. */
  function bps(cents, points) { return Math.trunc((cents * points) / 10000); }

  /* ============================================================
     PRICING — a mirror, not an authority.

     app.price_booking() in the database is the authority. This
     exists so the customer sees a live total while choosing. The
     server re-prices from its own rows at checkout and refuses a
     total that disagrees by a cent.
     ============================================================ */

  /**
   * @param {object} ctx    { tenant, machines, addons }
   * @param {object} sel    { lines:[{machine_id,start,end}], riders,
   *                          addons:[{key,quantity}], damageWaiver }
   */
  function quote(ctx, sel) {
    var tenant = ctx.tenant;
    var lines = sel.lines || [];
    var riders = Math.max(sel.riders || 1, 1);

    var rental = 0, damage = 0, deposit = 0;
    var items = [];
    var tripDays = {};

    lines.forEach(function (line) {
      var m = machineById(ctx, line.machine_id);
      if (!m) return;
      var days = dayCount(line.start, line.end);
      var lineRental = m.day_rate_cents * days;
      var lineDamage = (sel.damageWaiver && tenant.damage_waiver_enabled)
        ? m.damage_waiver_cents_per_day * days : 0;

      eachDay(line.start, line.end).forEach(function (d) { tripDays[d] = true; });

      rental += lineRental;
      damage += lineDamage;
      deposit += m.deposit_cents;
      items.push({
        machine: m, start: line.start, end: line.end, days: days,
        rental_cents: lineRental, damage_waiver_cents: lineDamage
      });
    });

    /* Trip length is distinct calendar days: three machines for two
       days is a two-day trip, not a six-day one. */
    var trip = Object.keys(tripDays).length;

    var discount = 0;
    if (tenant.multiday_discount_bps > 0 && trip >= tenant.multiday_threshold_days) {
      discount = bps(rental, tenant.multiday_discount_bps);
    }

    var addonLines = (sel.addons || []).map(function (chosen) {
      var a = (ctx.addons || []).filter(function (x) { return x.key === chosen.key; })[0];
      if (!a) return null;
      var qty = Math.max(chosen.quantity || 1, 1);
      var amount = a.unit_cents * qty
        * (a.basis === 'per_trip' ? 1 : trip)
        * (a.basis === 'per_rider_day' ? riders : 1);
      return { key: a.key, label: a.label, basis: a.basis, quantity: qty, amount_cents: amount };
    }).filter(Boolean);

    var addonsTotal = addonLines.reduce(function (s, l) { return s + l.amount_cents; }, 0);
    var subtotal = rental - discount + damage + addonsTotal;
    var tax = bps(subtotal, tenant.tax_rate_bps || 0);

    return {
      currency: tenant.currency || 'USD',
      trip_days: trip,
      riders: riders,
      items: items,
      addons: addonLines,
      rental_cents: rental,
      discount_cents: discount,
      damage_waiver_cents: damage,
      addons_cents: addonsTotal,
      subtotal_cents: subtotal,
      tax_cents: tax,
      tax_bps: tenant.tax_rate_bps || 0,
      total_cents: subtotal + tax,
      deposit_cents: deposit
    };
  }

  function machineById(ctx, id) {
    return (ctx.machines || []).filter(function (m) { return m.id === id; })[0];
  }

  /* ============================================================
     DATA — reads go through the catalog views with the
     publishable key. Writes do not exist here: every mutation is
     an Edge Function call, because no browser is trusted with one.
     ============================================================ */
  function init(opts) {
    cfg.url = opts.url;
    cfg.key = opts.key;
    cfg.tenant = opts.tenant || cfg.tenant;
  }

  function headers(extra) {
    var h = { apikey: cfg.key, Authorization: 'Bearer ' + cfg.key };
    var s = session();
    if (s && s.access_token) h.Authorization = 'Bearer ' + s.access_token;
    return Object.assign(h, extra || {});
  }

  function get(path) {
    return fetch(cfg.url + '/rest/v1/' + path, { headers: headers() })
      .then(function (r) {
        if (!r.ok) throw new Error('GET ' + path + ' → ' + r.status);
        return r.json();
      });
  }

  function rpc(fn, body) {
    return fetch(cfg.url + '/rest/v1/rpc/' + fn, {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.json().then(function (payload) {
        if (!r.ok) throw Object.assign(new Error(payload.message || 'rpc ' + fn), { payload: payload });
        return payload;
      });
    });
  }

  function fn(name, body, opts) {
    return fetch(cfg.url + '/functions/v1/' + name, {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().then(function (payload) {
        if (!r.ok) throw Object.assign(new Error(payload.error || 'request failed'), {
          code: payload.error, detail: payload.detail
        });
        return payload;
      });
    });
  }

  function getTenant(slug) {
    return get('catalog_tenants?slug=eq.' + encodeURIComponent(slug) + '&select=*')
      .then(function (rows) {
        if (!rows.length) throw new Error('Unknown operator: ' + slug);
        return rows[0];
      });
  }

  function getMachines(tenantId) {
    return get('catalog_machines?tenant_id=eq.' + tenantId + '&select=*&order=sort.asc');
  }

  function getAddons(tenantId) {
    return get('catalog_addons?tenant_id=eq.' + tenantId + '&select=*&order=sort.asc');
  }

  function getWaiver(tenantId) {
    return get('catalog_waiver_documents?tenant_id=eq.' + tenantId +
      '&select=*&order=published_at.desc&limit=1')
      .then(function (rows) { return rows[0] || null; });
  }

  /* ============================================================
     AVAILABILITY

     One compact string per machine, one character per day from
     `from`:  O both slots · A am only · P pm only · X closed.

     30 machines × 120 days is 3.6 kB this way and about 300 kB as
     nested objects, which matters on a phone at a trailhead.
     ============================================================ */
  function getAvailability(slug, from, to) {
    return rpc('get_availability', { p_tenant_slug: slug, p_from: from, p_to: to })
      .then(function (raw) { return new Availability(raw); });
  }

  function Availability(raw) {
    this.raw = raw;
    this.from = raw.from;
    this.to = raw.to;
    this.today = raw.today;
    this.timezone = raw.timezone;
    this.sellsHalfDays = raw.sells_half_days;
    this.days = raw.days || {};
  }

  Availability.prototype.indexOf = function (day) {
    if (day < this.from || day > this.to) return -1;
    return dayCount(this.from, day) - 1;
  };

  /**
   * 'open' | 'am' | 'pm' | 'closed' | 'unknown'
   *
   * 'unknown' is returned for any date outside the window the
   * server actually answered for, and for a machine it did not
   * mention. Callers MUST render it as "call us"; guessing either
   * way is how a customer is told a machine is free when it is not.
   */
  Availability.prototype.state = function (machineId, day) {
    var code = this.days[machineId];
    if (!code) return 'unknown';
    var i = this.indexOf(day);
    if (i < 0 || i >= code.length) return 'unknown';
    return { O: 'open', A: 'am', P: 'pm', X: 'closed' }[code[i]] || 'unknown';
  };

  Availability.prototype.isOpen = function (machineId, day) {
    return this.state(machineId, day) === 'open';
  };

  /** Every day in the range is fully open for this machine. */
  Availability.prototype.rangeOpen = function (machineId, start, end) {
    var self = this;
    var days = eachDay(start, end);
    return days.length > 0 && days.every(function (d) { return self.isOpen(machineId, d); });
  };

  /** True when any day in the range falls outside what we know. */
  Availability.prototype.rangeUnknown = function (machineId, start, end) {
    var self = this;
    return eachDay(start, end).some(function (d) { return self.state(machineId, d) === 'unknown'; });
  };

  /** How many machines are fully free on a day — what the calendar shades by. */
  Availability.prototype.freeCount = function (day) {
    var self = this;
    return Object.keys(this.days).filter(function (id) { return self.isOpen(id, day); }).length;
  };

  /** Whether the day is inside the answered window at all. */
  Availability.prototype.knows = function (day) {
    return day >= this.from && day <= this.to;
  };

  /* Load everything a booking surface needs, in parallel. */
  function loadContext(slug, from, to) {
    var ctx = { slug: slug };
    return getTenant(slug).then(function (tenant) {
      ctx.tenant = tenant;
      return Promise.all([
        getMachines(tenant.id),
        getAddons(tenant.id),
        getWaiver(tenant.id),
        getAvailability(slug, from, to)
      ]);
    }).then(function (r) {
      ctx.machines = r[0];
      ctx.addons = r[1];
      ctx.waiver = r[2];
      ctx.availability = r[3];
      return ctx;
    });
  }

  function refreshAvailability(ctx, from, to) {
    return getAvailability(ctx.slug, from, to).then(function (a) {
      ctx.availability = a;
      return a;
    });
  }

  /* ============================================================
     AUTH

     Real Supabase sessions with refresh. The prototype kept a raw
     access token in localStorage and signed the customer out an
     hour later with no explanation; this refreshes ahead of expiry
     and only clears the session when the refresh itself is
     rejected.

     Customers do not need an account to book — payment plus a
     signed waiver is the proof. This exists so they can come back
     on another device and see the reservation.
     ============================================================ */
  var SESSION_KEY = 'psb.session';
  var refreshTimer = null;

  function session() {
    try {
      var s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      return s && s.access_token ? s : null;
    } catch (e) { return null; }
  }

  function setSession(s) {
    try {
      if (s && s.access_token) {
        s.expires_at = s.expires_at || (Math.floor(Date.now() / 1000) + (s.expires_in || 3600));
        localStorage.setItem(SESSION_KEY, JSON.stringify(s));
        scheduleRefresh(s);
      } else {
        localStorage.removeItem(SESSION_KEY);
        if (refreshTimer) clearTimeout(refreshTimer);
      }
    } catch (e) { /* private browsing */ }
    emit('authchange');
  }

  function scheduleRefresh(s) {
    if (refreshTimer) clearTimeout(refreshTimer);
    var secondsLeft = (s.expires_at || 0) - Math.floor(Date.now() / 1000);
    // A minute of headroom, and never a negative timeout.
    var delay = Math.max((secondsLeft - 60) * 1000, 5000);
    refreshTimer = setTimeout(refreshSession, delay);
  }

  function refreshSession() {
    var s = session();
    if (!s || !s.refresh_token) return Promise.resolve(null);
    return fetch(cfg.url + '/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      headers: { apikey: cfg.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: s.refresh_token })
    }).then(function (r) {
      if (!r.ok) { setSession(null); return null; }
      return r.json().then(function (fresh) { setSession(fresh); return fresh; });
    }).catch(function () {
      // A network blip is not a sign-out. Try again shortly.
      refreshTimer = setTimeout(refreshSession, 30000);
      return null;
    });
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
      if (r.ok) return true;
      return r.json().then(function (b) {
        throw new Error(b.msg || b.error_description || 'Could not send the code');
      });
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

  /* Resume an existing session on load. */
  function restore() {
    var s = session();
    if (!s) return;
    var secondsLeft = (s.expires_at || 0) - Math.floor(Date.now() / 1000);
    if (secondsLeft < 60) refreshSession(); else scheduleRefresh(s);
  }

  /* ── the customer's own bookings ──────────────────────────── */
  /* RLS scopes these to the signed-in customer. There is no filter
     here that a tampered client could widen. */
  function myBookings() {
    if (!session()) return Promise.reject(new Error('not signed in'));
    return get('bookings?select=id,code,status,start_date,end_date,rider_count,' +
      'total_cents,paid_cents,refunded_cents,deposit_cents,currency,cancelled_at,' +
      'booking_items(start_date,end_date,start_slot,end_slot,machine_id)' +
      '&order=start_date.desc');
  }

  function previewCancellation(code) {
    return rpc('preview_cancellation', { p_booking_code: code, p_tenant_slug: cfg.tenant });
  }

  function cancelBooking(code, reason) {
    return fn('booking-actions', {
      tenant_slug: cfg.tenant, booking_code: code, action: 'cancel', reason: reason
    });
  }

  function rescheduleBooking(code, lines) {
    return fn('booking-actions', {
      tenant_slug: cfg.tenant, booking_code: code, action: 'reschedule', lines: lines
    });
  }

  function createBooking(payload) {
    return fn('create-booking', payload);
  }

  /* ── tiny event bus, so the header can follow sign-in ─────── */
  var listeners = {};
  function on(name, handler) {
    (listeners[name] = listeners[name] || []).push(handler);
  }
  function emit(name, detail) {
    (listeners[name] || []).forEach(function (h) {
      try { h(detail); } catch (e) { /* a listener must not break the app */ }
    });
  }

  /* ============================================================
     ART — generated placeholder until real photos land. A machine
     with photos always wins; this only fills the gap.
     ============================================================ */
  function hashCode(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    h ^= h >>> 15; h = Math.imul(h, 2246822507);
    h ^= h >>> 13; h = Math.imul(h, 3266489909);
    return Math.abs(h ^ (h >>> 16));
  }

  var ART_THEMES = {
    utv:  { bands: ['#5C847C', '#C0553C', '#FFB033', '#CCC399'], skies: ['#FFF4D8', '#F6EBD3', '#FDEFCB'], ridge: '#3F5F58' },
    atv:  { bands: ['#C0553C', '#FFB033', '#CCC399', '#5C847C'], skies: ['#FFEFC2', '#FBE7CF'],            ridge: '#8E3A25' },
    snow: { bands: ['#8FB3AC', '#5C847C', '#CCC399', '#FFB033'], skies: ['#EFF6F4', '#E7F0EE'],            ridge: '#2C4741' },
    ski:  { bands: ['#FFB033', '#5C847C', '#C0553C', '#CCC399'], skies: ['#E4EDEA', '#DFEAE9'],            ridge: '#3F5F58' }
  };
  var CATEGORY_ART = { utv: 'utv', atv: 'atv', snowmobile: 'snow', jetski: 'ski' };
  var artUid = 0;

  function artSVG(category, seed) {
    var kind = CATEGORY_ART[category] || category || 'utv';
    var t = ART_THEMES[kind] || ART_THEMES.utv;
    var s = hashCode(String(seed || kind));
    var uid = 'a' + (artUid++);
    var sky = t.skies[s % t.skies.length];
    var rot = s % t.bands.length;

    var bands = '';
    for (var i = 0; i < 9; i++) {
      bands += '<rect x="0" y="' + (26 + i * 7.2) + '" width="200" height="5.4" fill="' +
        t.bands[(i + rot) % t.bands.length] + '"/>';
    }

    var fg;
    if (kind === 'ski') {
      var w = function (y, amp, op) {
        return '<path d="M0,' + y + ' q25,' + (-amp) + ' 50,0 t50,0 t50,0 t50,0 L200,125 L0,125 Z" fill="' +
          t.ridge + '" opacity="' + op + '"/>';
      };
      fg = w(96, 12, '.35') + w(106, 9, '.6') + w(116, 7, '1');
    } else {
      var p1 = 22 + (s % 32), p2 = 84 + ((s >> 5) % 38), p3 = 142 + ((s >> 11) % 30);
      var back = 'M0,125 L34,98 L72,118 L116,94 L162,120 L200,102 L200,125 Z';
      var front = 'M0,120 L' + p1 + ',68 L' + (p1 + 21) + ',95 L' + p2 + ',50 L' +
        (p2 + 25) + ',91 L' + p3 + ',72 L200,116 L200,125 L0,125 Z';
      fg = '<path d="' + back + '" fill="' + t.ridge + '" opacity=".45"/><path d="' + front + '" fill="' + t.ridge + '"/>';

      if (kind === 'snow') {
        var flakes = '';
        for (var f = 0; f < 16; f++) {
          var x = ((s >> f) % 197) + 2, y = 8 + (((s * (f + 3)) >> 4) % 74);
          flakes += '<circle cx="' + x + '" cy="' + y + '" r="' + (f % 3 === 0 ? 1.9 : 1.2) +
            '" fill="#fff" opacity=".75"/>';
        }
        fg = flakes + fg;
      } else {
        fg += '<path d="M-4,122 C40,112 58,120 96,110 S166,104 204,96" fill="none" stroke="' + sky +
          '" stroke-width="4.5" stroke-linecap="round"' +
          (kind === 'atv' ? ' stroke-dasharray="9 7"' : '') + ' opacity=".85"/>';
      }
    }

    return '<svg viewBox="0 0 200 125" preserveAspectRatio="xMidYMid slice" role="img" ' +
      'aria-label="' + kind + ' illustration" xmlns="http://www.w3.org/2000/svg">' +
      '<defs><clipPath id="' + uid + '"><circle cx="100" cy="90" r="64"/></clipPath></defs>' +
      '<rect width="200" height="125" fill="' + sky + '"/>' +
      '<g clip-path="url(#' + uid + ')">' + bands + '</g>' + fg + '</svg>';
  }

  /** The card image: a real photo when there is one, art otherwise. */
  function machineImage(m) {
    var photos = m.photos || [];
    var primary = photos.filter(function (p) { return p.primary; })[0] || photos[0];
    if (primary && primary.url) {
      return '<img src="' + escapeHtml(primary.url) + '" alt="' +
        escapeHtml(primary.alt || m.display_name) + '" loading="lazy">';
    }
    return artSVG(m.category, m.code);
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  global.Booking = {
    init: init, restore: restore,
    // data
    getTenant: getTenant, getMachines: getMachines, getAddons: getAddons, getWaiver: getWaiver,
    getAvailability: getAvailability, loadContext: loadContext, refreshAvailability: refreshAvailability,
    machineById: machineById,
    // writes (all via Edge Functions)
    createBooking: createBooking, cancelBooking: cancelBooking,
    rescheduleBooking: rescheduleBooking, previewCancellation: previewCancellation,
    myBookings: myBookings,
    // auth
    session: session, signedInEmail: signedInEmail, signOut: signOut,
    sendEmailCode: sendEmailCode, verifyEmailCode: verifyEmailCode,
    // pricing
    quote: quote, bps: bps,
    // art
    artSVG: artSVG, machineImage: machineImage, hashCode: hashCode,
    // helpers
    iso: iso, fromISO: fromISO, addDays: addDays, eachDay: eachDay, dayCount: dayCount,
    fmtDate: fmtDate, fmtRange: fmtRange, money: money, money0: money0, escapeHtml: escapeHtml,
    on: on, emit: emit,
    get config() { return cfg; }
  };
})(typeof window !== 'undefined' ? window : this);
