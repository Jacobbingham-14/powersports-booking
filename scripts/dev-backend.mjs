// ============================================================
// DEVELOPMENT ONLY. NOT PostgREST. NOT GoTrue. NOT AN EDGE RUNTIME.
//
// A stand-in for the three things this codebase talks to — PostgREST,
// Supabase Auth, and the Edge Functions — so the customer site, the
// embed widget AND the operator app can be run and demonstrated
// against a local Postgres with no cloud account, no Stripe keys and
// no mail provider.
//
// What makes it honest rather than a mock:
//
//   * it holds NO business logic. Reads go to the same catalog_* and
//     op_* views; writes go to the same `svc_*` functions migration
//     0013 defines. Pricing, availability, the exclusion constraint,
//     the waiver rule and the state machine are all really running.
//
//   * RLS IS ENFORCED. Every request is identified, and a signed-in
//     user's query runs under `set local role authenticated` with
//     their claims in request.jwt.claims — exactly what PostgREST
//     does. So the operator app really is reading through the
//     policies in 0011, and a policy mistake shows up here.
//
// What it still does NOT do:
//   * talk to Stripe. Bookings come back "held, pay at the shop",
//     the same honest path a tenant without a connected account gets.
//   * send email. Notifications queue in the outbox, unsent, and the
//     operator app shows them as queued — which is the point.
//   * implement the parts of PostgREST and GoTrue nothing here uses.
//
// The security TESTS remain the authority on the boundary; this is a
// convenience, not evidence. Never run it anywhere but a laptop.
// ============================================================
import { createServer } from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';

const PORT = Number(process.env.DEV_API_PORT ?? 54321);
const CONNECTION = process.env.DATABASE_URL ??
  'postgresql://postgres@127.0.0.1:55432/powersports';

// Stand-ins for the two Supabase keys. The service one is a shared
// secret between this process and the operator app's server side.
const ANON_KEY = 'dev-backend';
const SERVICE_KEY = process.env.DEV_SERVICE_KEY ?? 'dev-service-role-key';
const JWT_SECRET = process.env.DEV_JWT_SECRET ??
  'super-secret-jwt-token-with-at-least-32-characters-long';

// Match PostgREST's JSON shapes, or clients written against the real
// thing break here for reasons that have nothing to do with them.
//   date     → "2026-08-18"       (node-pg would hand back a Date,
//                                  which serialises to a full instant
//                                  and shifts by the server's offset)
//   int8     → a number
//   numeric  → a number
pg.types.setTypeParser(1082, (value) => value);
pg.types.setTypeParser(20, (value) => Number(value));
pg.types.setTypeParser(1700, (value) => Number(value));

const pool = new pg.Pool({ connectionString: CONNECTION, max: 10 });

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'Access-Control-Expose-Headers': 'content-range',
  'Content-Type': 'application/json',
};

// Relations a client may name. The database decides what it can
// actually see; this is only here so a typo fails loudly rather than
// quietly reading something unintended.
const READABLE = new Set([
  // public catalogue
  'catalog_tenants', 'catalog_machines', 'catalog_addons',
  'catalog_waiver_documents', 'catalog_locations', 'booking_transitions',
  // customer's own
  'bookings', 'booking_items', 'booking_addons', 'riders', 'waiver_signatures',
  // operator
  'op_today', 'op_booking_summary', 'op_calendar_cells', 'op_fleet',
  'op_payments', 'op_booking_timeline', 'op_utilization_90d',
  'op_utilization_by_category_90d', 'availability_blocks', 'notifications',
  'machines', 'customers', 'payment_events', 'inspections', 'booking_events',
  'staff_memberships', 'season_windows', 'addons', 'locations', 'tenants',
  // telemetry
  'op_live_positions', 'op_geofences', 'op_open_breaches',
  'devices', 'machine_positions', 'geofences', 'geofence_breaches',
]);

const CALLABLE = new Set([
  'get_availability', 'quote_booking', 'preview_cancellation', 'utilization_report',
  'svc_create_booking', 'svc_confirm_payment', 'svc_cancel_booking',
  'svc_record_refund', 'svc_record_refund_failure', 'svc_reschedule_booking',
  'svc_cancellation_preview', 'svc_check_in', 'svc_return', 'svc_close',
  'svc_no_show', 'svc_swap_machine', 'svc_record_inspection',
  'svc_deposit_authorize', 'svc_settle_deposit', 'svc_create_block',
  'svc_delete_block', 'svc_set_machine_state', 'svc_update_machine',
  'svc_set_season_window', 'svc_resolve_staff', 'svc_tenant_config',
  'svc_claim_notifications', 'svc_mark_notification_sent',
  'svc_mark_notification_failed', 'svc_notification_context',
  'svc_ingest_telemetry', 'svc_acknowledge_breach', 'svc_upsert_geofence',
]);

const send = (res, status, body) => res.writeHead(status, CORS).end(JSON.stringify(body));

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

// ── JWT, signed the way GoTrue signs ─────────────────────────
const b64url = (input) => Buffer.from(input).toString('base64url');

function signJwt(payload, ttlSeconds = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + ttlSeconds, iss: 'dev-backend' };
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const data = `${head}.${b64url(JSON.stringify(body))}`;
  const sig = createHmac('sha256', JWT_SECRET).update(data).digest('base64url');
  return { token: `${data}.${sig}`, expiresAt: body.exp };
}

function verifyJwt(token) {
  if (!token || token.split('.').length !== 3) return null;
  const [head, body, sig] = token.split('.');
  const expected = createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url');
  if (sig !== expected) return null;
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  if (claims.exp && claims.exp < Math.floor(Date.now() / 1000)) return null;
  return claims;
}

const refreshTokens = new Map();

function sessionFor(user) {
  const { token, expiresAt } = signJwt({
    sub: user.id, email: user.email, role: 'authenticated', aud: 'authenticated',
  });
  const refresh = randomUUID().replace(/-/g, '');
  refreshTokens.set(refresh, user.id);
  return {
    access_token: token,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: expiresAt,
    refresh_token: refresh,
    user: {
      id: user.id, aud: 'authenticated', role: 'authenticated', email: user.email,
      email_confirmed_at: user.email_confirmed_at,
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: {}, identities: [], created_at: user.created_at,
      updated_at: user.created_at,
    },
  };
}

/** The service key bypasses RLS, as the real one does. Anything else
    is a user token whose claims the database will judge. */
function identify(req) {
  const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const apikey = req.headers.apikey ?? '';
  if (bearer === SERVICE_KEY || apikey === SERVICE_KEY) return { role: 'service_role' };
  const claims = verifyJwt(bearer);
  if (claims) return { role: 'authenticated', claims };
  return { role: 'anon', claims: { role: 'anon' } };
}

/** SET LOCAL ROLE plus the claims GUC — what PostgREST does, so the
    RLS policies in 0011 are the thing actually deciding. */
async function asIdentity(identity, fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('request.jwt.claims', $1, true)`,
      [JSON.stringify(identity.claims ?? { role: identity.role })]);
    await client.query(`set local role ${identity.role}`);
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ── the slice of PostgREST's query syntax this codebase uses ──
const OPERATORS = {
  eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=',
  like: 'like', ilike: 'ilike',
};

function condition(column, raw, values) {
  if (!/^[a-z0-9_]+$/i.test(column)) throw new Error(`bad column "${column}"`);
  const cut = raw.indexOf('.');
  const op = raw.slice(0, cut);
  const value = raw.slice(cut + 1);

  if (op === 'is') {
    if (value === 'null') return `"${column}" is null`;
    if (value === 'not.null') return `"${column}" is not null`;
    return `"${column}" is ${value === 'true'}`;
  }
  if (op === 'in') {
    const items = value.replace(/^\(|\)$/g, '').split(',').map((v) => v.replace(/^"|"$/g, ''));
    const holes = items.map((item) => { values.push(item); return `$${values.length}`; });
    return `"${column}" in (${holes.join(',')})`;
  }
  if (!OPERATORS[op]) throw new Error(`dev-backend does not implement the "${op}" filter`);

  // PostgREST spells the wildcard `*`.
  values.push(op === 'like' || op === 'ilike' ? value.replace(/\*/g, '%') : value);
  return `"${column}" ${OPERATORS[op]} $${values.length}`;
}

function buildSelect(table, params) {
  const values = [];
  const where = [];

  for (const [key, raw] of params) {
    if (['select', 'order', 'limit', 'offset'].includes(key)) continue;
    if (key === 'or') {
      const inner = raw.replace(/^\(|\)$/g, '');
      // Split on commas that are not inside (…) — `in` lists.
      const parts = inner.split(/,(?![^(]*\))/);
      where.push('(' + parts.map((part) => {
        const cut = part.indexOf('.');
        return condition(part.slice(0, cut), part.slice(cut + 1), values);
      }).join(' or ') + ')');
      continue;
    }
    where.push(condition(key, raw, values));
  }

  let sql = `select * from "${table}"`;
  if (where.length) sql += ` where ${where.join(' and ')}`;

  const order = params.get('order');
  if (order) {
    sql += ' order by ' + order.split(',').map((clause) => {
      const [column, ...rest] = clause.split('.');
      if (!/^[a-z0-9_]+$/i.test(column)) throw new Error('bad order column');
      const desc = rest.includes('desc');
      const nulls = rest.includes('nullslast') ? ' nulls last'
        : rest.includes('nullsfirst') ? ' nulls first' : '';
      return `"${column}" ${desc ? 'desc' : 'asc'}${nulls}`;
    }).join(', ');
  }

  const limit = params.get('limit');
  if (limit) sql += ` limit ${Number(limit)}`;
  const offset = params.get('offset');
  if (offset) sql += ` offset ${Number(offset)}`;

  return { sql, values };
}

/** Named-argument RPC. Objects and arrays go across as jsonb text. */
async function callFunction(client, name, args) {
  const keys = Object.keys(args);
  const holes = keys.map((key, i) => `${key} => $${i + 1}`).join(', ');
  const values = keys.map((key) => {
    const value = args[key];
    return value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
  });
  // setof-returning functions need a FROM; scalar ones do not. Try
  // the scalar shape first and fall back, so both work.
  try {
    const { rows } = await client.query(`select public.${name}(${holes}) as result`, values);
    return rows[0].result;
  } catch (error) {
    if (!/set-returning|returns record|table function/i.test(error.message)) throw error;
    const { rows } = await client.query(`select * from public.${name}(${holes})`, values);
    return rows;
  }
}

const SERVICE = { role: 'service_role' };

const server = createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return res.writeHead(204, CORS).end();

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  try {
    // ── Auth ──────────────────────────────────────────────────
    if (path === '/auth/v1/token') {
      const grant = url.searchParams.get('grant_type');
      const body = await readBody(req);

      if (grant === 'password') {
        const { rows } = await pool.query(
          `select id, email, email_confirmed_at, created_at
           from auth.users
           where lower(email) = lower($1)
             and encrypted_password is not null
             and encrypted_password = extensions.crypt($2, encrypted_password)`,
          [body.email ?? '', body.password ?? ''],
        );
        if (!rows.length) {
          return send(res, 400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
        }
        await pool.query(`update auth.users set last_sign_in_at = now() where id = $1`, [rows[0].id]);
        return send(res, 200, sessionFor(rows[0]));
      }

      if (grant === 'refresh_token') {
        const userId = refreshTokens.get(body.refresh_token);
        if (!userId) {
          return send(res, 400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' });
        }
        refreshTokens.delete(body.refresh_token);
        const { rows } = await pool.query(
          `select id, email, email_confirmed_at, created_at from auth.users where id = $1`, [userId]);
        return send(res, 200, sessionFor(rows[0]));
      }

      return send(res, 400, { error: 'unsupported_grant_type' });
    }

    if (path === '/auth/v1/user' && req.method === 'GET') {
      const identity = identify(req);
      if (identity.role !== 'authenticated') {
        return send(res, 401, { message: 'invalid claim: missing sub claim' });
      }
      const { rows } = await pool.query(
        `select id, email, email_confirmed_at, created_at from auth.users where id = $1`,
        [identity.claims.sub]);
      if (!rows.length) return send(res, 401, { message: 'user not found' });
      return send(res, 200, sessionFor(rows[0]).user);
    }

    if (path === '/auth/v1/logout') return res.writeHead(204, CORS).end();

    if (path === '/auth/v1/otp') {
      // No mail provider locally, and saying so beats a silent no-op.
      return send(res, 400, {
        error: 'not_available_locally',
        error_description:
          'The dev backend cannot send email. Sign in with a password — see docs/DEMO.md.',
      });
    }

    // ── Edge Function: create-booking ─────────────────────────
    if (path === '/functions/v1/create-booking') {
      const body = await readBody(req);
      // The real function uploads the signature to private storage
      // and passes back a path. There is no storage here, so record a
      // path that is obviously local — the waiver row must still
      // exist for app.create_booking() to accept the booking at all.
      const signaturePath = body.waiver?.signature_data_url
        ? `dev-local/${randomUUID()}.png` : null;

      const created = await asIdentity(SERVICE, (client) => callFunction(client, 'svc_create_booking', {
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
      }));

      // No Stripe locally: the same response a tenant without a
      // connected account gets, so checkout renders its real
      // "held for you, call to pay" path.
      return send(res, 200, { ...created, payment: null, warning: 'payments_not_configured' });
    }

    // ── Edge Function: booking-actions ────────────────────────
    if (path === '/functions/v1/booking-actions') {
      const body = await readBody(req);
      const { rows } = await pool.query(
        `select b.id from bookings b join tenants t on t.id = b.tenant_id
         where t.slug = $1 and b.code = $2`,
        [body.tenant_slug, String(body.booking_code ?? '').toUpperCase()]);
      if (!rows.length) return send(res, 404, { error: 'booking_not_found' });
      const bookingId = rows[0].id;

      // NOTE: the real function checks the caller's JWT against the
      // booking's customer here. Demonstration only.
      if (body.action === 'preview_cancellation') {
        return send(res, 200, {
          preview: await asIdentity(SERVICE, (c) =>
            callFunction(c, 'svc_cancellation_preview', { booking_id: bookingId })),
        });
      }
      if (body.action === 'cancel') {
        const result = await asIdentity(SERVICE, (c) => callFunction(c, 'svc_cancel_booking', {
          booking_id: bookingId, actor_kind: 'customer', reason: body.reason ?? null,
        }));
        return send(res, 200, {
          cancelled: true, refund_cents: result.refund_cents,
          refund_status: 'none', policy: result.policy,
        });
      }
      return send(res, 400, { error: 'unknown_action' });
    }

    // ── PostgREST: RPC ────────────────────────────────────────
    if (path.startsWith('/rest/v1/rpc/')) {
      const name = path.slice('/rest/v1/rpc/'.length);
      if (!CALLABLE.has(name)) return send(res, 404, { message: `unknown function ${name}` });
      const args = await readBody(req);
      const identity = identify(req);
      return send(res, 200, await asIdentity(identity, (c) => callFunction(c, name, args)));
    }

    // ── PostgREST: reads ──────────────────────────────────────
    if (path.startsWith('/rest/v1/')) {
      const table = path.slice('/rest/v1/'.length);
      if (!READABLE.has(table)) {
        return send(res, 404, { message: `dev-backend does not expose "${table}"` });
      }
      if (req.method !== 'GET') {
        // Writes go through svc_* functions. There is no table-write
        // path in production either, so there is none here.
        return send(res, 405, { message: 'writes go through the svc_* functions' });
      }
      const { sql, values } = buildSelect(table, url.searchParams);
      const identity = identify(req);
      const rows = await asIdentity(identity, async (client) => {
        const result = await client.query(sql, values);
        return result.rows;
      });
      return send(res, 200, rows);
    }

    return send(res, 404, { message: 'not found' });
  } catch (error) {
    // Database errors carry the machine-readable code the clients
    // branch on (dates_taken, price_changed…). Pass it through in the
    // shape both PostgREST and the Edge Functions use.
    const code = error.message ?? 'error';
    let detail = {};
    try { detail = error.detail ? JSON.parse(error.detail) : {}; } catch { detail = { detail: error.detail }; }
    console.error(`${req.method} ${req.url} → ${code}`);
    return send(res, 400, { error: code, message: code, code: error.code, detail, hint: error.hint ?? null });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('╭──────────────────────────────────────────────────────────╮');
  console.log('│  DEV BACKEND — local only. No Stripe, no email.           │');
  console.log('╰──────────────────────────────────────────────────────────╯');
  console.log(`  listening   http://127.0.0.1:${PORT}`);
  console.log(`  database    ${CONNECTION.replace(/:[^:@/]*@/, ':***@')}`);
  console.log(`  anon key    ${ANON_KEY}`);
  console.log(`  service key ${SERVICE_KEY}`);
  console.log('');
  console.log('  Business logic comes from the real SQL functions, and RLS is');
  console.log('  enforced per request. tests/security.test.mjs is still the');
  console.log('  authority on the boundary — this is convenience, not evidence.');
});
