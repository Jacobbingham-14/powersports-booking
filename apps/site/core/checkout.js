/* ============================================================
   CHECKOUT — the four-step flow, in a modal.

   One implementation, rendered wherever it is asked to go. On the
   operator's own site it opens as an overlay inside the widget's
   Shadow DOM, so the customer never leaves their domain; on the
   booking site it opens against document.body. Same code, same
   prices, same gates.

   WAIVER BEFORE PAYMENT is enforced in two places, and only one of
   them is here. These three gates — scrolled to the end, real ink
   on the canvas, box ticked — are the UX. The rule is in the
   database: app.create_booking() refuses a web booking with no
   signature, and check_in_booking() refuses to release a machine
   without one. This screen is the polite version.

   CARD DETAILS NEVER REACH OUR SERVERS. The booking is created
   first, the Edge Function returns a Stripe client secret, and
   Stripe Elements takes the card straight from the browser to
   Stripe. The booking becomes confirmed only when the webhook says
   the payment succeeded.
   ============================================================ */
(function (global) {
  'use strict';

  var STRIPE_JS = 'https://js.stripe.com/v3/';

  function esc(s) { return global.Booking.escapeHtml(s); }

  /* Brand tokens from the tenant row, mapped onto the design
     system's variable names. This is why one stylesheet can wear
     any operator. */
  function brandVars(b) {
    b = b || {};
    return ':host{' +
      (b.primary ? '--sage-dark:' + b.primary + ';--sage-deep:' + b.primary + ';' : '') +
      (b.accent ? '--amber:' + b.accent + ';' : '') +
      (b.ink ? '--ink:' + b.ink + ';' : '') +
      (b.paper ? '--paper:' + b.paper + ';' : '') +
      (b.surface ? '--white:' + b.surface + ';' : '') +
      (b.line ? '--line:' + b.line + ';' : '') +
      (b.fontDisplay ? "--font-display:'" + b.fontDisplay + "',Impact,sans-serif;" : '') +
      (b.fontUi ? "--font-ui:'" + b.fontUi + "',sans-serif;" : '') +
      (b.fontBody ? "--font-body:'" + b.fontBody + "',system-ui,sans-serif;" : '') +
      '}';
  }

  var OVERLAY_CSS = [
    '.co-ov{position:fixed;inset:0;z-index:2147483000;background:rgba(20,26,24,.62);',
    '  display:flex;align-items:flex-start;justify-content:center;padding:22px 14px;overflow-y:auto;',
    '  -webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px);}',
    '.co-md{background:var(--paper);width:100%;max-width:580px;border-radius:var(--r-lg);',
    '  box-shadow:0 24px 70px rgba(0,0,0,.45);overflow:hidden;margin:auto;}',
    '.co-hd{display:flex;align-items:flex-start;gap:12px;padding:16px 18px;background:var(--sage-dark);color:#fff;}',
    '.co-hd h2{font-family:var(--font-display);font-size:24px;font-weight:400;line-height:1;margin:0;}',
    '.co-hd p{font-size:14px;opacity:.8;margin:2px 0 0;}',
    '.co-x{margin-left:auto;flex:none;width:34px;height:34px;border-radius:var(--r);cursor:pointer;',
    '  background:rgba(255,255,255,.14);border:0;color:#fff;font-size:17px;line-height:1;}',
    '.co-x:hover{background:rgba(255,255,255,.26);}',
    '.co-bd{padding:16px 18px 20px;}',
    '.co-foot{display:flex;align-items:center;gap:12px;margin-top:18px;padding-top:14px;border-top:1px solid var(--line);}',
    '.co-foot .grow{margin-left:auto;text-align:right;}',
    '.co-foot b{font-family:var(--font-display);font-size:24px;line-height:1;display:block;}',
    '.co-foot span{font-family:var(--font-ui);font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);}',
    '.co-mach{display:flex;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line);}',
    '.co-mach:last-child{border-bottom:0;}',
    '.co-mach svg,.co-mach img{width:56px;height:36px;border-radius:var(--r-sm);object-fit:cover;flex:none;}',
    '.co-mach b{display:block;font-family:var(--font-ui);font-size:15px;}',
    '.co-mach span{font-size:14px;color:var(--muted);}',
    '.co-rider{display:grid;grid-template-columns:1fr 150px;gap:10px;align-items:end;margin-bottom:8px;}',
    '#pay-element{margin-top:12px;}',
    '@media(max-width:560px){.co-ov{padding:0;}.co-md{max-width:none;min-height:100%;border-radius:0;}',
    '  .co-rider{grid-template-columns:1fr;}}'
  ].join('\n');

  /* The design system, fetched once and rewritten so it works
     inside a shadow root (:root does not cross that boundary). */
  var cssCache = null;
  function designSystem(baseUrl) {
    if (cssCache) return Promise.resolve(cssCache);
    return fetch(baseUrl + 'styles.css')
      .then(function (r) { return r.text(); })
      .then(function (t) { cssCache = t.replace(/:root\b/g, ':host'); return cssCache; })
      .catch(function () { return ''; });
  }

  function loadStripeJs() {
    if (global.Stripe) return Promise.resolve(global.Stripe);
    return new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[src="' + STRIPE_JS + '"]');
      if (existing) {
        existing.addEventListener('load', function () { resolve(global.Stripe); });
        return;
      }
      var el = document.createElement('script');
      el.src = STRIPE_JS;
      el.onload = function () { resolve(global.Stripe); };
      el.onerror = function () { reject(new Error('could not load Stripe.js')); };
      document.head.appendChild(el);
    });
  }

  /* ── signature pad ─────────────────────────────────────────── */
  function signaturePad(canvas) {
    var ctx = canvas.getContext('2d'), drawing = false, inked = false;
    function size() {
      var r = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
      canvas.width = r.width * dpr; canvas.height = r.height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#1F2933';
    }
    setTimeout(size, 0);
    function pt(e) { var r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
    canvas.addEventListener('pointerdown', function (e) {
      drawing = true; canvas.setPointerCapture(e.pointerId);
      var p = pt(e); ctx.beginPath(); ctx.moveTo(p.x, p.y); e.preventDefault();
    });
    canvas.addEventListener('pointermove', function (e) {
      if (!drawing) return;
      var p = pt(e); ctx.lineTo(p.x, p.y); ctx.stroke();
      inked = true; e.preventDefault();
      canvas.dispatchEvent(new CustomEvent('inked', { bubbles: true }));
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (ev) {
      canvas.addEventListener(ev, function () { drawing = false; });
    });
    return {
      hasInk: function () { return inked; },
      clear: function () { ctx.clearRect(0, 0, canvas.width, canvas.height); inked = false; },
      toDataURL: function () { return canvas.toDataURL('image/png'); }
    };
  }

  /* ============================================================
     open({ root, baseUrl, ctx, lines, riders, onBooked })

     `lines` is an array of { machine_id, start, end } — one entry
     per machine. A family taking three machines is ONE booking,
     one waiver, one payment, one confirmation.
     ============================================================ */
  function open(opts) {
    var B = global.Booking;
    var ctx = opts.ctx, tenant = ctx.tenant;
    var lines = opts.lines.slice();

    var draft = {
      lines: lines,
      riders: opts.riders || 1,
      addons: [],
      damageWaiver: false,
      name: '', phone: '', email: '',
      riderList: [],
      signature: null,
      note: ''
    };

    var step = 1;
    var host = null;
    var pad = null;
    var booking = null;      // set once create-booking has run
    var stripe = null, elements = null;
    /* One key for the whole modal session: a double-tapped Confirm
       returns the same booking rather than holding the machines
       twice. */
    var idempotencyKey = 'co-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);

    function q() { return B.quote(ctx, draft); }

    designSystem(opts.baseUrl).then(function (css) {
      host = document.createElement('div');
      host.className = 'co-host';
      var sr = host.attachShadow({ mode: 'open' });
      sr.innerHTML = '<style>' + css + '\n' + brandVars(tenant.brand) + '\n' + OVERLAY_CSS + '</style>' +
        '<div class="co-ov"><div class="co-md" role="dialog" aria-modal="true" aria-label="Book"></div></div>';
      (opts.root || document.body).appendChild(host);
      host.__sr = sr;

      var prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      host.__restore = function () { document.body.style.overflow = prevOverflow; };

      sr.querySelector('.co-ov').addEventListener('click', function (e) {
        if (e.target === sr.querySelector('.co-ov')) close();
      });
      document.addEventListener('keydown', onKey);
      render();
    });

    function onKey(e) { if (e.key === 'Escape' && step < 4) close(); }

    function close() {
      document.removeEventListener('keydown', onKey);
      if (host) { host.__restore && host.__restore(); host.remove(); host = null; }
    }

    function $(sel) { return host.__sr.querySelector(sel); }
    function $$(sel) { return Array.prototype.slice.call(host.__sr.querySelectorAll(sel)); }

    function stepper() {
      var labels = ['Trip', 'Riders', 'Waiver', 'Payment'];
      return '<div class="stepper">' + labels.map(function (l, i) {
        var n = i + 1;
        var cls = n < step ? 'stepper__i--done' : n === step ? 'stepper__i--now' : '';
        return '<div class="stepper__i ' + cls + '"><div class="stepper__bar"></div><span>' +
          n + '. ' + l + '</span></div>';
      }).join('') + '</div>';
    }

    function headerDates() {
      var starts = draft.lines.map(function (l) { return l.start; }).sort();
      var ends = draft.lines.map(function (l) { return l.end; }).sort();
      return B.fmtRange(starts[0], ends[ends.length - 1]);
    }

    function render() {
      var Q = q();
      $('.co-md').innerHTML =
        '<div class="co-hd"><div>' +
        '<h2>' + esc(draft.lines.length === 1
          ? B.machineById(ctx, draft.lines[0].machine_id).display_name
          : draft.lines.length + ' machines') + '</h2>' +
        '<p>' + esc(headerDates()) + ' · ' + Q.trip_days + ' day' + (Q.trip_days === 1 ? '' : 's') + '</p>' +
        '</div><button class="co-x" id="x" aria-label="Close">✕</button></div>' +
        '<div class="co-bd">' + stepper() +
        [stepTrip, stepRiders, stepWaiver, stepPay][step - 1](Q) + '</div>';
      $('#x').addEventListener('click', close);
      [wireTrip, wireRiders, wireWaiver, wirePay][step - 1](Q);
      $('.co-ov').scrollTop = 0;
    }

    function foot(Q, label, id, backable, disabled) {
      return '<div class="co-foot">' +
        (backable ? '<button class="btn btn--ghost btn--sm" id="back">← Back</button>' : '') +
        '<span class="grow"><b>' + B.money(Q.total_cents) + '</b><span>Due today</span></span>' +
        '<button class="btn btn--amber" id="' + id + '"' + (disabled ? ' disabled' : '') + '>' +
        label + '</button></div>';
    }

    /* ── 1 · trip ────────────────────────────────────────────── */
    function stepTrip(Q) {
      var maxSeats = draft.lines.reduce(function (sum, l) {
        var m = B.machineById(ctx, l.machine_id);
        return sum + (m ? m.seats : 1);
      }, 0);

      var slot = (tenant.slot_times || {}).full_day || {};

      return '<p class="lede">Pickup from ' + esc(slot.start || '8:00') +
        ', back by ' + esc(slot.end || '18:00') + ' on your return day.</p>' +

        '<div class="panel mt-m"><div class="panel__hd"><span class="eyebrow">Your machines</span></div>' +
        draft.lines.map(function (l) {
          var m = B.machineById(ctx, l.machine_id);
          return '<div class="co-mach">' + B.machineImage(m) +
            '<span style="flex:1"><b>' + esc(m.display_name) + '</b>' +
            '<span>' + esc(B.fmtRange(l.start, l.end)) + ' · ' +
            B.money0(m.day_rate_cents) + '/day</span></span>' +
            (draft.lines.length > 1
              ? '<button class="btn btn--quiet btn--sm" data-drop="' + esc(m.id) + '">Remove</button>'
              : '') + '</div>';
        }).join('') + '</div>' +

        '<div class="field mt-m"><label for="riders">How many riders</label>' +
        '<select class="select" id="riders">' +
        Array.apply(null, { length: Math.max(maxSeats, 1) }).map(function (_, i) {
          var n = i + 1;
          return '<option value="' + n + '"' + (n === draft.riders ? ' selected' : '') + '>' +
            n + ' rider' + (n > 1 ? 's' : '') + '</option>';
        }).join('') + '</select>' +
        '<p class="field__hint">Total across all machines. Seats available: ' + maxSeats + '.</p></div>' +

        (ctx.addons && ctx.addons.length
          ? '<span class="eyebrow">Add-ons</span><div class="mt-s">' +
            ctx.addons.map(function (a) {
              var chosen = draft.addons.filter(function (x) { return x.key === a.key; })[0];
              return '<label class="check ' + (chosen ? 'check--on' : '') + '" data-addon="' + esc(a.key) + '">' +
                '<input type="checkbox" ' + (chosen ? 'checked' : '') + '>' +
                '<span style="flex:1"><b>' + esc(a.label) + '</b>' +
                (a.note ? '<p>' + esc(a.note) + '</p>' : '') + '</span>' +
                '<span style="font-weight:700;white-space:nowrap">' + B.money0(a.unit_cents) +
                '<span class="small">' + basisLabel(a.basis) + '</span></span></label>';
            }).join('') + '</div>'
          : '') +

        /* Only offered when the operator has actually enabled the
           product. Nothing here advertises what cannot be sold. */
        (tenant.damage_waiver_enabled
          ? '<label class="check mt-s ' + (draft.damageWaiver ? 'check--on' : '') + '" id="dw">' +
            '<input type="checkbox" ' + (draft.damageWaiver ? 'checked' : '') + '>' +
            '<span style="flex:1"><b>Damage waiver</b>' +
            '<p>Caps what you owe for damage instead of the full ' +
            B.money0(Q.deposit_cents) + ' hold.</p></span>' +
            '<span style="font-weight:700;white-space:nowrap">' +
            B.money0(damageWaiverPerDay()) + '<span class="small"> /day</span></span></label>'
          : '') +

        foot(Q, 'Continue', 'next', false);
    }

    function damageWaiverPerDay() {
      return draft.lines.reduce(function (sum, l) {
        var m = B.machineById(ctx, l.machine_id);
        return sum + (m ? m.damage_waiver_cents_per_day : 0);
      }, 0);
    }

    function basisLabel(basis) {
      return basis === 'per_day' ? ' /day' : basis === 'per_rider_day' ? ' /rider/day' : ' /trip';
    }

    function wireTrip() {
      $('#riders').addEventListener('change', function (e) {
        draft.riders = +e.target.value;
        syncRiderList();
        render();
      });
      $$('[data-addon]').forEach(function (el) {
        el.addEventListener('change', function () {
          var key = el.getAttribute('data-addon');
          var i = draft.addons.findIndex(function (x) { return x.key === key; });
          var a = ctx.addons.filter(function (x) { return x.key === key; })[0];
          if (i > -1) draft.addons.splice(i, 1);
          else draft.addons.push({ key: key, quantity: a.basis === 'per_rider_day' ? 1 : 1 });
          render();
        });
      });
      $$('[data-drop]').forEach(function (el) {
        el.addEventListener('click', function () {
          var id = el.getAttribute('data-drop');
          draft.lines = draft.lines.filter(function (l) { return l.machine_id !== id; });
          if (opts.onLinesChanged) opts.onLinesChanged(draft.lines);
          render();
        });
      });
      if ($('#dw')) {
        $('#dw').addEventListener('change', function () { draft.damageWaiver = !draft.damageWaiver; render(); });
      }
      $('#next').addEventListener('click', function () { step = 2; syncRiderList(); render(); });
    }

    /* ── 2 · riders ──────────────────────────────────────────── */
    function syncRiderList() {
      while (draft.riderList.length < draft.riders) {
        draft.riderList.push({ full_name: '', date_of_birth: '' });
      }
      draft.riderList.length = draft.riders;
    }

    function minAgeNote() {
      var ages = tenant.min_operator_age || {};
      var needed = {};
      draft.lines.forEach(function (l) {
        var m = B.machineById(ctx, l.machine_id);
        if (m && ages[m.category]) needed[ages[m.category]] = true;
      });
      var values = Object.keys(needed).map(Number);
      if (!values.length) return '';
      return '<p class="field__hint">Minimum operator age for what you have chosen: ' +
        Math.max.apply(null, values) + '. Bring ID — we check it at the counter.</p>';
    }

    function stepRiders(Q) {
      return '<p class="lede">No account, no password. We use this to reach you about the rental.</p>' +
        '<div class="field mt-m"><label for="n">Name on the reservation</label>' +
        '<input class="input" id="n" autocomplete="name" value="' + esc(draft.name) + '"></div>' +
        '<div class="field"><label for="em">Email</label>' +
        '<input class="input" id="em" type="email" autocomplete="email" value="' + esc(draft.email) + '">' +
        '<p class="field__hint">Your confirmation and a copy of the signed waiver go here.</p></div>' +
        '<div class="field"><label for="p">Mobile number</label>' +
        '<input class="input" id="p" type="tel" inputmode="numeric" autocomplete="tel" value="' + esc(draft.phone) + '">' +
        '<p class="field__hint">Pickup, returns or weather. No marketing, and no texts — we call.</p></div>' +

        '<span class="eyebrow">Riders</span>' + minAgeNote() +
        '<div class="mt-s">' + draft.riderList.map(function (r, i) {
          return '<div class="co-rider">' +
            '<div class="field" style="margin:0"><label for="rn' + i + '">' +
            (i === 0 ? 'Rider 1 (that\'s you)' : 'Rider ' + (i + 1)) + '</label>' +
            '<input class="input" id="rn' + i + '" data-rider-name="' + i + '" value="' + esc(r.full_name) + '"></div>' +
            '<div class="field" style="margin:0"><label for="rd' + i + '">Date of birth</label>' +
            '<input class="input" id="rd' + i + '" type="date" data-rider-dob="' + i + '" value="' + esc(r.date_of_birth) + '"></div>' +
            '</div>';
        }).join('') + '</div>' +

        '<div class="field mt-m"><label for="note">Anything we should know? (optional)</label>' +
        '<textarea class="input" id="note" rows="2">' + esc(draft.note) + '</textarea></div>' +
        '<p class="field__err sr" id="err">Check the highlighted fields</p>' +
        foot(Q, 'Continue to waiver', 'next', true);
    }

    function wireRiders() {
      $('#back').addEventListener('click', function () { step = 1; render(); });
      $$('[data-rider-name]').forEach(function (el) {
        el.addEventListener('input', function () {
          draft.riderList[+el.getAttribute('data-rider-name')].full_name = el.value;
        });
      });
      $$('[data-rider-dob]').forEach(function (el) {
        el.addEventListener('input', function () {
          draft.riderList[+el.getAttribute('data-rider-dob')].date_of_birth = el.value;
        });
      });

      $('#next').addEventListener('click', function () {
        draft.name = $('#n').value.trim();
        draft.email = $('#em').value.trim();
        draft.phone = $('#p').value.replace(/\D/g, '');
        draft.note = $('#note').value.trim();

        var emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(draft.email);
        var nameOk = draft.name.length >= 2;
        var phoneOk = draft.phone.length === 0 || draft.phone.length === 10;

        $('#n').classList.toggle('input--err', !nameOk);
        $('#em').classList.toggle('input--err', !emailOk);
        $('#p').classList.toggle('input--err', !phoneOk);

        // The first rider defaults to the person booking.
        if (!draft.riderList[0].full_name) draft.riderList[0].full_name = draft.name;

        var ridersOk = true;
        draft.riderList.forEach(function (r, i) {
          var ok = r.full_name.trim().length >= 2 && /^\d{4}-\d{2}-\d{2}$/.test(r.date_of_birth);
          if (!ok) ridersOk = false;
          var nameEl = $('#rn' + i), dobEl = $('#rd' + i);
          if (nameEl) nameEl.classList.toggle('input--err', r.full_name.trim().length < 2);
          if (dobEl) dobEl.classList.toggle('input--err', !/^\d{4}-\d{2}-\d{2}$/.test(r.date_of_birth));
        });

        var bad = !nameOk || !emailOk || !phoneOk || !ridersOk;
        $('#err').classList.toggle('sr', !bad);
        if (!bad) { step = 3; render(); }
      });
    }

    /* ── 3 · waiver ──────────────────────────────────────────── */
    function stepWaiver(Q) {
      if (!ctx.waiver) {
        return '<div class="panel panel--flash mt-m"><p>This operator has not published a rental ' +
          'agreement yet, so we cannot take a booking online. Please call to reserve.</p></div>' +
          '<div class="co-foot"><button class="btn btn--ghost btn--sm" id="back">← Back</button></div>';
      }
      return '<p class="lede">Required before payment — no card is taken against an unsigned rental.</p>' +
        '<div class="waiver__doc mt-m" id="doc" tabindex="0">' +
        '<h4>' + esc(ctx.waiver.title) + '</h4>' +
        (ctx.waiver.body || []).map(function (s) {
          return '<h5>' + esc(s.heading) + '</h5><p>' + esc(s.body) + '</p>';
        }).join('') +
        '<p class="small">Version ' + esc(ctx.waiver.version) + '</p>' +
        '</div><p class="field__hint mt-s" id="note">Scroll to the bottom to enable signing.</p>' +
        '<div class="sig mt-m" id="sigWrap"><canvas id="sig" aria-label="Signature area"></canvas>' +
        '<div class="sig__line"></div><div class="sig__hint" id="hint">Sign here</div></div>' +
        '<div class="flexrow mt-s"><button class="btn btn--quiet btn--sm" id="clear">Clear</button></div>' +
        '<label class="check mt-m" id="agreeBox"><input type="checkbox" id="agree" disabled>' +
        '<span><b>I have read and agree to the rental agreement above' +
        (tenant.waiver_signing_mode === 'party' ? ', on behalf of every rider in my party' : '') +
        '.</b></span></label>' +
        foot(Q, 'Continue to payment', 'next', true);
    }

    function wireWaiver() {
      $('#back').addEventListener('click', function () { step = 2; render(); });
      if (!ctx.waiver) return;

      var read = false;
      var doc = $('#doc');
      function checkRead() {
        if (read) return;
        if (doc.scrollTop + doc.clientHeight >= doc.scrollHeight - 12) {
          read = true;
          $('#note').textContent = '✓ Agreement read in full.';
          $('#agree').disabled = false;
          gate();
        }
      }
      doc.addEventListener('scroll', checkRead);
      setTimeout(checkRead, 0);   // a short agreement on a tall screen is already read

      pad = signaturePad($('#sig'));
      $('#sig').addEventListener('inked', function () {
        $('#sigWrap').classList.add('sig--signed');
        $('#hint').style.display = 'none';
        gate();
      });
      $('#clear').addEventListener('click', function () {
        pad.clear();
        $('#sigWrap').classList.remove('sig--signed');
        $('#hint').style.display = '';
        gate();
      });
      $('#agree').addEventListener('change', function () {
        $('#agreeBox').classList.toggle('check--on', $('#agree').checked);
        gate();
      });
      function gate() { $('#next').disabled = !(read && pad.hasInk() && $('#agree').checked); }
      gate();

      $('#next').addEventListener('click', function () {
        draft.signature = pad.toDataURL();
        step = 4;
        render();
      });
    }

    /* ── 4 · payment ─────────────────────────────────────────── */
    function stepPay(Q) {
      return '<div class="sms">✓ Waiver signed by <b>' + esc(draft.name) + '</b>.</div>' +
        '<div class="lines mt-m">' +
        Q.items.map(function (it) {
          return '<div class="lines__row"><span>' + esc(it.machine.display_name) + ' · ' +
            B.money0(it.machine.day_rate_cents) + ' × ' + it.days + ' day' + (it.days === 1 ? '' : 's') +
            '</span><span>' + B.money(it.rental_cents) + '</span></div>';
        }).join('') +
        (Q.discount_cents
          ? '<div class="lines__row lines__row--credit"><span>Multi-day discount</span><span>−' +
            B.money(Q.discount_cents) + '</span></div>' : '') +
        Q.addons.map(function (a) {
          return '<div class="lines__row"><span>' + esc(a.label) + '</span><span>' +
            B.money(a.amount_cents) + '</span></div>';
        }).join('') +
        (Q.damage_waiver_cents
          ? '<div class="lines__row"><span>Damage waiver</span><span>' +
            B.money(Q.damage_waiver_cents) + '</span></div>' : '') +
        (Q.tax_cents
          ? '<div class="lines__row lines__row--muted"><span>Tax</span><span>' +
            B.money(Q.tax_cents) + '</span></div>' : '') +
        '</div><hr class="hr">' +
        '<div class="lines__total"><span>Charged today</span><b>' + B.money(Q.total_cents) + '</b></div>' +
        (Q.deposit_cents
          ? '<p class="deposit-note mt-m">Plus a <b>' + B.money0(Q.deposit_cents) +
            ' authorization hold</b> at pickup — held, not charged.</p>' : '') +
        '<div id="pay-status" class="field__hint mt-m">Preparing secure payment…</div>' +
        '<div id="pay-element"></div>' +
        '<p class="field__err sr" id="payErr"></p>' +
        foot(Q, 'Confirm & pay ' + B.money(Q.total_cents), 'next', true, true);
    }

    function showPayError(message) {
      $('#payErr').textContent = message;
      $('#payErr').classList.remove('sr');
    }

    /* Machine-readable codes from the database, translated to copy
       HERE — the database never dictates prose. */
    var ERROR_COPY = {
      dates_taken: 'Someone just booked one of those machines. Close this and pick again — nothing has been charged.',
      price_changed: 'The price changed while you were booking. Close this and start again; nothing has been charged.',
      machine_unavailable: 'One of those machines has just come off the line. Close this and pick again.',
      rider_too_young: 'A rider is under the minimum age for one of these machines.',
      dates_in_past: 'Those dates have passed. Close this and pick again.',
      waiver_signature_missing: 'The signature did not come through. Go back a step and sign again.',
      bad_signature_image: 'The signature did not come through. Go back a step and sign again.'
    };

    function wirePay(Q) {
      $('#back').addEventListener('click', function () {
        // Going back after the booking exists would strand a hold,
        // so this is only offered before it is created.
        if (booking) return;
        step = 3;
        render();
      });

      /* Create the booking FIRST. From here the machines are held
         for the tenant's hold window, and the customer's card is
         only asked for against a reservation that exists. */
      B.createBooking({
        tenant_slug: ctx.slug,
        source: opts.source || 'web',
        idempotency_key: idempotencyKey,
        client_total_cents: Q.total_cents,
        rider_count: draft.riders,
        customer: { full_name: draft.name, email: draft.email, phone: draft.phone || null },
        customer_note: draft.note || null,
        lines: draft.lines.map(function (l) {
          return { machine_id: l.machine_id, start_date: l.start, end_date: l.end };
        }),
        addons: draft.addons,
        damage_waiver: draft.damageWaiver,
        riders: draft.riderList.map(function (r, i) {
          return { full_name: r.full_name, date_of_birth: r.date_of_birth, is_primary: i === 0 };
        }),
        waiver: {
          document_id: ctx.waiver.id,
          signature_data_url: draft.signature,
          signer_name: draft.name
        }
      }).then(function (result) {
        booking = result;

        if (!result.payment) {
          // The operator has not finished connecting Stripe. Say so
          // plainly rather than showing a card form that cannot work.
          $('#pay-status').textContent = '';
          $('#pay-element').innerHTML =
            '<div class="panel panel--flash"><p><b>Held for you — ' + esc(result.code) + '</b></p>' +
            '<p class="small">Online payment is not switched on for this operator yet. ' +
            'Call ' + esc((tenant.contact || {}).phone || 'the shop') +
            ' to pay and confirm; the machines are held until then.</p></div>';
          $('#next').textContent = 'Done';
          $('#next').disabled = false;
          $('#next').addEventListener('click', function () { done(result, 'held'); });
          return;
        }

        return loadStripeJs().then(function (Stripe) {
          stripe = Stripe(result.payment.publishable_key, {
            stripeAccount: result.payment.stripe_account
          });
          elements = stripe.elements({
            clientSecret: result.payment.client_secret,
            appearance: {
              theme: 'flat',
              variables: {
                colorPrimary: (tenant.brand || {}).primary || '#3F5F58',
                borderRadius: '8px',
                fontFamily: 'inherit'
              }
            }
          });
          var paymentElement = elements.create('payment', { layout: 'tabs' });
          paymentElement.mount($('#pay-element'));
          paymentElement.on('ready', function () {
            $('#pay-status').textContent = '🔒 Card details go straight to Stripe. They never touch our servers.';
            $('#next').disabled = false;
          });

          $('#next').addEventListener('click', payNow);
        });
      }).catch(function (err) {
        $('#pay-status').textContent = '';
        showPayError(ERROR_COPY[err.code] || ERROR_COPY[err.message] ||
          'We could not hold that booking. Please call to reserve — nothing has been charged.');
      });

      function payNow() {
        var btn = $('#next');
        btn.disabled = true;
        btn.textContent = 'Paying…';
        $('#payErr').classList.add('sr');

        stripe.confirmPayment({ elements: elements, redirect: 'if_required' })
          .then(function (result) {
            if (result.error) {
              btn.disabled = false;
              btn.textContent = 'Confirm & pay ' + B.money(Q.total_cents);
              showPayError(result.error.message || 'That card was declined. Try another.');
              return;
            }
            done(booking, 'paid');
          });
      }
    }

    /* ── confirmation ────────────────────────────────────────── */
    function done(result, outcome) {
      $('.co-md').innerHTML =
        '<div class="co-hd"><div><h2>You\'re on the books</h2>' +
        '<p>' + esc(headerDates()) + '</p></div>' +
        '<button class="co-x" id="x" aria-label="Close">✕</button></div>' +
        '<div class="co-bd" style="text-align:center">' +
        '<div class="confirm__seal">✓</div>' +
        '<p class="lede">' + draft.lines.length + ' machine' + (draft.lines.length === 1 ? '' : 's') +
        ' · ' + draft.riders + ' rider' + (draft.riders === 1 ? '' : 's') + '</p>' +
        '<div class="mt-m"><span class="code">' + esc(result.code) + '</span></div>' +
        (outcome === 'paid'
          ? '<p class="small mt-s">Payment received. We\'ll email your confirmation and a copy of ' +
            'your signed waiver to ' + esc(draft.email) + '.</p>'
          : '<p class="small mt-s">Machines held. Payment still to come.</p>') +
        '<button class="btn btn--amber btn--block mt-l" id="fin">Done</button></div>';
      $('#x').addEventListener('click', finish);
      $('#fin').addEventListener('click', finish);
      function finish() {
        close();
        if (opts.onBooked) opts.onBooked(result, outcome);
      }
    }
  }

  global.Checkout = {
    open: open,
    designSystem: designSystem,
    brandVars: brandVars
  };
})(typeof window !== 'undefined' ? window : this);
