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
  url: 'https://YOUR-PROJECT.supabase.co',
  key: 'YOUR-PUBLISHABLE-KEY',
  tenant: 'adventourage'
};
