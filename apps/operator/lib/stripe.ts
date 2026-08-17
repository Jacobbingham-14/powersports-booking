// ============================================================
// Stripe from the counter: deposit holds, captures, refunds.
//
// Same shape as supabase/functions/_shared/stripe.ts and for the
// same reason — plain fetch, no SDK, direct charges on the
// operator's own connected account.
//
// Every call here is paired with a ledger entry through a `svc_`
// function. Money that moves at Stripe and money that moves in our
// database are written in the same action, never in two places that
// can disagree.
// ============================================================

const API = 'https://api.stripe.com/v1';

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

export class StripeNotConfigured extends Error {
  constructor() {
    super('Stripe is not connected for this operator yet.');
    this.name = 'StripeNotConfigured';
  }
}

async function call<T>(
  path: string,
  body: Record<string, unknown>,
  opts: { account: string; idempotencyKey?: string; method?: 'POST' | 'GET' },
): Promise<T> {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new StripeNotConfigured();

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/x-www-form-urlencoded',
    'Stripe-Account': opts.account,
  };
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;

  const response = await fetch(`${API}/${path}`, {
    method: opts.method ?? 'POST',
    headers,
    body: opts.method === 'GET' ? undefined : encode(body).join('&'),
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload?.error?.message ?? `Stripe error (${response.status})`);
  }
  return payload as T;
}

export interface Intent {
  id: string;
  status: string;
  amount: number;
  payment_method?: string | null;
  customer?: string | null;
}

export function retrieveIntent(id: string, account: string): Promise<Intent> {
  return call<Intent>(`payment_intents/${id}`, {}, { account, method: 'GET' });
}

/**
 * The deposit hold. capture_method: manual is what makes it a hold
 * rather than a charge — the money is reserved on the customer's
 * card and either released or taken at return.
 *
 * Reuses the payment method from the rental charge when there is
 * one; the counter should not be re-typing card numbers, and this
 * app must never see them.
 */
export function createDepositHold(args: {
  amountCents: number;
  currency: string;
  account: string;
  bookingId: string;
  bookingCode: string;
  paymentMethod?: string | null;
  customer?: string | null;
}): Promise<Intent> {
  return call<Intent>('payment_intents', {
    amount: args.amountCents,
    currency: args.currency.toLowerCase(),
    capture_method: 'manual',
    description: `Deposit hold ${args.bookingCode}`,
    ...(args.paymentMethod
      ? {
          payment_method: args.paymentMethod,
          customer: args.customer ?? undefined,
          confirm: true,
          off_session: true,
        }
      : { automatic_payment_methods: { enabled: true } }),
    metadata: { booking_id: args.bookingId, booking_code: args.bookingCode, purpose: 'deposit' },
  }, { account: args.account, idempotencyKey: `deposit:${args.bookingId}` });
}

export function captureIntent(id: string, account: string, amountCents?: number): Promise<Intent> {
  return call<Intent>(`payment_intents/${id}/capture`,
    amountCents ? { amount_to_capture: amountCents } : {},
    { account, idempotencyKey: `capture:${id}:${amountCents ?? 'all'}` });
}

export function cancelIntent(id: string, account: string): Promise<Intent> {
  return call<Intent>(`payment_intents/${id}/cancel`, {},
    { account, idempotencyKey: `release:${id}` });
}

export function createRefund(args: {
  paymentIntentId: string;
  amountCents: number;
  account: string;
  reason?: string;
}): Promise<{ id: string; status: string }> {
  return call('refunds', {
    payment_intent: args.paymentIntentId,
    amount: args.amountCents,
    ...(args.reason ? { metadata: { reason: args.reason } } : {}),
  }, {
    account: args.account,
    idempotencyKey: `refund:${args.paymentIntentId}:${args.amountCents}`,
  });
}
