// ============================================================
// Test harness.
//
// Tests run against a real Postgres with the real migrations
// applied — the same files CI deploys — because the things worth
// testing here (an exclusion constraint under concurrency, an RLS
// policy, integer refund maths) are all things a mock would happily
// get wrong.
//
// Every test builds its own tenant with a unique slug, so the suite
// is order-independent and can run against a seeded database.
// ============================================================
import pg from 'pg';
import { randomUUID } from 'node:crypto';

// Integer cents must arrive as integers, and int8 as a number we can
// compare. Postgres returns bigint as a string by default.
pg.types.setTypeParser(20, (v) => Number(v));   // int8
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric

export const CONNECTION =
  process.env.DATABASE_URL ||
  'postgresql://postgres@127.0.0.1:55432/powersports';

export function client() {
  return new pg.Client({ connectionString: CONNECTION });
}

export async function connected() {
  const c = client();
  await c.connect();
  return c;
}

/** Run fn with a dedicated connection, always released. */
export async function withClient(fn) {
  const c = await connected();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

let pool;
export async function db() {
  if (!pool) {
    pool = new pg.Pool({ connectionString: CONNECTION, max: 10 });
  }
  return pool;
}

export async function q(text, params = []) {
  const p = await db();
  const r = await p.query(text, params);
  return r.rows;
}

export async function one(text, params = []) {
  const rows = await q(text, params);
  return rows[0];
}

export async function closeAll() {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}

// ── error helpers ────────────────────────────────────────────
// The write functions raise a stable machine-readable message; the
// human copy lives in the clients. Tests assert on the code.

export async function expectFailure(promise, code) {
  try {
    await promise;
  } catch (err) {
    const message = err.message || '';
    if (code && !message.includes(code)) {
      throw new Error(`expected failure "${code}", got "${message}"`);
    }
    return err;
  }
  throw new Error(`expected failure "${code}", but the call succeeded`);
}

// ── fixtures ─────────────────────────────────────────────────

let seq = 0;
export function uniqueSlug(prefix = 'test') {
  // Test FILES are separate processes, so a per-module counter plus a
  // millisecond is not enough on its own — two files can mint the
  // same slug in the same tick. The random block makes collisions
  // between processes a non-event.
  const rand = randomUUID().replace(/-/g, '').slice(0, 8);
  return `${prefix}-${Date.now().toString(36)}-${(seq++).toString(36)}-${rand}`.slice(0, 40);
}

/**
 * A complete, minimal operator: tenant, location, staff in all three
 * roles, machines, an add-on, and a published waiver.
 */
export async function makeTenant(overrides = {}) {
  const slug = uniqueSlug(overrides.slugPrefix || 'tnt');
  const tenant = await one(
    `insert into tenants (
       slug, name, timezone, tax_rate_bps,
       multiday_threshold_days, multiday_discount_bps,
       hold_minutes, turnaround_slots, availability_window_days,
       sells_half_days, damage_waiver_enabled, min_operator_age,
       cancellation_tiers
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     returning *`,
    [
      slug,
      overrides.name || 'Test Rentals',
      overrides.timezone || 'America/Denver',
      overrides.tax_rate_bps ?? 0,
      overrides.multiday_threshold_days ?? 3,
      overrides.multiday_discount_bps ?? 0,
      overrides.hold_minutes ?? 20,
      overrides.turnaround_slots ?? 0,
      overrides.availability_window_days ?? 120,
      overrides.sells_half_days ?? false,
      overrides.damage_waiver_enabled ?? false,
      JSON.stringify(overrides.min_operator_age ?? {}),
      JSON.stringify(
        overrides.cancellation_tiers ?? [
          { hours_before: 168, refund_bps: 10000 },
          { hours_before: 48, refund_bps: 5000 },
          { hours_before: 0, refund_bps: 0 },
        ],
      ),
    ],
  );

  const location = await one(
    `insert into locations (tenant_id, code, name) values ($1, 'MAIN', 'Main Yard') returning *`,
    [tenant.id],
  );

  const staff = {};
  for (const role of ['owner', 'manager', 'staff']) {
    const userId = randomUUID();
    await q(`insert into auth.users (id, email) values ($1, $2)`, [
      userId,
      `${role}-${slug}@example.test`,
    ]);
    staff[role] = await one(
      `insert into staff_memberships (tenant_id, user_id, role, display_name)
       values ($1, $2, $3, $4) returning *`,
      [tenant.id, userId, role, `${role} ${slug}`],
    );
  }

  const machines = [];
  const specs = overrides.machines || [
    { code: 'UTV-01', category: 'utv', seats: 4, day_rate_cents: 50000, deposit_cents: 150000 },
    { code: 'UTV-02', category: 'utv', seats: 4, day_rate_cents: 50000, deposit_cents: 150000 },
    { code: 'ATV-01', category: 'atv', seats: 2, day_rate_cents: 25000, deposit_cents: 80000 },
  ];
  for (const [i, m] of specs.entries()) {
    machines.push(
      await one(
        `insert into machines (
           tenant_id, location_id, code, display_name, category, seats,
           day_rate_cents, half_day_rate_cents, deposit_cents,
           damage_waiver_cents_per_day, sort)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
        [
          tenant.id, location.id, m.code, m.display_name || m.code,
          m.category, m.seats, m.day_rate_cents,
          // `in` rather than ??: a test that explicitly sets null is
          // testing the unset-rate fallback and must not be defaulted.
          'half_day_rate_cents' in m
            ? m.half_day_rate_cents
            : Math.ceil(m.day_rate_cents * 0.6),
          m.deposit_cents, m.damage_waiver_cents_per_day ?? 4000, i,
        ],
      ),
    );
  }

  await q(
    `insert into addons (tenant_id, key, label, basis, unit_cents, max_quantity)
     values ($1,'helmets','Helmets','per_rider_day',1500,12),
            ($1,'delivery','Delivery','per_trip',12500,1),
            ($1,'fuel','Prepaid fuel','per_day',6500,1)`,
    [tenant.id],
  );

  const waiver = await one(
    `insert into waiver_documents (tenant_id, version, title, body, body_sha256, published_at)
     values ($1, 'v1', 'Rental agreement',
             '[{"heading":"Risk","body":"You accept the risk."}]'::jsonb, '', now())
     returning *`,
    [tenant.id],
  );

  return { tenant, location, staff, machines, waiver, slug };
}

/** Today, in the tenant's timezone, as an ISO date string. */
export async function tenantToday(tz = 'America/Denver') {
  const row = await one(`select app.tenant_today($1) as d`, [tz]);
  return isoDate(row.d);
}

export function isoDate(d) {
  if (typeof d === 'string') return d.slice(0, 10);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
}

export function addDays(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * A create_booking payload with sensible defaults, so a test only
 * states the thing it is actually about.
 */
export function bookingPayload(fx, opts = {}) {
  const start = opts.start;
  const end = opts.end || opts.start;
  const machines = opts.machines || [fx.machines[0]];
  return {
    tenant_slug: fx.slug,
    source: opts.source || 'web',
    idempotency_key: opts.idempotency_key,
    actor: opts.actor,
    initial_status: opts.initial_status,
    rider_count: opts.riders ?? 1,
    client_total_cents: opts.client_total_cents,
    customer: opts.customer || {
      full_name: 'Test Customer',
      email: opts.email || `customer-${randomUUID().slice(0, 8)}@example.test`,
      phone: null,
    },
    lines: machines.map((m) => ({
      machine_id: m.id,
      start_date: start,
      end_date: end,
      start_slot: opts.start_slot || 'full_day',
      end_slot: opts.end_slot || 'full_day',
    })),
    addons: opts.addons || [],
    damage_waiver: opts.damage_waiver ?? false,
    riders: opts.riders_list || [
      { full_name: 'Test Customer', date_of_birth: '1990-01-01', is_primary: true },
    ],
    waiver: opts.waiver === null ? {} : {
      document_id: fx.waiver.id,
      signature_path: 'waiver-signatures/test/sig.png',
      signer_name: 'Test Customer',
      user_agent: 'node:test',
    },
  };
}

/** Price a payload the way the server will, so a test can echo it back. */
export async function serverTotal(fx, payload) {
  const row = await one(`select public.quote_booking($1, $2, $3, $4, $5) as q`, [
    fx.slug,
    JSON.stringify(payload.lines),
    payload.rider_count,
    JSON.stringify(payload.addons),
    payload.damage_waiver,
  ]);
  return row.q.total_cents;
}

export async function createBooking(fx, opts = {}) {
  const payload = bookingPayload(fx, opts);
  if (payload.client_total_cents === undefined && !opts.skipTotal) {
    payload.client_total_cents = await serverTotal(fx, payload);
  }
  const row = await one(`select app.create_booking($1) as r`, [JSON.stringify(payload)]);
  return row.r;
}
