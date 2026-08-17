// ============================================================
// POST /functions/v1/run-jobs
//
// The scheduled work, behind a shared secret. Supabase's pg_cron
// runs these directly in SQL (migration 0012); this endpoint exists
// so the same jobs can be driven by an external scheduler on a
// platform without pg_cron — and so a human can run them on demand
// when something looks stuck.
//
// Both jobs are idempotent and safe to run concurrently with
// themselves: expiry takes row locks with SKIP LOCKED, and the
// outbox requeue only touches rows a dead worker abandoned.
//
// Deploy with --no-verify-jwt; the secret below is the auth.
// ============================================================
import { rpc } from '../_shared/db.ts';
import { fail, json } from '../_shared/http.ts';
import { env } from '../_shared/env.ts';

function authorised(request: Request): boolean {
  const presented = request.headers.get('x-cron-secret') ??
    (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  const expected = env.cronSecret;
  if (presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

Deno.serve(async (request) => {
  try {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    if (!authorised(request)) return json({ error: 'forbidden' }, 403);

    const url = new URL(request.url);
    const only = url.searchParams.get('job');
    const results: Record<string, unknown> = {};

    if (!only || only === 'expiry') {
      // Releases machines held by bookings that were never paid for.
      results.expiry = await rpc('run_expiry_job');
    }

    if (!only || only === 'notifications') {
      // Puts back anything a worker claimed and then died holding.
      results.notifications = await rpc('run_notification_maintenance');
    }

    return json({ ran_at: new Date().toISOString(), ...results });
  } catch (error) {
    return fail(error);
  }
});
