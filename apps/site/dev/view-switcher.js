/* ============================================================
   DEMO VIEW SWITCHER — a corner control for hopping between the
   three surfaces:

     Customer   the booking site
     Widget     the same core, embedded in a partner's page
     Counter    the operator app

   OPT-IN, NEVER AUTOMATIC. On a loopback host it appears by itself,
   because that is unambiguously a developer's machine. Anywhere
   else it stays hidden unless the deployment explicitly asks for it:

     window.SITE_CONFIG.demo = {
       enabled: true,
       operator: 'https://counter.example.com'
     };

   The reason for the switch rather than just showing it everywhere:
   an operator's real customers must never be offered a link to the
   counter app. A demo deployment is a deliberate act; an operator's
   production site should not be able to grow this by accident.

   With `enabled: true` but no operator URL, the Counter link is
   simply omitted rather than pointing at a localhost that is not
   there — a dead link in a demo is worse than a missing one.

   Lives in its own Shadow DOM because one of the pages it runs on
   (demo/adventourage.html) has deliberately hostile styles, and this
   control has to survive them.
   ============================================================ */
(function () {
  'use strict';

  var LOOPBACK = ['localhost', '127.0.0.1', '::1', '[::1]'];
  var isLoopback = LOOPBACK.indexOf(location.hostname) > -1;

  var script = document.currentScript;
  var config = (window.SITE_CONFIG && window.SITE_CONFIG.demo) || {};

  function setting(key, attribute) {
    if (config[key] !== undefined && config[key] !== null) return config[key];
    if (script && script.getAttribute(attribute)) return script.getAttribute(attribute);
    return null;
  }

  // 'auto' (the default) means loopback only. true forces it on for a
  // demo deployment; false turns it off even locally.
  var enabled = setting('enabled', 'data-enabled');
  if (enabled === 'false') enabled = false;
  if (enabled === 'true') enabled = true;
  if (enabled === null || enabled === 'auto') enabled = isLoopback;
  if (!enabled) return;

  // On a deployment the booking site is wherever this page is served
  // from; locally it is the static server on :8080.
  var siteOrigin = setting('site', 'data-site') ||
    (isLoopback ? 'http://localhost:8080' : location.origin);

  // No sensible default off-loopback: the counter app is a separate
  // deployment and only this config knows where.
  var operatorOrigin = setting('operator', 'data-operator') ||
    (isLoopback ? 'http://localhost:3000' : null);

  var VIEWS = [
    { key: 'customer', label: 'Customer', href: siteOrigin + '/' },
    { key: 'widget', label: 'Widget', href: siteOrigin + '/demo/adventourage.html' }
  ];
  if (operatorOrigin) {
    VIEWS.push({ key: 'counter', label: 'Counter', href: operatorOrigin.replace(/\/$/, '') + '/' });
  }

  function currentKey() {
    if (operatorOrigin) {
      try {
        if (location.origin === new URL(operatorOrigin).origin) return 'counter';
      } catch (e) { /* a malformed operator URL should not break the page */ }
    }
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
      '<span class="tag">' + (isLoopback ? 'Dev' : 'Demo') + '</span>' +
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
