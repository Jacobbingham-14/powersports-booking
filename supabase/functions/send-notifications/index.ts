// ============================================================
// POST /functions/v1/send-notifications
//
// Drains the outbox. Claim, send, mark — in that order, so a worker
// that dies mid-send leaves a row that the maintenance job requeues
// rather than a customer who never hears from us.
//
// Transactional email only, and no SMS anywhere in v1: US carriers
// require A2P 10DLC registration even for a booking confirmation,
// which is weeks of lead time and not a v1 dependency.
//
// If no mail provider is configured, rows are marked FAILED with
// that reason. They are never marked sent. The operator app reads
// these rows, so a screen can only claim a message went out when one
// actually did.
// ============================================================
import { rpc } from '../_shared/db.ts';
import { fail, json } from '../_shared/http.ts';
import { env } from '../_shared/env.ts';
import { signedUrl } from '../_shared/storage.ts';

interface Notification {
  id: string;
  booking_id: string | null;
  template: string;
  to_email: string;
  to_name: string | null;
  subject: string;
  payload: Record<string, unknown>;
}

function authorised(request: Request): boolean {
  const presented = request.headers.get('x-cron-secret') ?? '';
  return presented === env.cronSecret;
}

const money = (cents: number, currency = 'USD') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);

const escape = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Dates are rendered in the TENANT's timezone, never the server's. */
function formatDate(iso: string, timezone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: timezone,
  }).format(new Date(`${iso}T12:00:00Z`));
}

async function render(note: Notification): Promise<{ subject: string; html: string }> {
  if (!note.booking_id) {
    return { subject: note.subject, html: `<p>${escape(note.subject)}</p>` };
  }

  const ctx = await rpc<{
    booking: Record<string, unknown>;
    tenant: Record<string, unknown>;
    customer: Record<string, unknown>;
    items: Array<Record<string, unknown>>;
    addons: Array<Record<string, unknown>>;
    waiver: Record<string, unknown> | null;
  }>('svc_notification_context', { booking_id: note.booking_id });

  const tz = String(ctx.tenant.timezone ?? 'UTC');
  const currency = String(ctx.booking.currency ?? 'USD');
  const brand = (ctx.tenant.brand ?? {}) as Record<string, string>;
  const accent = brand.primary ?? '#3F5F58';

  const machines = ctx.items.map((item) =>
    `<tr><td style="padding:6px 0">${escape(item.display_name)}</td>` +
    `<td style="padding:6px 0;text-align:right">${
      escape(formatDate(String(item.start_date), tz))} – ${
      escape(formatDate(String(item.end_date), tz))}</td></tr>`).join('');

  // The waiver copy is only included when a signature row exists.
  // No template asserts something the database does not hold.
  let waiverLine = '';
  if (ctx.waiver) {
    let link = '';
    try {
      link = await signedUrl(String(ctx.waiver.signature_path), 60 * 60 * 24 * 7);
    } catch {
      link = '';
    }
    waiverLine = `<p style="color:#54595F">Signed by ${escape(ctx.waiver.signer_name)} on ` +
      `${escape(formatDate(String(ctx.waiver.signed_at).slice(0, 10), tz))} ` +
      `(agreement ${escape(ctx.waiver.version)})` +
      (link ? ` — <a href="${escape(link)}" style="color:${accent}">view your signed copy</a>` : '') +
      `.</p>`;
  }

  const bodies: Record<string, string> = {
    booking_confirmed: `
      <p>You're on the books. Show this code at the counter.</p>
      <p style="font-size:28px;letter-spacing:.08em;font-weight:700;color:${accent}">${
        escape(ctx.booking.code)}</p>
      <table style="width:100%;border-collapse:collapse">${machines}</table>
      <p style="margin-top:18px"><strong>Paid: ${
        money(Number(ctx.booking.paid_cents), currency)}</strong></p>
      ${Number(ctx.booking.deposit_cents) > 0
        ? `<p style="color:#54595F">A refundable ${
            money(Number(ctx.booking.deposit_cents), currency)
          } hold is placed on your card at pickup — held, not charged.</p>`
        : ''}
      ${waiverLine}`,

    booking_cancelled: `
      <p>Your reservation <strong>${escape(ctx.booking.code)}</strong> is cancelled.</p>
      ${Number(note.payload.refund_cents ?? 0) > 0
        ? `<p>A refund of ${money(Number(note.payload.refund_cents), currency)} is on its way back
             to your card. Banks usually take five to ten business days.</p>`
        : `<p>No refund is due under the cancellation policy in place when you booked.</p>`}`,

    pre_trip_reminder: `
      <p>Your ride is tomorrow. Code <strong>${escape(ctx.booking.code)}</strong>.</p>
      <table style="width:100%;border-collapse:collapse">${machines}</table>
      <p style="color:#54595F">${escape((ctx.tenant.contact as Record<string, string>)?.address ?? '')}</p>`,
  };

  const inner = bodies[note.template] ?? `<p>${escape(note.subject)}</p>`;

  return {
    subject: note.subject,
    html: `<!doctype html><html><body style="margin:0;background:#FBF8EF;padding:24px;
      font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#33373D">
      <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden">
        <div style="background:${accent};color:#fff;padding:18px 22px;font-size:20px;font-weight:600">
          ${escape(ctx.tenant.name)}
        </div>
        <div style="padding:22px">${inner}</div>
        <div style="padding:16px 22px;border-top:1px solid #E3DFD2;color:#7A828C;font-size:13px">
          ${escape((ctx.tenant.contact as Record<string, string>)?.phone ?? '')}
          ${escape((ctx.tenant.contact as Record<string, string>)?.email ?? '')}
        </div>
      </div></body></html>`,
  };
}

async function send(note: Notification): Promise<{ provider: string; ref: string }> {
  if (!env.resendKey || !env.mailFrom) {
    throw new Error('no mail provider configured (set RESEND_API_KEY and NOTIFY_FROM_EMAIL)');
  }
  const { subject, html } = await render(note);

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.resendKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: env.mailFrom,
      to: [note.to_email],
      subject,
      html,
    }),
  });

  if (!response.ok) {
    throw new Error(`resend ${response.status}: ${await response.text()}`);
  }
  const body = await response.json();
  return { provider: 'resend', ref: String(body.id ?? '') };
}

Deno.serve(async (request) => {
  try {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    if (!authorised(request)) return json({ error: 'forbidden' }, 403);

    const batch = Number(new URL(request.url).searchParams.get('batch') ?? 25);
    const claimed = await rpc<Notification[]>('svc_claim_notifications', { batch });

    let sent = 0;
    let failed = 0;

    for (const note of claimed ?? []) {
      try {
        const { provider, ref } = await send(note);
        await rpc('svc_mark_notification_sent', {
          notification_id: note.id, provider, provider_ref: ref,
        });
        sent += 1;
      } catch (error) {
        // Marked failed, with the reason. Never marked sent.
        await rpc('svc_mark_notification_failed', {
          notification_id: note.id,
          error: String((error as Error).message ?? error).slice(0, 500),
        });
        failed += 1;
      }
    }

    return json({ claimed: claimed?.length ?? 0, sent, failed });
  } catch (error) {
    return fail(error);
  }
});
