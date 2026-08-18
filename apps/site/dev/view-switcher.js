/* ============================================================
   DEV VIEW SWITCHER — a corner control for hopping between the
   three surfaces while demonstrating or developing:

     Customer   the booking site
     Widget     the same core, embedded in a partner's page
     Counter    the operator app

   SELF-DISABLING. It renders only when the page is served from a
   loopback host, so it ships harmlessly with the site and can never
   appear on an operator's real domain — a customer must never be
   offered a link to the counter app.

   Lives in its own Shadow DOM because one of the pages it runs on
   (demo/adventourage.html) has deliberately hostile styles, and this
   control has to survive them.
   ============================================================ */
(function () {
  'use strict';

  var LOOPBACK = ['localhost', '127.0.0.1', '::1', '[::1]'];
  if (LOOPBACK.indexOf(location.hostname) === -1) return;

  var script = document.currentScript;
  var siteOrigin = (script && script.getAttribute('data-site')) || 'http://localhost:8080';
  var operatorOrigin = (script && script.getAttribute('data-operator')) || 'http://localhost:3000';

  var VIEWS = [
    { key: 'customer', label: 'Customer', href: siteOrigin + '/' },
    { key: 'widget', label: 'Widget', href: siteOrigin + '/demo/adventourage.html' },
    { key: 'counter', label: 'Counter', href: operatorOrigin + '/' }
  ];

  function currentKey() {
    if (location.port === new URL(operatorOrigin).port) return 'counter';
    return /\/demo\//.test(location.pathname) ? 'widget' : 'customer';
  }

  var CSS = [
    ':host{all:initial;}',
    '.sw{position:fixed;right:14px;bottom:14px;',
    /* Below the checkout overlay on purpose, so a modal covers it
       rather than this floating over a customer flow. */
    '  z-index:2147482000;display:flex;align-items:center;gap:2px;',
    '  padding:4px;border-radius:100px;background:rgba(26,32,30,.93);',
    '  box-shadow:0 6px 22px rgba(0,0,0,.32);backdrop-filter:blur(6px);',
    '  font-family:ui-sans-serif,-apple-system,Segoe UI,Helvetica,Arial,sans-serif;}',
    '.tag{font-size:9px;letter-spacing:.14em;text-transform:uppercase;',
    '  color:rgba(255,255,255,.42);padding:0 7px 0 9px;}',
    'a{display:block;padding:6px 12px;border-radius:100px;text-decoration:none;',
    '  font-size:12.5px;font-weight:600;color:rgba(255,255,255,.72);white-space:nowrap;}',
    'a:hover{background:rgba(255,255,255,.12);color:#fff;}',
    'a.on{background:#FFB033;color:#3A2705;}',
    '@media(max-width:520px){.sw{right:8px;bottom:8px;}.tag{display:none;}',
    '  a{padding:6px 10px;font-size:12px;}}'
  ].join('');

  function mount() {
    if (document.getElementById('dev-view-switcher')) return;

    var host = document.createElement('div');
    host.id = 'dev-view-switcher';
    var root = host.attachShadow({ mode: 'open' });
    var here = currentKey();

    root.innerHTML = '<style>' + CSS + '</style><div class="sw">' +
      '<span class="tag">Dev</span>' +
      VIEWS.map(function (view) {
        return '<a href="' + view.href + '"' +
          (view.key === here ? ' class="on" aria-current="page"' : '') +
          '>' + view.label + '</a>';
      }).join('') + '</div>';

    document.body.appendChild(host);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
