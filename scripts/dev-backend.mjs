// ============================================================
// DEVELOPMENT ONLY. NOT PostgREST. NOT AN EDGE RUNTIME.
//
// A stand-in for the two things apps/site talks to — PostgREST and
// the Edge Functions — so the customer surfaces can be run and
// demonstrated against a local Postgres with no cloud account, no
// Stripe keys and no mail provider.
//
// What makes it honest rather than a mock: it does no business logic
// at all. Reads go to the same catalog_* views; writes go to the same
// `svc_*` functions migration 0013 defines. Pricing, availability,
// the exclusion constraint, the waiver rule and the state machine are
// all doing the real work — this file only speaks HTTP.
//
// What it deliberately does NOT do:
//   * enforce RLS — it connects as the database owner, so it proves
//     nothing about the security boundary. tests/security.test.mjs is
//     what proves that, by connecting as anon and authenticated.
//   * talk to Stripe. Bookings come back as "held, pay at the shop",
//     which is the same honest path a tenant without Stripe gets.
//   * send email. Notifications queue in the outbox, unsent, and the
//     operator app would show them as queued.
//   * authenticate anybody.
//
// Never run this anywhere but a developer's machine.
// ============================================================
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const PORT = Number(process.env.DEV_API_PORT ?? 54321);
const CONNECTION = process.env.DATABASE_URL ??
  'postgresql://postgres@127.0.0.1:55432/powersports';

const pool = new pg.Pool({ connectionString: CONNECTION, max: 8 });

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
  'Content-Type': 'application/json',
};

// Only the read surfaces a browser is allowed in production. Listing
// them explicitly keeps this file from quietly becoming a way to read
// anything at all.
const READABLE = new Set([
  'catalog_tenants', 'catalog_machines', 'catalog_addons',
  'catalog_waiver_documents', 'catalog_locations', 'booking_transitions',
]);

function send(res, status, body) {
  res.writeHead(status, CORS).end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

/** The sliver of PostgREST's filter syntax core.js actually uses. */
function buildSelect(table, params) {
  const where = [];
  const values = [];
  for (const [key, raw] of params) {
    if (['select', 'order', 'limit', 'offset'].includes(key)) continue;
    const separator = raw.indexOf('.');
    const op = raw.slice(0, separator);
    const value = raw.slice(separator + 1);
    if (op !== 'eq') throw new Error(`dev-backend supports eq only, got "${op}"`);
    values.push(value);
    where.push(`"${key}" = $${values.length}`);
  }

  let sql = `select * from "${table}"`;
  if (where.length) sql += ` where ${where.join(' and ')}`;

  const order = params.get('order');
  if (order) {
    const [column, direction = 'asc'] = order.split('.');
    if (!/^[a-z0-9_]+$/i.test(column)) throw new Error('bad order column');
    sql += ` order by "${column}" ${direction === 'desc' ? 'desc' : 'asc'}`;
  }

  const limit = params.get('limit');
  if (limit) sql += ` limit ${Number(limit)}`;

  return { sql, values };
}

/** Named-argument RPC. Objects and arrays go as jsonb text. */
async function callFunction(name, args) {
  const keys = Object.keys(args);
  const placeholders = keys.map((key, i) => `${key} => $${i + 1}`).join(', ');
  const values = keys.map((key) => {
    const value = args[key];
    return value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
  });
  const { rows } = await pool.query(
    `select public.${name}(${placeholders}) as result`, values,
  );
  return rows[0].result;
}

const server = createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return res.writeHead(204, CORS).end();

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  try {
    // ── Edge Function: create-booking ─────────────────────────
    if (path === '/functions/v1/create-booking') {
      const body = await readBody(req);

      // The real function uploads the signature to private storage
      // and passes back a path. There is no storage here, so record a
      // path that is obviously local — the waiver row still has to
      // exist for app.create_booking() to accept the booking at all.
      const signaturePath = body.waiver?.signature_data_url
        ? `dev-local/${randomUUID()}.png`
        : null;

      const created = await callFunction('svc_create_booking', {
        payload: {
          tenant_slug: body.tenant_slug,
          source: body.source === 'widget' ? 'widget' : 'web',
          idempotency_key: body.idempotency_key ?? null,
          client_total_cents: body.client_total_cents,
          rider_count: body.rider_count ?? 1,
          customer: body.customer,
          customer_note: body.customer_note ?? null,
          lines: body.lines ?? [],
          addons: body.addons ?? [],
          damage_waiver: Boolean(body.damage_waiver),
          riders: body.riders ?? [],
          waiver: {
            document_id: body.waiver?.document_id,
            signature_path: signaturePath,
            signer_name: body.waiver?.signer_name,
            user_agent: 'dev-backend',
          },
        },
      });

      // No Stripe locally. This is the same response shape a tenant
      // without a connected account gets in production, so the
      // checkout renders its real "held for you, call to pay" path.
      return send(res, 200, { ...created, payment: null, warning: 'payments_not_configured' });
    }

    // ── Edge Function: booking-actions ────────────────────────
    if (path === '/functions/v1/booking-actions') {
      const body = await readBody(req);
      const { rows } = await pool.query(
        `select b.id from bookings b
         join tenants t on t.id = b.tenant_id
         where t.slug = $1 and b.code = $2`,
        [body.tenant_slug, String(body.booking_code ?? '').toUpperCase()],
      );
      if (!rows.length) return send(res, 404, { error: 'booking_not_found' });
      const bookingId = rows[0].id;

      // NOTE: the real function checks the caller's JWT against the
      // booking's customer here. There is no auth locally, so this
      // path is for demonstration only.
      if (body.action === 'preview_cancellation') {
        return send(res, 200, {
          preview: await callFunction('svc_cancellation_preview', { booking_id: bookingId }),
        });
      }
      if (body.action === 'cancel') {
        const result = await callFunction('svc_cancel_booking', {
          booking_id: bookingId, actor_kind: 'customer', reason: body.reason ?? null,
        });
        return send(res, 200, {
          cancelled: true,
          refund_cents: result.refund_cents,
          refund_status: 'none',   // no processor locally
          policy: result.policy,
        });
      }
      return send(res, 400, { error: 'unknown_action' });
    }

    // ── PostgREST: RPC ────────────────────────────────────────
    if (path.startsWith('/rest/v1/rpc/')) {
      const name = path.slice('/rest/v1/rpc/'.length);
      if (!['get_availability', 'quote_booking', 'preview_cancellation'].includes(name)) {
        return send(res, 404, { message: `dev-backend does not expose ${name}` });
      }
      return send(res, 200, await callFunction(name, await readBody(req)));
    }

    // ── PostgREST: reads ──────────────────────────────────────
    if (path.startsWith('/rest/v1/')) {
      const table = path.slice('/rest/v1/'.length);
      if (!READABLE.has(table)) {
        return send(res, 403, {
          message: `dev-backend serves the public catalogue only; "${table}" is not part of it`,
        });
      }
      const { sql, values } = buildSelect(table, url.searchParams);
      const { rows } = await pool.query(sql, values);
      return send(res, 200, rows);
    }

    return send(res, 404, { message: 'not found' });
  } catch (error) {
    // Database errors carry the machine-readable code the clients
    // branch on (dates_taken, price_changed…). Pass it through in the
    // shape the Edge Functions use.
    const code = error.message ?? 'error';
    let detail = {};
    try { detail = error.detail ? JSON.parse(error.detail) : {}; } catch { detail = {}; }
    console.error(`${req.method} ${req.url} → ${code}`);
    return send(res, 400, { error: code, message: code, detail });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('╭──────────────────────────────────────────────────────────╮');
  console.log('│  DEV BACKEND — local only, no auth, no RLS, no Stripe     │');
  console.log('╰──────────────────────────────────────────────────────────╯');
  console.log(`  listening   http://127.0.0.1:${PORT}`);
  console.log(`  database    ${CONNECTION.replace(/:[^:@/]*@/, ':***@')}`);
  console.log('');
  console.log('  Business logic still comes from the real SQL functions.');
  console.log('  The security boundary does NOT — see tests/security.test.mjs.');
});
