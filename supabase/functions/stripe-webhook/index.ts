// ============================================================
// POST /functions/v1/stripe-webhook
//
// The only thing that turns pending_payment into confirmed. The
// browser never gets to say a booking is paid.
//
// Stripe retries aggressively, so every path here is idempotent:
// confirm_booking_payment returns quietly on a booking that is
// already confirmed, and the ledger's unique index refuses a
// replayed processor reference.
//
// The interesting case is the late payment: the hold expired, the
// machines went back on sale, and then the card cleared. The
// database refuses to resurrect the booking, and this function
// refunds instead of pretending.
//
// Deploy with --no-verify-jwt: Stripe does not carry a Supabase JWT.
// The signature check below is the authentication.
// ============================================================
import { DbError, rpc } from '../_shared/db.ts';
import { json } from '../_shared/http.ts';
import { createRefund, verifyWebhook } from '../_shared/stripe.ts';
import { env } from '../_shared/env.ts';

interface StripeEvent {
  id: string;
  type: string;
  account?: string;
  data: { object: Record<string, unknown> };
}

Deno.serve(async (request) => {
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  let event: StripeEvent;
  try {
    event = await verifyWebhook(
      await request.text(),
      request.headers.get('stripe-signature'),
      env.stripeWebhookSecret,
    ) as unknown as StripeEvent;
  } catch (error) {
    // 400, not 500: Stripe should not retry a bad signature.
    console.error('webhook rejected', error);
    return json({ error: 'invalid_signature' }, 400);
  }

  const object = event.data.object;
  const metadata = (object.metadata ?? {}) as Record<string, string>;
  const bookingId = metadata.booking_id;

  try {
    switch (event.type) {
      case 'payment_intent.succeeded': {
        if (!bookingId || metadata.purpose !== 'rental') break;

        try {
          await rpc('svc_confirm_payment', {
            booking_id: bookingId,
            amount_cents: object.amount_received ?? object.amount,
            processor_ref: object.id,
            processor_object: { id: object.id, status: object.status, event_id: event.id },
          });
        } catch (error) {
          if (error instanceof DbError && error.code === 'booking_not_payable') {
            // The hold lapsed before the card cleared. Somebody else
            // may hold those machines now, so the only honest action
            // is to give the money back immediately.
            await refundOrphan(String(object.id), Number(object.amount_received ?? object.amount),
              event.account ?? null, bookingId);
            break;
          }
          throw error;
        }
        break;
      }

      case 'payment_intent.payment_failed': {
        // Nothing to undo: the booking is still pending_payment and
        // will expire on its own, releasing the machines. Recorded
        // only so the operator can see why a hold lapsed.
        if (bookingId) {
          console.warn('payment failed', {
            booking_id: bookingId,
            reason: (object.last_payment_error as Record<string, unknown>)?.message,
          });
        }
        break;
      }

      case 'payment_intent.amount_capturable_updated': {
        // A deposit hold is live. The counter records it explicitly
        // at check-in, so there is nothing to do here.
        break;
      }

      case 'charge.refunded': {
        // Refunds initiated in the Stripe dashboard rather than by
        // the operator app still belong in our ledger.
        if (!bookingId) break;
        const refunds = (object.refunds as { data?: Array<Record<string, unknown>> })?.data ?? [];
        for (const refund of refunds) {
          await rpc('svc_record_refund', {
            booking_id: bookingId,
            amount_cents: refund.amount,
            processor_ref: refund.id,
            purpose: metadata.purpose === 'deposit' ? 'deposit' : 'rental',
            processor_object: { source: 'stripe_dashboard', event_id: event.id },
          }).catch((error) => {
            // Already recorded by the operator app: fine.
            if (!(error instanceof DbError)) throw error;
          });
        }
        break;
      }

      default:
        break;
    }
  } catch (error) {
    console.error('webhook handler failed', event.type, error);
    // 500 asks Stripe to retry, which is what we want for a
    // transient database problem.
    return json({ error: 'handler_failed' }, 500);
  }

  return json({ received: true, type: event.type });
});

async function refundOrphan(
  paymentIntentId: string, amountCents: number, account: string | null, bookingId: string,
) {
  if (!account) {
    await rpc('svc_record_refund_failure', {
      booking_id: bookingId, amount_cents: amountCents,
      error: 'hold expired and no connected account on the event to refund against',
    });
    return;
  }
  try {
    const refund = await createRefund({
      paymentIntentId,
      amountCents,
      account,
      reason: 'hold expired before payment cleared',
      idempotencyKey: `orphan:${paymentIntentId}`,
    });
    console.warn('refunded a payment for an expired hold', { bookingId, refund: refund.id });
  } catch (error) {
    // The operator must chase this by hand; it is on the booking.
    await rpc('svc_record_refund_failure', {
      booking_id: bookingId, amount_cents: amountCents,
      error: String((error as Error).message ?? error),
    });
  }
}
