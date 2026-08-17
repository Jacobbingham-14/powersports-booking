// ============================================================
// UTILISATION
//
// booked-days ÷ available-days, per machine and per category, from
// the SQL views. "Available" excludes days a unit was out of season
// or in the shop — counting those against the machine turns a
// well-maintained fleet into a badly performing one, which is the
// wrong incentive to build into a report an owner reads weekly.
// ============================================================

import { requireStaff } from '@/lib/staff';
import { userClient } from '@/lib/supabase';
import { money, pct } from '@/lib/format';

export const dynamic = 'force-dynamic';

export default async function ReportsPage() {
  await requireStaff();
  const supabase = await userClient();

  const [{ data: byMachine, error }, { data: byCategory }] = await Promise.all([
    supabase.from('op_utilization_90d').select('*').order('utilization_bps', { ascending: false }),
    supabase.from('op_utilization_by_category_90d').select('*').order('category'),
  ]);

  const machines = byMachine ?? [];
  const categories = byCategory ?? [];
  const fleetRevenue = machines.reduce((sum, m) => sum + Number(m.rental_cents ?? 0), 0);

  return (
    <>
      <div className="section__hd">
        <h1 className="d1">Utilisation</h1>
        <span className="small">Last 90 days</span>
      </div>

      {error && <div className="card card--pad card--alert"><p>{error.message}</p></div>}

      <div className="card card--pad">
        <div className="eyebrow">Rental revenue booked, 90 days</div>
        <div className="d2 tabnum">{money(fleetRevenue)}</div>
        <p className="small mt-s">
          Line totals from bookings that were not cancelled. Add-ons, tax and deposits are
          excluded — this is machine earnings, not takings.
        </p>
      </div>

      <section>
        <div className="section__hd"><h2 className="d3">By category</h2></div>
        <div className="card table-scroll">
          <table className="data">
            <thead>
              <tr>
                <th>Category</th><th className="num">Units</th>
                <th className="num">Available days</th><th className="num">Booked days</th>
                <th className="num">Utilisation</th><th className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {categories.map((c) => (
                <tr key={c.category}>
                  <td>{String(c.category).toUpperCase()}</td>
                  <td className="num">{c.machines}</td>
                  <td className="num">{c.available_days}</td>
                  <td className="num">{c.booked_days}</td>
                  <td className="num">
                    <div className="row" style={{ justifyContent: 'flex-end' }}>
                      <span>{pct(c.utilization_bps)}</span>
                      <span className="meter" style={{ width: 70 }}>
                        <i style={{ width: `${Math.min(100, c.utilization_bps / 100)}%` }} />
                      </span>
                    </div>
                  </td>
                  <td className="num">{money(Number(c.rental_cents))}</td>
                </tr>
              ))}
              {categories.length === 0 && (
                <tr><td colSpan={6} className="empty">No data yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <div className="section__hd"><h2 className="d3">By machine</h2></div>
        <div className="card table-scroll">
          <table className="data">
            <thead>
              <tr>
                <th>Machine</th><th>Category</th>
                <th className="num">In season</th><th className="num">Blocked</th>
                <th className="num">Available</th><th className="num">Booked</th>
                <th className="num">Utilisation</th><th className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {machines.map((m) => (
                <tr key={m.machine_id}>
                  <td>
                    {m.code}
                    {!m.in_service && <span className="chip chip--bad" style={{ marginLeft: 6 }}>out</span>}
                  </td>
                  <td>{String(m.category).toUpperCase()}</td>
                  <td className="num">{m.season_days}</td>
                  <td className="num">{m.blocked_days}</td>
                  <td className="num">{m.available_days}</td>
                  <td className="num">{m.booked_days}</td>
                  <td className="num">{pct(m.utilization_bps)}</td>
                  <td className="num">{money(Number(m.rental_cents))}</td>
                </tr>
              ))}
              {machines.length === 0 && (
                <tr><td colSpan={8} className="empty">No data yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <p className="small mt-m">
        Available days exclude out-of-season days and maintenance blocks. A machine that spent
        30 days in the shop is measured on the days it could actually have earned.
      </p>
    </>
  );
}
