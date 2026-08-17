// ============================================================
// Two clients, and the difference between them is the whole
// security model of this app.
//
//   userClient()     — carries the signed-in staff member's own
//                      session. Every read goes through it, so RLS
//                      applies and a bug in this app cannot show
//                      one operator another operator's bookings.
//
//   serviceClient()  — bypasses RLS. Used ONLY inside server
//                      actions, and only after requireStaff() has
//                      established who is asking and what role they
//                      hold. It never reaches the browser.
//
// Reads through RLS rather than through the service key is a
// deliberate cost: it means the policies are exercised on every
// page load instead of being decoration.
// ============================================================
import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';

export function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

export const TENANT_SLUG = process.env.OPERATOR_TENANT_SLUG ?? 'adventourage';

/** The reading client: the staff member's own session, RLS enforced. */
export async function userClient() {
  const store = await cookies();
  return createServerClient(
    env('NEXT_PUBLIC_SUPABASE_URL'),
    env('NEXT_PUBLIC_SUPABASE_ANON_KEY'),
    {
      cookies: {
        getAll() {
          return store.getAll();
        },
        setAll(list: { name: string; value: string; options?: CookieOptions }[]) {
          try {
            list.forEach(({ name, value, options }) => store.set(name, value, options));
          } catch {
            // Called from a Server Component, where cookies are
            // read-only. Middleware refreshes the session instead.
          }
        },
      },
    },
  );
}

/**
 * The writing client. Every call site must have gone through
 * requireStaff() first — this function does not check anything, and
 * the database checks the staff id it is handed anyway.
 */
export function serviceClient() {
  return createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
