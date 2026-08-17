/* ============================================================
   TALUS CHECKOUT — the four-step flow, in a modal.

   One implementation, rendered wherever it's asked to go. On the
   operator's site it opens as an overlay inside the widget's Shadow
   DOM, so the customer never leaves his domain.

   Everything visible here is the real design system: styles.css is
   injected into the shadow root with :root rewritten to :host, then
   the tenant's brand overrides the tokens. These are the same
   .panel/.field/.btn/.stepper components the booking site uses, not
   copies of them.

   Waiver before payment is enforced by three gates, not by ordering:
   the agreement must be scrolled to the end, the signature canvas
   must hold real ink, and the box must be ticked.
   ============================================================ */
(function (global) {
  'use strict';

  var WAIVER = [
    ['Assumption of risk',
     'Operating an off-highway vehicle or personal watercraft is a hazardous activity. Risks include collision, rollover, ejection, drowning, terrain and weather hazards, mechanical failure, and the conduct of other participants. I understand these risks cannot be eliminated and I accept them knowingly and voluntarily.'],
    ['Release of liability',
     'I release the operator, its owners, employees, and agents from all claims arising out of my use of the equipment, including claims based on ordinary negligence. This release binds my heirs and personal representatives.'],
    ['Operator requirements',
     'I certify that every operator holds a valid driver license, meets the posted minimum age for the machine reserved, and is not under the influence of alcohol, cannabis, or any impairing substance during the rental period. Helmets are required on all ATVs, UTVs, and snowmobiles.'],
    ['Damage responsibility',
     'I am responsible for damage to the equipment during my rental period up to the full replacement value, less any amount covered by the optional damage waiver purchased at checkout. A refundable deposit hold is placed on my card and released within 5 business days of an undamaged return.'],
    ['Route and conduct',
     'I will stay on designated routes, respect all closures and private property, pack out what I pack in, and return the equipment by the agreed time. Late returns are billed at the hourly rate.'],
    ['Electronic signature',
     'By signing below I confirm I have read this agreement in full, that I am at least 18 years old, and that I am signing on behalf of every rider in my party. My electronic signature has the same legal effect as ink.']
  ];
  var WAIVER_VERSION = 'v1-2026-08';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* Brand tokens from the tenant row, mapped onto the design system's
     variable names. This is why one stylesheet can wear any operator. */
  function brandVars(b) {
    b = b || {};
    return ':host{' +
      (b.primary ? '--sage-dark:' + b.primary + ';--sage-deep:' + b.primary + ';' : '') +
      (b.accent  ? '--amber:' + b.accent + ';' : '') +
      (b.ink     ? '--ink:' + b.ink + ';' : '') +
      (b.paper   ? '--paper:' + b.paper + ';' : '') +
      (b.surface ? '--white:' + b.surface + ';' : '') +
      (b.line    ? '--line:' + b.line + ';' : '') +
      (b.fontDisplay ? "--font-display:'" + b.fontDisplay + "',Impact,sans-serif;" : '') +
      (b.fontUi      ? "--font-ui:'" + b.fontUi + "',sans-serif;" : '') +
      (b.fontBody    ? "--font-body:'" + b.fontBody + "',system-ui,sans-serif;" : '') +
      '}';
  }

  var OVERLAY_CSS = [
    '.tc-ov{position:fixed;inset:0;z-index:2147483000;background:rgba(20,26,24,.62);',
    '  display:flex;align-items:flex-start;justify-content:center;padding:22px 14px;overflow-y:auto;',
    '  -webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px);}',
    '.tc-md{background:var(--paper);width:100%;max-width:560px;border-radius:var(--r-lg);',
    '  box-shadow:0 24px 70px rgba(0,0,0,.45);overflow:hidden;margin:auto;}',
    '.tc-hd{display:flex;align-items:flex-start;gap:12px;padding:16px 18px;background:var(--sage-dark);color:#fff;}',
    '.tc-hd h2{font-family:var(--font-display);font-size:24px;font-weight:400;line-height:1;margin:0;}',
    '.tc-hd p{font-size:14px;opacity:.8;margin:2px 0 0;}',
    '.tc-x{margin-left:auto;flex:none;width:34px;height:34px;border-radius:var(--r);cursor:pointer;',
    '  background:rgba(255,255,255,.14);border:0;color:#fff;font-size:17px;line-height:1;}',
    '.tc-x:hover{background:rgba(255,255,255,.26);}',
    '.tc-bd{padding:16px 18px 20px;}',
    '.tc-foot{display:flex;align-items:center;gap:12px;margin-top:18px;padding-top:14px;border-top:1px solid var(--line);}',
    '.tc-foot .grow{margin-left:auto;text-align:right;}',
    '.tc-foot b{font-family:var(--font-display);font-size:24px;line-height:1;display:block;}',
    '.tc-foot span{font-family:var(--font-ui);font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);}',
    '@media(max-width:560px){.tc-ov{padding:0;}.tc-md{max-width:none;min-height:100%;border-radius:0;}}'
  ].join('\n');

  var cssCache = null;
  function designSystem(baseUrl) {
    if (cssCache) return Promise.resolve(cssCache);
    return fetch(baseUrl + 'styles.css')
      .then(function (r) { return r.text(); })
      .then(function (t) {
        // :root does not cross a shadow boundary; :host does.
        cssCache = t.replace(/:root\b/g, ':host');
        return cssCache;
      })
      .catch(function () { return ''; });   // degrade to the widget's own styles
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
     open({ root, baseUrl, ctx, machine, start, end, riders, onBooked })
     ============================================================ */
  function open(opts) {
    var T = global.TalusCore;
    var ctx = opts.ctx, tenant = ctx.tenant, m = opts.machine;
    var draft = {
      start: opts.start, end: opts.end, riders: opts.riders || 1,
      addons: [], insurance: true,
      name: '', phone: '', email: '',
      signature: null, signedAt: null
    };
    var step = 1, host = null, pad = null;

    function q() { return T.quote(m, draft, tenant, ctx.rules); }

    designSystem(opts.baseUrl).then(function (css) {
      host = document.createElement('div');
      host.className = 'tc-host';
      var sr = host.attachShadow({ mode: 'open' });
      sr.innerHTML = '<style>' + css + '\n' + brandVars(tenant.brand) + '\n' + OVERLAY_CSS + '</style>' +
                     '<div class="tc-ov"><div class="tc-md" role="dialog" aria-modal="true" aria-label="Book this machine"></div></div>';
      (opts.root || document.body).appendChild(host);
      host.__sr = sr;

      // stop the page behind from scrolling under the overlay
      var prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      host.__restore = function () { document.body.style.overflow = prevOverflow; };

      sr.querySelector('.tc-ov').addEventListener('click', function (e) {
        if (e.target === sr.querySelector('.tc-ov')) close();
      });
      document.addEventListener('keydown', onKey);
      render();
    });

    function onKey(e) { if (e.key === 'Escape') close(); }

    function close() {
      document.removeEventListener('keydown', onKey);
      if (host) { host.__restore && host.__restore(); host.remove(); host = null; }
    }

    function $(sel) { return host.__sr.querySelector(sel); }
    function $$(sel) { return Array.prototype.slice.call(host.__sr.querySelectorAll(sel)); }

    function stepper() {
      var labels = ['Trip', 'Rider', 'Waiver', 'Payment'];
      return '<div class="stepper">' + labels.map(function (l, i) {
        var n = i + 1;
        var cls = n < step ? 'stepper__i--done' : n === step ? 'stepper__i--now' : '';
        return '<div class="stepper__i ' + cls + '"><div class="stepper__bar"></div><span>' + n + '. ' + l + '</span></div>';
      }).join('') + '</div>';
    }

    function money(c) { return T.money(c); }

    function render() {
      var Q = q();
      var body =
        '<div class="tc-hd">' +
          '<div><h2>' + esc(m.display_name) + '</h2>' +
          '<p>' + esc(T.fmtRange(draft.start, draft.end)) + ' · ' + Q.days + ' day' + (Q.days === 1 ? '' : 's') + '</p></div>' +
          '<button class="tc-x" id="x" aria-label="Close">✕</button>' +
        '</div><div class="tc-bd">' + stepper() +
        [stepTrip, stepRider, stepWaiver, stepPay][step - 1](Q) + '</div>';
      $('.tc-md').innerHTML = body;
      $('#x').addEventListener('click', close);
      [wireTrip, wireRider, wireWaiver, wirePay][step - 1](Q);
      $('.tc-ov').scrollTop = 0;
    }

    function foot(Q, primaryLabel, primaryId, backable) {
      return '<div class="tc-foot">' +
        (backable ? '<button class="btn btn--ghost btn--sm" id="back">← Back</button>' : '') +
        '<span class="grow"><b>' + money(Q.total) + '</b><span>Due today</span></span>' +
        '<button class="btn btn--amber" id="' + primaryId + '">' + primaryLabel + '</button></div>';
    }

    /* ── 1 · trip ────────────────────────────────────────────── */
    function stepTrip(Q) {
      return '<p class="lede">Pickup at 8:00a, back by 6:00p on your return day.</p>' +
        '<div class="field mt-m"><label for="riders">How many riders</label>' +
        '<select class="select" id="riders">' +
        Array.apply(null, { length: Math.max(m.seats, 1) }).map(function (_, i) {
          var n = i + 1;
          return '<option value="' + n + '"' + (n === draft.riders ? ' selected' : '') + '>' + n + ' rider' + (n > 1 ? 's' : '') + '</option>';
        }).join('') + '</select></div>' +
        '<span class="eyebrow">Add-ons</span><div class="mt-s">' +
        T.ADDONS.map(function (a) {
          var on = draft.addons.indexOf(a.key) > -1;
          return '<label class="check ' + (on ? 'check--on' : '') + '" data-addon="' + a.key + '">' +
            '<input type="checkbox" ' + (on ? 'checked' : '') + '>' +
            '<span style="flex:1"><b>' + esc(a.label) + '</b><p>' + esc(a.note) + '</p></span>' +
            '<span style="font-weight:700;white-space:nowrap">' + T.money0(a.cents) + '</span></label>';
        }).join('') +
        '<label class="check ' + (draft.insurance ? 'check--on' : '') + '" id="ins">' +
          '<input type="checkbox" ' + (draft.insurance ? 'checked' : '') + '>' +
          '<span style="flex:1"><b>Damage waiver — recommended</b>' +
          '<p>Caps your out-of-pocket instead of the full ' + T.money0(Q.deposit) + ' hold.</p></span>' +
          '<span style="font-weight:700;white-space:nowrap">' + T.money0(m.insurance_cents_per_day) + '<span class="small"> /day</span></span>' +
        '</label></div>' + foot(Q, 'Continue', 'next', false);
    }
    function wireTrip() {
      $('#riders').addEventListener('change', function (e) { draft.riders = +e.target.value; render(); });
      $$('[data-addon]').forEach(function (el) {
        el.addEventListener('change', function () {
          var k = el.getAttribute('data-addon'), i = draft.addons.indexOf(k);
          if (i > -1) draft.addons.splice(i, 1); else draft.addons.push(k);
          render();
        });
      });
      $('#ins').addEventListener('change', function () { draft.insurance = !draft.insurance; render(); });
      $('#next').addEventListener('click', function () { step = 2; render(); });
    }

    /* ── 2 · rider ───────────────────────────────────────────── */
    function stepRider(Q) {
      return '<p class="lede">No account, no password. We email your confirmation.</p>' +
        '<div class="field mt-m"><label for="n">Name on the reservation</label>' +
        '<input class="input" id="n" autocomplete="name" value="' + esc(draft.name) + '"></div>' +
        '<div class="field"><label for="p">Mobile number</label>' +
        '<input class="input" id="p" type="tel" inputmode="numeric" autocomplete="tel" value="' + esc(draft.phone) + '">' +
        '<p class="field__hint">Used to reach you about this rental — pickup, returns or weather. No marketing.</p></div>' +
        '<div class="field"><label for="em">Email</label>' +
        '<input class="input" id="em" type="email" autocomplete="email" value="' + esc(draft.email) + '"></div>' +
        '<p class="field__err sr" id="err">Check the highlighted fields</p>' +
        foot(Q, 'Continue to waiver', 'next', true);
    }
    function wireRider() {
      $('#back').addEventListener('click', function () { step = 1; render(); });
      $('#next').addEventListener('click', function () {
        draft.name = $('#n').value.trim();
        draft.phone = $('#p').value.replace(/\D/g, '');
        draft.email = $('#em').value.trim();
        var bad = draft.name.length < 2 || draft.phone.length !== 10 ||
                  !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(draft.email);
        $('#n').classList.toggle('input--err', draft.name.length < 2);
        $('#p').classList.toggle('input--err', draft.phone.length !== 10);
        $('#em').classList.toggle('input--err', !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(draft.email));
        $('#err').classList.toggle('sr', !bad);
        if (!bad) { step = 3; render(); }
      });
    }

    /* ── 3 · waiver ──────────────────────────────────────────── */
    function stepWaiver(Q) {
      return '<p class="lede">Required before payment — no card is taken against an unsigned rental.</p>' +
        '<div class="waiver__doc mt-m" id="doc" tabindex="0">' +
        WAIVER.map(function (w) { return '<h5>' + esc(w[0]) + '</h5><p>' + esc(w[1]) + '</p>'; }).join('') +
        '</div><p class="field__hint mt-s" id="note">Scroll to the bottom to enable signing.</p>' +
        '<div class="sig mt-m" id="sigWrap"><canvas id="sig" aria-label="Signature area"></canvas>' +
        '<div class="sig__line"></div><div class="sig__hint" id="hint">Sign here</div></div>' +
        '<div class="flexrow mt-s"><button class="btn btn--quiet btn--sm" id="clear">Clear</button></div>' +
        '<label class="check mt-m" id="agreeBox"><input type="checkbox" id="agree" disabled>' +
        '<span><b>I have read and agree to the rental agreement above.</b></span></label>' +
        foot(Q, 'Continue to payment', 'next', true);
    }
    function wireWaiver() {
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
      setTimeout(checkRead, 0);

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

      $('#back').addEventListener('click', function () { step = 2; render(); });
      $('#next').addEventListener('click', function () {
        draft.signature = pad.toDataURL();
        draft.signedAt = new Date().toISOString();
        step = 4; render();
      });
    }

    /* ── 4 · payment ─────────────────────────────────────────── */
    function stepPay(Q) {
      return '<div class="sms">✓ Waiver signed by <b>' + esc(draft.name) + '</b>. A copy goes out with your confirmation.</div>' +
        '<div class="lines mt-m">' +
        '<div class="lines__row"><span>' + T.money0(m.day_rate_cents) + ' × ' + Q.days + ' day' + (Q.days === 1 ? '' : 's') + '</span><span>' + money(Q.base) + '</span></div>' +
        (Q.discount ? '<div class="lines__row lines__row--credit"><span>Multi-day discount</span><span>−' + money(Q.discount) + '</span></div>' : '') +
        Q.addonLines.map(function (l) { return '<div class="lines__row"><span>' + esc(l.label) + '</span><span>' + money(l.amount) + '</span></div>'; }).join('') +
        (Q.insurance ? '<div class="lines__row"><span>Damage waiver</span><span>' + money(Q.insurance) + '</span></div>' : '') +
        '<div class="lines__row lines__row--muted"><span>Tax</span><span>' + money(Q.tax) + '</span></div></div>' +
        '<hr class="hr"><div class="lines__total"><span>Charged today</span><b>' + money(Q.total) + '</b></div>' +
        '<p class="deposit-note mt-m">Plus a <b>' + T.money0(Q.deposit) + ' authorization hold</b> at pickup — held, not charged.</p>' +
        '<div class="row2 mt-m"><div class="field"><label for="cc">Card number</label>' +
        '<input class="input" id="cc" inputmode="numeric" placeholder="0000 0000 0000 0000"></div>' +
        '<div class="field"><label for="exp">Expires</label><input class="input" id="exp" placeholder="MM / YY"></div></div>' +
        '<p class="field__hint">🔒 Prototype — not wired to a processor. No card is stored or charged.</p>' +
        '<p class="field__err sr" id="payErr"></p>' +
        foot(Q, 'Confirm & pay ' + money(Q.total), 'next', true);
    }
    function wirePay(Q) {
      $('#back').addEventListener('click', function () { step = 3; render(); });
      $('#next').addEventListener('click', function () {
        var btn = $('#next');
        btn.disabled = true; btn.textContent = 'Reserving…';
        fetch(global.TALUS_CONFIG.url + '/functions/v1/create-booking', {
          method: 'POST',
          headers: {
            apikey: global.TALUS_CONFIG.key,
            Authorization: 'Bearer ' + global.TALUS_CONFIG.key,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            tenant_slug: tenant.slug, machine_code: m.code,
            start: draft.start, end: draft.end, riders: draft.riders,
            addons: draft.addons, insurance: draft.insurance,
            name: draft.name, phone: draft.phone, email: draft.email,
            signature: draft.signature, waiver_version: WAIVER_VERSION,
            client_total_cents: Q.total
          })
        })
          .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, b: b }; }); })
          .then(function (res) {
            if (!res.ok) throw res.b;
            done(res.b);
          })
          .catch(function (err) {
            btn.disabled = false; btn.textContent = 'Confirm & pay ' + money(Q.total);
            var msg = err && err.error === 'dates_taken'
              ? 'Someone just booked these dates. Close this and pick again.'
              : err && err.error === 'price_mismatch'
                ? 'The price changed while you were booking. Close and start again.'
                : 'Could not complete the booking. Please call to reserve.';
            $('#payErr').textContent = msg;
            $('#payErr').classList.remove('sr');
          });
      });
    }

    function done(body) {
      $('.tc-md').innerHTML =
        '<div class="tc-hd"><div><h2>You\'re on the books</h2>' +
        '<p>' + esc(T.fmtRange(draft.start, draft.end)) + '</p></div>' +
        '<button class="tc-x" id="x" aria-label="Close">✕</button></div>' +
        '<div class="tc-bd" style="text-align:center">' +
        '<div class="confirm__seal">✓</div>' +
        '<p class="lede">' + esc(m.display_name) + ' · ' + draft.riders + ' rider' + (draft.riders === 1 ? '' : 's') + '</p>' +
        '<div class="mt-m"><span class="code">' + esc(body.code) + '</span></div>' +
        '<p class="small mt-s">Confirmation and a copy of your signed waiver are on the way to ' + esc(draft.email) + '.</p>' +
        '<button class="btn btn--amber btn--block mt-l" id="fin">Done</button></div>';
      $('#x').addEventListener('click', finish);
      $('#fin').addEventListener('click', finish);
      function finish() { close(); if (opts.onBooked) opts.onBooked(body); }
    }
  }

  global.TalusCheckout = {
    open: open,
    WAIVER: WAIVER, WAIVER_VERSION: WAIVER_VERSION,
    // shared so the widget shell can wear the same design system
    designSystem: designSystem, brandVars: brandVars, escape: esc
  };
})(typeof window !== 'undefined' ? window : this);
