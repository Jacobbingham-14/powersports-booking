// ============================================================
// THE SECURITY BOUNDARY
//
// The publishable key is public — it ships in a script tag on
// strangers' websites. These tests connect AS the anon and
// authenticated roles, exactly as PostgREST does, and assert what
// each of them can and cannot reach.
//
// The prototype let a customer PATCH bookings.status with that key.
// The tests below exist so that cannot come back.
// ============================================================
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  q, one, connected, closeAll, makeTenant, tenantToday, addDays, createBooking,
} from './helpers/db.mjs';

let today;
before(async () => { today = await tenantToday(); });
after(async () => { await closeAll(); });

/**
 * Run as a PostgREST role would: SET ROLE plus the JWT claims GUC,
 * which is exactly the context RLS policies see in production.
 */
async function asRole(role, claims, fn) {
  const c = await connected();
  try {
    await c.query('begin');
    if (claims) {
      await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
    }
    await c.query(`set local role ${role}`);
    return await fn(c);
  } finally {
    await c.query('rollback').catch(() => {});
    await c.end();
  }
}

const asAnon = (fn) => asRole('anon', { role: 'anon' }, fn);
const asUser = (userId, fn) =>
  asRole('authenticated', { role: 'authenticated', sub: userId }, fn);

/**
 * A refused statement aborts the transaction, so each attempt runs
 * inside its own savepoint. Without this the second assertion in a
 * test reports "current transaction is aborted" and hides the real
 * result.
 */
async function denied(client, sql, params = []) {
  await client.query('savepoint attempt');
  try {
    await client.query(sql, params);
  } catch (err) {
    await client.query('rollback to savepoint attempt');
    return err;
  }
  await client.query('rollback to savepoint attempt');
  throw new Error(`expected this to be denied: ${sql}`);
}

// ── anonymous ────────────────────────────────────────────────

test('anon cannot read a single base table', async () => {
  const fx = await makeTenant();
  await createBooking(fx, { start: addDays(today, 5), end: addDays(today, 5) });

  const tables = [
    'tenants', 'machines', 'bookings', 'booking_items', 'customers',
    'payment_events', 'waiver_signatures', 'machine_occupancy',
    'staff_memberships', 'notifications', 'booking_events', 'riders',
  ];

  await asAnon(async (c) => {
    for (const t of tables) {
      const err = await denied(c, `select * from ${t} limit 1`);
      assert.match(err.message, /permission denied/,
        `anon should hold no privilege on ${t}, got: ${err.message}`);
    }
  });
});

test('anon cannot write anything, anywhere', async () => {
  const fx = await makeTenant();
  const b = await createBooking(fx, { start: addDays(today, 5), end: addDays(today, 5) });

  await asAnon(async (c) => {
    // The exact attack the prototype was open to.
    const err = await denied(c,
      `update bookings set status = 'cancelled' where id = $1`, [b.booking_id]);
    assert.match(err.message, /permission denied/);

    await denied(c, `insert into bookings (tenant_id, code, customer_id, status)
                     values ($1,'HACK-1',gen_random_uuid(),'confirmed')`, [fx.tenant.id]);
    await denied(c, `delete from machine_occupancy`);
    await denied(c, `update machines set day_rate_cents = 1`);
    await denied(c, `insert into payment_events (tenant_id, booking_id, kind, purpose, amount_cents)
                     values ($1,$2,'capture','rental',1)`, [fx.tenant.id, b.booking_id]);
  });

  const still = await one(`select status from bookings where id=$1`, [b.booking_id]);
  assert.equal(still.status, 'pending_payment');
});

test('anon cannot call any write function', async () => {
  const fx = await makeTenant();
  await asAnon(async (c) => {
    for (const sql of [
      `select app.create_booking('{}'::jsonb)`,
      `select app.cancel_booking(gen_random_uuid())`,
      `select app.expire_stale_pending()`,
      `select public.run_expiry_job()`,
      `select app.create_block($1, gen_random_uuid(), current_date, current_date, 'maintenance', gen_random_uuid())`,
    ]) {
      const err = await denied(c, sql, sql.includes('$1') ? [fx.tenant.id] : []);
      assert.match(err.message, /permission denied|does not exist/,
        `should not be callable by anon: ${sql}`);
    }
  });
});

test('anon can read the catalogue, and only the catalogue', async () => {
  const fx = await makeTenant();
  await asAnon(async (c) => {
    const tenants = await c.query(`select * from catalog_tenants where slug = $1`, [fx.slug]);
    assert.equal(tenants.rows.length, 1);

    // The columns that must never leave the server.
    const cols = Object.keys(tenants.rows[0]);
    for (const secret of ['stripe_account_id', 'platform_fee_bps', 'platform_fee_flat_cents', 'payment_mode']) {
      assert.ok(!cols.includes(secret), `catalog_tenants must not expose ${secret}`);
    }

    const machines = await c.query(`select * from catalog_machines where tenant_id = $1`, [fx.tenant.id]);
    assert.equal(machines.rows.length, fx.machines.length);
    assert.ok(!Object.keys(machines.rows[0]).includes('engine_hours'),
      'the fleet catalogue is not the fleet record');
  });
});

test('anon can price and check availability but cannot see who booked', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 7);
  await createBooking(fx, { start, end: start, machines: [fx.machines[0]] });

  await asAnon(async (c) => {
    const avail = await c.query(`select public.get_availability($1) as a`, [fx.slug]);
    assert.ok(avail.rows[0].a.days);

    const quote = await c.query(
      `select public.quote_booking($1,$2,1,'[]'::jsonb,false) as q`,
      [fx.slug, JSON.stringify([{ machine_id: fx.machines[1].id, start_date: start, end_date: start }])],
    );
    assert.equal(quote.rows[0].q.total_cents, 50000);
  });
});

// ── signed-in customers ──────────────────────────────────────

test('a customer sees their own booking and nobody else’s', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 9);

  const userId = (await one(
    `insert into auth.users (id, email) values (gen_random_uuid(), $1) returning id`,
    [`self-${fx.slug}@example.test`])).id;

  const mine = await createBooking(fx, {
    start, end: start, machines: [fx.machines[0]],
    customer: { full_name: 'Self', email: `self-${fx.slug}@example.test`, auth_user_id: userId },
  });
  const theirs = await createBooking(fx, {
    start, end: start, machines: [fx.machines[1]],
    email: `other-${fx.slug}@example.test`,
  });

  await q(`update customers set auth_user_id = $1 where email = $2 and tenant_id = $3`,
    [userId, `self-${fx.slug}@example.test`, fx.tenant.id]);

  await asUser(userId, async (c) => {
    const rows = await c.query(`select id, code from bookings`);
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].code, mine.code);
    assert.ok(!rows.rows.some((r) => r.id === theirs.booking_id));

    const items = await c.query(`select booking_id from booking_items`);
    assert.ok(items.rows.every((r) => r.booking_id === mine.booking_id));

    // Their own waiver, yes. The money ledger, no.
    const sigs = await c.query(`select id from waiver_signatures`);
    assert.equal(sigs.rows.length, 1);
    const payments = await c.query(`select id from payment_events`);
    assert.equal(payments.rows.length, 0, 'customers do not read the ledger');
  });
});

test('a signed-in customer still cannot write', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 11);
  const userId = (await one(
    `insert into auth.users (id, email) values (gen_random_uuid(), $1) returning id`,
    [`w-${fx.slug}@example.test`])).id;
  const b = await createBooking(fx, { start, end: start, email: `w-${fx.slug}@example.test` });
  await q(`update customers set auth_user_id = $1 where email = $2`,
    [userId, `w-${fx.slug}@example.test`]);

  await asUser(userId, async (c) => {
    const err = await denied(c,
      `update bookings set status = 'cancelled' where id = $1`, [b.booking_id]);
    assert.match(err.message, /permission denied/);
    await denied(c, `delete from booking_items where booking_id = $1`, [b.booking_id]);
    await denied(c, `update customers set full_name = 'x'`);
  });
});

test('a customer cannot see the fleet’s occupancy', async () => {
  const fx = await makeTenant();
  const userId = (await one(
    `insert into auth.users (id, email) values (gen_random_uuid(), $1) returning id`,
    [`occ-${fx.slug}@example.test`])).id;
  await createBooking(fx, { start: addDays(today, 13), end: addDays(today, 13) });

  await asUser(userId, async (c) => {
    const rows = await c.query(`select * from machine_occupancy`);
    assert.equal(rows.rows.length, 0,
      'a customer learns availability from the clamped function, not from the schedule');
  });
});

// ── staff ────────────────────────────────────────────────────

test('staff read their own tenant and no other', async () => {
  const a = await makeTenant();
  const b = await makeTenant();
  await createBooking(a, { start: addDays(today, 15), end: addDays(today, 15) });
  await createBooking(b, { start: addDays(today, 15), end: addDays(today, 15) });

  await asUser(a.staff.owner.user_id, async (c) => {
    const bookings = await c.query(`select tenant_id from bookings`);
    assert.ok(bookings.rows.length >= 1);
    assert.ok(bookings.rows.every((r) => r.tenant_id === a.tenant.id),
      'not one row from another operator');

    const machines = await c.query(`select tenant_id from machines`);
    assert.ok(machines.rows.every((r) => r.tenant_id === a.tenant.id));

    const customers = await c.query(`select tenant_id from customers`);
    assert.ok(customers.rows.every((r) => r.tenant_id === a.tenant.id),
      'one operator can never see another operator’s customer list');

    const payments = await c.query(`select tenant_id from payment_events`);
    assert.ok(payments.rows.every((r) => r.tenant_id === a.tenant.id));
  });
});

test('the operator views respect RLS rather than bypassing it', async () => {
  const a = await makeTenant();
  const b = await makeTenant();
  await createBooking(a, { start: addDays(today, 17), end: addDays(today, 17) });
  await createBooking(b, { start: addDays(today, 17), end: addDays(today, 17) });

  await asUser(a.staff.staff.user_id, async (c) => {
    for (const view of ['op_booking_summary', 'op_today', 'op_fleet', 'op_calendar_cells', 'op_payments']) {
      const rows = await c.query(`select tenant_id from ${view}`);
      assert.ok(
        rows.rows.every((r) => r.tenant_id === a.tenant.id),
        `${view} leaked another tenant's rows — security_invoker is not set`,
      );
    }
  });
});

test('a deactivated staff member loses access immediately', async () => {
  const fx = await makeTenant();
  await createBooking(fx, { start: addDays(today, 19), end: addDays(today, 19) });

  await asUser(fx.staff.staff.user_id, async (c) => {
    const rows = await c.query(`select id from bookings`);
    assert.ok(rows.rows.length >= 1);
  });

  await q(`update staff_memberships set active = false where id = $1`, [fx.staff.staff.id]);

  await asUser(fx.staff.staff.user_id, async (c) => {
    const rows = await c.query(`select id from bookings`);
    assert.equal(rows.rows.length, 0);
  });
});

test('staff still cannot write directly — only through the functions', async () => {
  const fx = await makeTenant();
  const b = await createBooking(fx, { start: addDays(today, 21), end: addDays(today, 21) });

  await asUser(fx.staff.owner.user_id, async (c) => {
    const err = await denied(c,
      `update bookings set total_cents = 1 where id = $1`, [b.booking_id]);
    assert.match(err.message, /permission denied/,
      'even an owner edits money through the ledger, not with an UPDATE');
    await denied(c, `insert into machine_occupancy (tenant_id, machine_id, span, kind)
                     values ($1,$2,int8range(1,2),'maintenance')`,
      [fx.tenant.id, fx.machines[0].id]);
  });
});

test('a staff member of one tenant cannot act on another tenant', async () => {
  const a = await makeTenant();
  const b = await makeTenant();

  await assert.rejects(
    () => one(`select app.create_block($1,$2,$3,$4,'maintenance',$5,null) as r`, [
      b.tenant.id, b.machines[0].id, addDays(today, 3), addDays(today, 4), a.staff.owner.id,
    ]),
    /not_staff_of_tenant/,
  );

  await assert.rejects(
    () => one(`select app.set_machine_state($1,'offline',$2,null) as r`,
      [b.machines[0].id, a.staff.manager.id]),
    /not_staff_of_tenant/,
  );
});

test('counter staff cannot do a manager’s job', async () => {
  const fx = await makeTenant();
  await assert.rejects(
    () => one(`select app.set_machine_state($1,'offline',$2,null) as r`,
      [fx.machines[0].id, fx.staff.staff.id]),
    /insufficient_role/,
  );
});

// ── structural guarantees ────────────────────────────────────

test('every table in public has row level security enabled', async () => {
  const rows = await q(
    `select c.relname from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`);
  assert.deepEqual(rows, [], `tables without RLS: ${rows.map((r) => r.relname).join(', ')}`);
});

test('anon can read the catalogue and nothing else', async () => {
  // Supabase grants anon SELECT on every table created in public by
  // default. RLS denies the rows, but a privilege nobody intended is
  // not a boundary anyone can reason about — and this is the assertion
  // that caught five telemetry tables being readable on a real
  // project while the local shim said otherwise.
  const rows = await q(
    `select table_name from information_schema.role_table_grants
     where grantee = 'anon' and table_schema = 'public'
       and privilege_type = 'SELECT'
       and table_name not like 'catalog\\_%'
       and table_name <> 'booking_transitions'
     order by table_name`);
  assert.deepEqual(rows, [],
    `anon can read more than the catalogue: ${rows.map((r) => r.table_name).join(', ')}`);
});

test('anon and authenticated hold no write grant anywhere', async () => {
  const rows = await q(
    `select table_name, privilege_type, grantee
     from information_schema.role_table_grants
     where grantee in ('anon','authenticated')
       and table_schema = 'public'
       and privilege_type in ('INSERT','UPDATE','DELETE','TRUNCATE')`);
  assert.deepEqual(rows, []);
});

test('no volatile app function is callable by anon or authenticated', async () => {
  const rows = await q(
    `select p.proname, r.rolname
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     cross join (values ('anon'), ('authenticated')) r(rolname)
     where n.nspname = 'app'
       and p.provolatile = 'v'
       and has_function_privilege(r.rolname, p.oid, 'execute')`);
  assert.deepEqual(rows, [],
    `writable helpers exposed: ${rows.map((r) => `${r.proname}→${r.rolname}`).join(', ')}`);
});

test('every security-definer function pins its search_path', async () => {
  const rows = await q(
    `select n.nspname || '.' || p.proname as fn
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('public','app')
       and p.prosecdef
       and not exists (
         select 1 from unnest(coalesce(p.proconfig, '{}')) cfg
         where cfg like 'search_path=%')`);
  assert.deepEqual(rows, [],
    `a definer function with a mutable search_path can be hijacked: ${rows.map((r) => r.fn).join(', ')}`);
});

test('the exclusion constraint that prevents double-booking exists and is valid', async () => {
  const row = await one(
    `select conname, contype, convalidated
     from pg_constraint
     where conrelid = 'public.machine_occupancy'::regclass and contype = 'x'`);
  assert.equal(row.conname, 'machine_occupancy_no_overlap');
  assert.equal(row.convalidated, true);
});

test('the service-role RPC surface is unreachable from a browser role', async () => {
  const rows = await q(
    `select p.proname, r.rolname
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     cross join (values ('anon'), ('authenticated')) r(rolname)
     where n.nspname = 'public' and p.proname like 'svc\\_%'
       and has_function_privilege(r.rolname, p.oid, 'execute')`);
  assert.deepEqual(rows, [],
    `svc_ functions exposed: ${rows.map((r) => `${r.proname}→${r.rolname}`).join(', ')}`);
});

test('anon cannot reach the service surface even knowing the names', async () => {
  // Arguments are correctly typed on purpose: a coercion error would
  // be raised BEFORE the privilege check and would make this test
  // pass for the wrong reason.
  const calls = [
    `select public.svc_create_booking('{}'::jsonb)`,
    `select public.svc_tenant_config('adventourage'::text)`,
    `select public.svc_cancel_booking(gen_random_uuid())`,
    `select public.svc_set_machine_state(gen_random_uuid(), 'offline'::machine_state, gen_random_uuid())`,
    `select * from public.svc_claim_notifications(1)`,
  ];
  await asAnon(async (c) => {
    for (const sql of calls) {
      const err = await denied(c, sql);
      assert.match(err.message, /permission denied/,
        `should be out of reach: ${sql} → ${err.message}`);
    }
  });
});

test('the tenant catalogue never exposes Stripe or fee configuration', async () => {
  // svc_tenant_config returns the whole row, including secrets — it
  // is service_role only. catalog_tenants is the browser's view and
  // must not overlap with it on anything sensitive.
  const columns = await q(
    `select column_name from information_schema.columns
     where table_schema = 'public' and table_name = 'catalog_tenants'`);
  const names = columns.map((c) => c.column_name);
  for (const secret of ['stripe_account_id', 'stripe_charges_enabled',
                        'platform_fee_bps', 'platform_fee_flat_cents', 'payment_mode']) {
    assert.ok(!names.includes(secret), `catalog_tenants must not expose ${secret}`);
  }
});

test('there is no table that stores availability', async () => {
  const rows = await q(
    `select c.relname from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'
       and c.relname like '%availab%'`);
  assert.deepEqual(rows, [],
    'availability is derived; a table storing it would immediately be wrong');
});
