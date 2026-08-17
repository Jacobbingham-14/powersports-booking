// ============================================================
// POST /functions/v1/create-booking
//
// The customer checkout, in one call. Called by both the booking
// site and the embed widget, so the two cannot diverge.
//
// Order matters and is deliberate:
//
//   1. store the signature image        — the waiver exists first
//   2. create the booking (pending)     — the machines are held
//   3. create the Stripe intent         — only now is money asked for
//
// If step 3 fails the booking simply expires and the machines come
// back. If step 2 fails nothing was charged. There is no ordering
// here in which a customer is charged for a rental they do not have.
//
// Card details never reach this function: the browser sends them
// straight to Stripe with the client secret returned below.
// ============================================================
import { DbError, rpc } from '../_shared/db.ts';
import { bearer, clientIp, corsHeaders, fail, json } from '../_shared/http.ts';
import { createRentalIntent } from '../_shared/stripe.ts';
import { decodeImageDataUrl, upload } from '../_shared/storage.ts';
import { env } from '../_shared/env.ts';
import { userFromToken } from '../_shared/db.ts';

interface TenantConfig {
  id: string;
  slug: string;
  currency: string;
  stripe_account_id: string | null;
  stripe_charges_enabled: boolean;
  platform_fee_bps: number;
  platform_fee_flat_cents: number;
}

Deno.serve(async (request) => {
  let cors: Record<string, string> = {};
  try {
    const body = await request.json().catch(() => ({}));
    const tenantSlug = String(body.tenant_slug ?? '');
    cors = await corsHeaders(request, tenantSlug);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    if (!tenantSlug) return json({ error: 'unknown_tenant' }, 400, cors);

    const tenant = await rpc<TenantConfig | null>('svc_tenant_config', { tenant_slug: tenantSlug });
    if (!tenant) return json({ error: 'unknown_tenant' }, 404, cors);

    // ── 1. the signature, before anything else ────────────────
    // Uploaded here rather than by the browser, so no client ever
    // holds a storage credential.
    const signatureDataUrl = String(body.waiver?.signature_data_url ?? '');
    let signaturePath: string | undefined;
    if (signatureDataUrl) {
      const { bytes, contentType } = decodeImageDataUrl(signatureDataUrl);
      const name = `${tenant.slug}/${crypto.randomUUID()}.${contentType.split('/')[1]}`;
      signaturePath = await upload('waiver-signatures', name, bytes, contentType);
    }

    // A signed-in customer gets the booking attached to their
    // account, so "my bookings" works from another device later.
    const user = await userFromToken(bearer(request));

    // ── 2. the booking ────────────────────────────────────────
    const created = await rpc<{
      booking_id: string;
      code: string;
      status: string;
      total_cents: number;
      deposit_cents: number;
      currency: string;
      hold_expires_at: string;
      replayed: boolean;
    }>('svc_create_booking', {
      payload: {
        tenant_slug: tenantSlug,
        source: body.source === 'widget' ? 'widget' : 'web',
        idempotency_key: body.idempotency_key ?? null,
        client_total_cents: body.client_total_cents,
        rider_count: body.rider_count ?? 1,
        customer: {
          full_name: body.customer?.full_name,
          email: body.customer?.email,
          phone: body.customer?.phone ?? null,
          auth_user_id: user?.id ?? null,
        },
        customer_note: body.customer_note ?? null,
        lines: body.lines ?? [],
        addons: body.addons ?? [],
        damage_waiver: Boolean(body.damage_waiver),
        riders: body.riders ?? [],
        waiver: {
          document_id: body.waiver?.document_id,
          signature_path: signaturePath,
          signer_name: body.waiver?.signer_name,
          ip_address: clientIp(request),
          user_agent: request.headers.get('user-agent'),
        },
      },
    });

    // A replayed submit returns the original booking rather than a
    // second hold on the same machines.
    if (created.replayed) {
      return json({ ...created, payment: null }, 200, cors);
    }

    // ── 3. only now, the money ────────────────────────────────
    if (!tenant.stripe_account_id || !tenant.stripe_charges_enabled) {
      // Honest failure: the booking holds the machines until its
      // hold expires, and the operator can take payment manually.
      return json({
        ...created,
        payment: null,
        warning: 'payments_not_configured',
      }, 200, cors);
    }

    const feeCents = Math.floor((created.total_cents * tenant.platform_fee_bps) / 10000) +
      tenant.platform_fee_flat_cents;

    const intent = await createRentalIntent({
      amountCents: created.total_cents,
      currency: created.currency,
      account: tenant.stripe_account_id,
      bookingId: created.booking_id,
      bookingCode: created.code,
      tenantSlug: tenant.slug,
      customerEmail: body.customer?.email,
      applicationFeeCents: feeCents,
      idempotencyKey: `rental:${created.booking_id}`,
    });

    return json({
      ...created,
      payment: {
        client_secret: intent.client_secret,
        publishable_key: env.stripePublishable,
        // Direct charges: the browser must initialise Stripe.js
        // against the connected account, not the platform.
        stripe_account: tenant.stripe_account_id,
      },
    }, 200, cors);
  } catch (error) {
    if (error instanceof DbError) return fail(error, cors);
    if (error instanceof Error && /data URL|too large/.test(error.message)) {
      return json({ error: 'bad_signature_image', detail: { message: error.message } }, 400, cors);
    }
    return fail(error, cors);
  }
});
