/* Connection details for the booking backend.

   The publishable key is MEANT to be public — it ships in a script
   tag on operators' own websites. Row Level Security is the
   boundary, not this string: with this key you can read the catalog
   views, call get_availability and quote_booking, and nothing else.
   No table read, no write, no function that mutates anything.

   tests/security.test.mjs connects as that exact role and asserts
   it, so this claim is checked rather than promised.

   Never put the service_role key in here. It belongs only in Edge
   Function secrets and the operator app's server environment. */
window.SITE_CONFIG = {
  url: 'https://wwhzpnjwqspldbxnhcha.supabase.co',
  key: 'sb_publishable_MjEx37InB6NdoRKyrQcpOw_SIYqV4CI',
  tenant: 'adventourage',

  /* The corner control for switching between the booking site, the
     widget and the counter app.

       enabled: 'auto'  loopback only — a developer's machine  (default)
                true    show it on this deployment too
                false   never

     Turn it on for a DEMO deployment. Leave it 'auto' for an
     operator's real site: their customers must never be offered a
     link to the counter app.

     `operator` is where the counter app is deployed. Without it the
     Counter link is omitted rather than left dangling. */
  demo: {
    // This deployment IS the demo, so the switcher is on. An
    // operator's real site would leave this 'auto'.
    enabled: true,
    site: null,          // defaults to wherever this page is served from
    // Fill in once the counter app has its own Vercel project; until
    // then the Counter link is omitted rather than left dangling.
    operator: null
  }
};

/* Local development convenience.

   When this file is served from localhost and has not been pointed at
   a real project yet, fall back to scripts/dev-backend.mjs so the site
   runs against a local Postgres with nothing else to set up.

   Deliberately narrow: it triggers only on a loopback host AND an
   unedited placeholder, so a deployed site can never silently talk to
   somebody's laptop. Once a real URL is filled in above, this does
   nothing at all. */
(function (config) {
  var loopback = ['localhost', '127.0.0.1', '::1', '[::1]'];
  var isLocal = typeof location !== 'undefined' && loopback.indexOf(location.hostname) > -1;
  var unconfigured = config.url.indexOf('YOUR-PROJECT') > -1;

  if (isLocal && unconfigured) {
    config.url = 'http://127.0.0.1:54321';
    config.key = 'dev-backend';
    if (window.console) {
      console.info('[booking] using the local dev backend on :54321 — ' +
        'no auth, no RLS, no Stripe. See scripts/dev-backend.mjs.');
    }
  }
})(window.SITE_CONFIG);
