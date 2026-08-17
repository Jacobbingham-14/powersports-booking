// ============================================================
// THE MIRROR
//
// apps/site/core/core.js computes a price in the browser so the
// customer sees a live total while choosing. app.price_booking()
// computes it in the database, and that one is the authority.
//
// The server rejects any client total that disagrees — so if these
// two ever drift, the symptom is not an undercharge, it is every
// checkout failing with "the price changed". That is the safe
// failure, but it is still a broken product, and it would be found
// by a customer rather than here.
//
// So: load the real client file, run both over a spread of cases,
// and compare every line — not just the total.
// ============================================================
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { one, closeAll, makeTenant, tenantToday, addDays } from './helpers/db.mjs';

/**
 * core.js is a plain script that attaches to a global, precisely so
 * the widget can load it from inside a stranger's page. That makes
 * it loadable here too — no build step, no module shim, the actual
 * shipped file.
 */
function loadCore() {
  const path = fileURLToPath(new URL('../apps/site/core/core.js', import.meta.url));
  const sandbox = {
    window: {},
    document: undefined,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: () => Promise.reject(new Error('the pricing mirror must not touch the network')),
    setTimeout, clearTimeout, console,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(path, 'utf8'), sandbox, { filename: 'core.js' });
  return sandbox.Booking;
}

let B;
let today;
before(async () => {
  B = loadCore();
  today = await tenantToday();
});
after(async () => { await closeAll(); });

async function serverQuote(fx, lines, riders, addons, damageWaiver) {
  const row = await one(`select public.quote_booking($1,$2,$3,$4,$5) as q`, [
    fx.slug,
    JSON.stringify(lines.map((l) => ({
      machine_id: l.machine_id, start_date: l.start, end_date: l.end,
    }))),
    riders,
    JSON.stringify(addons),
    damageWaiver,
  ]);
  return row.q;
}

/** The client context, shaped as the catalog views deliver it. */
async function clientContext(fx) {
  const tenant = await one(`select * from catalog_tenants where id = $1`, [fx.tenant.id]);
  const machines = await one(
    `select coalesce(jsonb_agg(m), '[]'::jsonb) as rows from catalog_machines m where m.tenant_id = $1`,
    [fx.tenant.id]);
  const addons = await one(
    `select coalesce(jsonb_agg(a), '[]'::jsonb) as rows from catalog_addons a where a.tenant_id = $1`,
    [fx.tenant.id]);
  return { tenant, machines: machines.rows, addons: addons.rows };
}

function compare(local, server) {
  return {
    rental: [local.rental_cents, server.rental_cents],
    discount: [local.discount_cents, server.discount_cents],
    addons: [local.addons_cents, server.addons_cents],
    damage: [local.damage_waiver_cents, server.damage_waiver_cents],
    subtotal: [local.subtotal_cents, server.subtotal_cents],
    tax: [local.tax_cents, server.tax_cents],
    total: [local.total_cents, server.total_cents],
    deposit: [local.deposit_cents, server.deposit_cents],
    tripDays: [local.trip_days, server.trip_days],
  };
}

test('the browser mirror and the database agree, line by line', async () => {
  const fx = await makeTenant({
    tax_rate_bps: 725,
    multiday_threshold_days: 3,
    multiday_discount_bps: 1000,
    damage_waiver_enabled: true,
    machines: [
      { code: 'A', category: 'utv', seats: 4, day_rate_cents: 54900, deposit_cents: 150000, damage_waiver_cents_per_day: 3900 },
      { code: 'B', category: 'utv', seats: 6, day_rate_cents: 46900, deposit_cents: 140000, damage_waiver_cents_per_day: 3400 },
      { code: 'C', category: 'atv', seats: 2, day_rate_cents: 26900, deposit_cents: 80000, damage_waiver_cents_per_day: 1900 },
      // Rates chosen to land on fractional cents once a 10% discount
      // and 7.25% tax are applied — where a float would show.
      { code: 'D', category: 'atv', seats: 1, day_rate_cents: 19999, deposit_cents: 60001, damage_waiver_cents_per_day: 1501 },
    ],
  });

  const ctx = await clientContext(fx);
  const addonSets = [
    [],
    [{ key: 'delivery', quantity: 1 }],
    [{ key: 'helmets', quantity: 3 }],
    [{ key: 'fuel', quantity: 1 }, { key: 'helmets', quantity: 2 }],
  ];

  let cases = 0;
  for (let i = 0; i < ctx.machines.length; i++) {
    for (let span = 0; span < 6; span++) {
      for (const addons of addonSets) {
        for (const damageWaiver of [false, true]) {
          const riders = 1 + (span % 4);
          const start = addDays(today, 10 + i * 7 + span);
          const lines = [{ machine_id: ctx.machines[i].id, start, end: addDays(start, span) }];

          const local = B.quote(ctx, { lines, riders, addons, damageWaiver });
          const server = await serverQuote(fx, lines, riders, addons, damageWaiver);

          assert.deepEqual(
            compare(local, server),
            Object.fromEntries(Object.entries(compare(local, server))
              .map(([k, [, s]]) => [k, [s, s]])),
            `mismatch: machine ${ctx.machines[i].code}, ${span + 1} day(s), ` +
            `${riders} rider(s), addons ${JSON.stringify(addons)}, damage waiver ${damageWaiver}`,
          );
          cases += 1;
        }
      }
    }
  }
  assert.ok(cases >= 100, `expected a real spread of cases, ran ${cases}`);
});

test('the mirror agrees on multi-machine bookings too', async () => {
  const fx = await makeTenant({
    tax_rate_bps: 725, multiday_threshold_days: 3, multiday_discount_bps: 1250,
  });
  const ctx = await clientContext(fx);
  const start = addDays(today, 12);

  for (const count of [2, 3]) {
    for (const span of [0, 2, 4]) {
      const lines = ctx.machines.slice(0, count).map((m) => ({
        machine_id: m.id, start, end: addDays(start, span),
      }));
      const addons = [{ key: 'helmets', quantity: 2 }, { key: 'delivery', quantity: 1 }];

      const local = B.quote(ctx, { lines, riders: 4, addons, damageWaiver: false });
      const server = await serverQuote(fx, lines, 4, addons, false);

      // The one that is easy to get wrong: trip length is distinct
      // calendar days, so three machines for two days is a two-day
      // trip — for the discount threshold AND for per-day add-ons.
      assert.equal(local.trip_days, span + 1);
      assert.equal(server.trip_days, span + 1);
      assert.equal(local.total_cents, server.total_cents,
        `${count} machines over ${span + 1} day(s)`);
      assert.equal(local.addons_cents, server.addons_cents);
      assert.equal(local.discount_cents, server.discount_cents);
    }
  }
});

test('the mirror respects a tenant that has not enabled the damage waiver', async () => {
  const fx = await makeTenant({ damage_waiver_enabled: false, tax_rate_bps: 725 });
  const ctx = await clientContext(fx);
  const start = addDays(today, 14);
  const lines = [{ machine_id: ctx.machines[0].id, start, end: addDays(start, 2) }];

  const local = B.quote(ctx, { lines, riders: 2, addons: [], damageWaiver: true });
  const server = await serverQuote(fx, lines, 2, [], true);

  assert.equal(local.damage_waiver_cents, 0);
  assert.equal(server.damage_waiver_cents, 0);
  assert.equal(local.total_cents, server.total_cents);
});

test('the mirror does no arithmetic in floating point', async () => {
  const fx = await makeTenant({
    tax_rate_bps: 733, multiday_threshold_days: 2, multiday_discount_bps: 3333,
    machines: [{ code: 'ODD', category: 'atv', seats: 1, day_rate_cents: 10001, deposit_cents: 1 }],
  });
  const ctx = await clientContext(fx);

  for (let span = 0; span < 8; span++) {
    const start = addDays(today, 20 + span);
    const lines = [{ machine_id: ctx.machines[0].id, start, end: addDays(start, span) }];
    const local = B.quote(ctx, { lines, riders: 1, addons: [], damageWaiver: false });
    const server = await serverQuote(fx, lines, 1, [], false);

    for (const value of Object.values(local)) {
      if (typeof value === 'number') {
        assert.ok(Number.isInteger(value), `non-integer cents in the mirror: ${value}`);
      }
    }
    assert.equal(local.total_cents, server.total_cents, `${span + 1} days at 10001c`);
  }
});
