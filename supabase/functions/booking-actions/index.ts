// ============================================================
// POST /functions/v1/booking-actions
//
// What a customer may do to their own booking after paying:
// cancel, or move the dates. Both enforce the tenant's policy
// windows server-side, and both are the SAME code path the operator
// app uses — the operator simply has an override the customer does
// not.
//
// Identity: the caller's Supabase JWT is checked against the
// booking's customer before this function uses the service key for
// anything. Holding the service key means it must first establish
// who is asking.
//
// Cancel order: free the machines FIRST, then refund. A payment
// processor outage must not be able to keep a machine off sale.
// ============================================================
import { DbError, rpc, select, userFromToken } from '../_shared/db.ts';
import { bearer, corsHeaders, fail, json } from '../_shared/http.ts';
import { createRefund } from '../_shared/stripe.ts';

interface BookingRow {
  id: string;
  code: string;
  tenant_id: string;
  status: string;
  stripe_payment_intent_id: string | null;
  customer_id: string;
}

Deno.serve(async (request) => {
  let cors: Record<string, string> = {};
  try {
    const body = await request.json().catch(() => ({}));
    const tenantSlug = String(body.tenant_slug ?? '');
    cors = await corsHeaders(request, tenantSlug);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);

    const user = await userFromToken(bearer(request));
    if (!user) return json({ error: 'sign_in_required' }, 401, cors);

    const code = String(body.booking_code ?? '').toUpperCase();
    const tenant = await rpc<{ id: string; slug: string; stripe_account_id: string | null } | null>(
      'svc_tenant_config', { tenant_slug: tenantSlug },
    );
    if (!tenant) return json({ error: 'unknown_tenant' }, 404, cors);

    const bookings = await select<BookingRow>(
      `bookings?tenant_id=eq.${tenant.id}&code=eq.${encodeURIComponent(code)}` +
      `&select=id,code,tenant_id,status,stripe_payment_intent_id,customer_id`,
    );
    const booking = bookings[0];
    if (!booking) return json({ error: 'booking_not_found' }, 404, cors);

    // The ownership check. Everything below runs with the service
    // key, so this is the gate that matters.
    const owners = await select<{ id: string }>(
      `customers?id=eq.${booking.customer_id}&auth_user_id=eq.${user.id}&select=id`,
    );
    if (owners.length === 0) return json({ error: 'not_your_booking' }, 403, cors);

    switch (body.action) {
      case 'preview_cancellation': {
        const preview = await rpc('svc_cancellation_preview', { booking_id: booking.id });
        return json({ preview }, 200, cors);
      }

      case 'cancel': {
        // Step one: the machines go back on sale. Unconditionally.
        const result = await rpc<{ refund_cents: number; policy: unknown }>('svc_cancel_booking', {
          booking_id: booking.id,
          actor_kind: 'customer',
          reason: body.reason ?? null,
        });

        // Step two: the money. If this fails the cancellation still
        // stands and the failure is recorded on the booking, where
        // an operator will see it.
        let refund: { id: string; status: string } | null = null;
        if (result.refund_cents > 0 && booking.stripe_payment_intent_id && tenant.stripe_account_id) {
          try {
            refund = await createRefund({
              paymentIntentId: booking.stripe_payment_intent_id,
              amountCents: result.refund_cents,
              account: tenant.stripe_account_id,
              reason: 'customer cancellation',
              idempotencyKey: `refund:${booking.id}:${result.refund_cents}`,
            });
            await rpc('svc_record_refund', {
              booking_id: booking.id,
              amount_cents: result.refund_cents,
              processor_ref: refund.id,
            });
          } catch (error) {
            await rpc('svc_record_refund_failure', {
              booking_id: booking.id,
              amount_cents: result.refund_cents,
              error: String((error as Error).message ?? error),
            });
            return json({
              cancelled: true,
              refund_cents: result.refund_cents,
              refund_status: 'pending_manual',
              message: 'refund_could_not_be_issued',
            }, 200, cors);
          }
        }

        return json({
          cancelled: true,
          refund_cents: result.refund_cents,
          refund_status: refund ? refund.status : 'none',
          policy: result.policy,
        }, 200, cors);
      }

      case 'reschedule': {
        const result = await rpc('svc_reschedule_booking', {
          booking_id: booking.id,
          lines: body.lines ?? [],
          actor_kind: 'customer',
        });
        return json({ rescheduled: true, ...(result as object) }, 200, cors);
      }

      default:
        return json({ error: 'unknown_action' }, 400, cors);
    }
  } catch (error) {
    if (error instanceof DbError) return fail(error, cors);
    return fail(error, cors);
  }
});
