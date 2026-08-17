// ============================================================
// Stripe, over plain fetch.
//
// Deliberately no SDK: the surface actually used here is four
// endpoints and one signature check, and a dependency-free file is
// one fewer thing to keep current inside a Deno runtime.
//
// CONNECT MODEL — direct charges. Each operator connects their own
// Stripe account; charges are created ON that account, so funds
// settle to them and the platform is not the merchant of record.
// The platform fee is tenant config that DEFAULTS TO ZERO, and when
// it is zero no application_fee_amount is sent at all.
// ============================================================
import { env } from './env.ts';

const API = 'https://api.stripe.com/v1';

/** Stripe wants form encoding, including for nested metadata. */
function encode(data: Record<string, unknown>, prefix = ''): string[] {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (typeof value === 'object' && !Array.isArray(value)) {
      parts.push(...encode(value as Record<string, unknown>, name));
    } else {
      parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`);
    }
  }
  return parts;
}

export class StripeError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'StripeError';
    this.status = status;
    this.body = body;
  }
}

async function call<T>(
  path: string,
  body: Record<string, unknown>,
  opts: { account?: string | null; idempotencyKey?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.stripeSecret}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  // Direct charges: act as the connected account.
  if (opts.account) headers['Stripe-Account'] = opts.account;
  // Retries must not double-charge.
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;

  const response = await fetch(`${API}/${path}`, {
    method: 'POST',
    headers,
    body: encode(body).join('&'),
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new StripeError(payload?.error?.message ?? 'stripe_error', response.status, payload);
  }
  return payload as T;
}

export interface PaymentIntent {
  id: string;
  client_secret: string;
  status: string;
  amount: number;
  metadata: Record<string, string>;
}

/**
 * The rental charge. `capture_method: automatic` — the customer pays
 * at booking; the deposit is a separate intent placed at the counter.
 */
export function createRentalIntent(args: {
  amountCents: number;
  currency: string;
  account: string;
  bookingId: string;
  bookingCode: string;
  tenantSlug: string;
  customerEmail: string;
  applicationFeeCents: number;
  idempotencyKey: string;
}): Promise<PaymentIntent> {
  return call<PaymentIntent>('payment_intents', {
    amount: args.amountCents,
    currency: args.currency.toLowerCase(),
    receipt_email: args.customerEmail,
    description: `Rental ${args.bookingCode}`,
    automatic_payment_methods: { enabled: true },
    // A fee of zero is omitted entirely rather than sent as 0 — the
    // business model is undecided and this keeps the call honest.
    ...(args.applicationFeeCents > 0 ? { application_fee_amount: args.applicationFeeCents } : {}),
    metadata: {
      booking_id: args.bookingId,
      booking_code: args.bookingCode,
      tenant_slug: args.tenantSlug,
      purpose: 'rental',
    },
  }, { account: args.account, idempotencyKey: args.idempotencyKey });
}

/**
 * The security deposit: authorised at check-in, captured or voided
 * at return. `capture_method: manual` is what makes it a hold rather
 * than a charge.
 */
export function createDepositHold(args: {
  amountCents: number;
  currency: string;
  account: string;
  bookingId: string;
  bookingCode: string;
  customerId?: string;
  idempotencyKey: string;
}): Promise<PaymentIntent> {
  return call<PaymentIntent>('payment_intents', {
    amount: args.amountCents,
    currency: args.currency.toLowerCase(),
    capture_method: 'manual',
    description: `Deposit hold ${args.bookingCode}`,
    automatic_payment_methods: { enabled: true },
    metadata: {
      booking_id: args.bookingId,
      booking_code: args.bookingCode,
      purpose: 'deposit',
    },
  }, { account: args.account, idempotencyKey: args.idempotencyKey });
}

export function capturePaymentIntent(
  id: string, account: string, amountCents?: number,
): Promise<PaymentIntent> {
  return call<PaymentIntent>(`payment_intents/${id}/capture`,
    amountCents ? { amount_to_capture: amountCents } : {},
    { account, idempotencyKey: `capture:${id}:${amountCents ?? 'all'}` });
}

export function cancelPaymentIntent(id: string, account: string): Promise<PaymentIntent> {
  return call<PaymentIntent>(`payment_intents/${id}/cancel`, {},
    { account, idempotencyKey: `void:${id}` });
}

export function createRefund(args: {
  paymentIntentId: string;
  amountCents: number;
  account: string;
  reason?: string;
  idempotencyKey: string;
}): Promise<{ id: string; status: string; amount: number }> {
  return call('refunds', {
    payment_intent: args.paymentIntentId,
    amount: args.amountCents,
    ...(args.reason ? { metadata: { reason: args.reason } } : {}),
  }, { account: args.account, idempotencyKey: args.idempotencyKey });
}

// ── webhook signatures ───────────────────────────────────────
//
// Verified here rather than trusted, because this endpoint is a
// public URL that confirms bookings. Constant-time comparison and a
// timestamp tolerance, per Stripe's scheme.

const encoder = new TextEncoder();

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyWebhook(
  payload: string,
  signatureHeader: string | null,
  secret: string,
  toleranceSeconds = 300,
): Promise<Record<string, unknown>> {
  if (!signatureHeader) throw new Error('missing stripe-signature header');

  const parts = Object.fromEntries(
    signatureHeader.split(',').map((p) => p.split('=', 2) as [string, string]),
  );
  const timestamp = Number(parts.t);
  if (!timestamp) throw new Error('malformed stripe-signature header');

  // A replayed old event must not confirm a booking.
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) {
    throw new Error('stripe signature timestamp outside tolerance');
  }

  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${payload}`));
  const expected = Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  if (!timingSafeEqual(expected, parts.v1 ?? '')) {
    throw new Error('stripe signature mismatch');
  }
  return JSON.parse(payload);
}
