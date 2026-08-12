/* Connection details for the Talus backend.
   The publishable key is meant to be public — Row Level Security is the
   boundary, not this string. Verified: it reads tenants and machines and
   returns zero rows for bookings, customers, payments, waivers, telemetry
   and alerts. Never put the service_role key in here. */
window.TALUS_CONFIG = {
  url: 'https://tnfkziynccuwbfktucgo.supabase.co',
  key: 'sb_publishable_gZDAnLBYKC7_pqK4UQKqGQ__pcnNKD_'
};
