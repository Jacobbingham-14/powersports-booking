// ============================================================
// Booking list and search, plus the counter's manual booking form.
//
// Search is a server-side filter through RLS, so it cannot reach
// another operator's customers however it is typed.
// ============================================================

import Link from 'next/link';
import { requireStaff } from '@/lib/staff';
import { userClient } from '@/lib/supabase';
import { dayRange, money, STATUS_LABEL } from '@/lib/format';
import { ActionForm, SubmitButton } from '@/components/ActionForm';
import { createManualBooking } from '@/app/actions';

export const dynamic = 'force-dynamic';

const STATUSES = [
  'all', 'pending_payment', 'confirmed', 'checked_out', 'returned', 'closed', 'cancelled', 'no_show',
];

export default async function BookingsPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string; new?: string }>;
}) {
  const params = await searchParams;
  const staff = await requireStaff();
  const supabase = await userClient();

  const status = params.status && STATUSES.includes(params.status) ? params.status : 'all';
  const term = (params.q ?? '').trim();

  let query = supabase
    .from('op_booking_summary')
    .select('*')
    .order('start_date', { ascending: false })
    .limit(100);

  if (status !== 'all') query = query.eq('status', status);
  if (term) {
    // PostgREST `or` with ilike. RLS still applies underneath, so a
    // clever term cannot widen the result set past this tenant.
    const safe = term.replace(/[,()]/g, ' ');
    query = query.or(
      `code.ilike.*${safe}*,customer_name.ilike.*${safe}*,customer_email.ilike.*${safe}*`,
    );
  }

  const { data, error } = await query;
  const rows = data ?? [];

  const { data: machines } = await supabase
    .from('op_fleet')
    .select('id, code, display_name, category, state')
    .eq('state', 'in_service')
    .order('code');

  return (
    <>
      <div className="section__hd">
        <h1 className="d1">Bookings</h1>
        <Link className="btn btn--amber btn--sm" href="/bookings?new=1">Take a booking</Link>
      </div>

      {params.new && (
        <div className="card card--pad mt-s">
          <h2 className="d3">New booking at the counter</h2>
          <p className="small mt-s">
            Written straight to confirmed — settle payment however you normally do.
            The waiver can be signed here or at check-in; either way check-in will not
            release a machine without one.
          </p>
          <ActionForm action={createManualBooking} className="mt-m">
            <div className="grid2">
              <label className="field">
                <span>Customer name</span>
                <input className="input" name="customer_name" required />
              </label>
              <label className="field">
                <span>Email</span>
                <input className="input" name="customer_email" type="email" required />
              </label>
              <label className="field">
                <span>Phone</span>
                <input className="input" name="customer_phone" />
              </label>
              <label className="field">
                <span>Primary rider date of birth</span>
                <input className="input" name="rider_dob" type="date" required />
              </label>
              <label className="field">
                <span>Pick up</span>
                <input className="input" name="start_date" type="date" required />
              </label>
              <label className="field">
                <span>Return</span>
                <input className="input" name="end_date" type="date" required />
              </label>
              <label className="field">
                <span>Riders</span>
                <input className="input" name="rider_count" type="number" min={1} defaultValue={1} />
              </label>
            </div>

            <label className="field">
              <span>Machines (pick one or more)</span>
              <select className="input" name="machine_id" multiple size={6} required>
                {(machines ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.code} — {m.display_name}
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span>Note</span>
              <textarea className="input" name="note" rows={2} />
            </label>

            <SubmitButton variant="btn--amber" block>Create booking</SubmitButton>
          </ActionForm>
        </div>
      )}

      <form className="card card--pad mt-m" method="get">
        <div className="row">
          <input
            className="input"
            name="q"
            defaultValue={term}
            placeholder="Code, name or email"
            style={{ flex: '1 1 200px' }}
          />
          <select className="input" name="status" defaultValue={status} style={{ width: 170 }}>
            {STATUSES.map((s) => (
              <option key={s} value={s}>{s === 'all' ? 'Any status' : STATUS_LABEL[s] ?? s}</option>
            ))}
          </select>
          <SubmitButton variant="btn--ghost">Search</SubmitButton>
        </div>
      </form>

      {error && <div className="card card--pad card--alert mt-m"><p>{error.message}</p></div>}

      <div className="card mt-m table-scroll">
        <table className="data">
          <thead>
            <tr>
              <th>Code</th>
              <th>Customer</th>
              <th>Dates</th>
              <th>Machines</th>
              <th>Status</th>
              <th className="num">Total</th>
              <th className="num">Owing</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((b) => (
              <tr key={b.id}>
                <td>
                  <Link href={`/bookings/${b.code}`} style={{ fontFamily: 'var(--font-ui)' }}>
                    {b.code}
                  </Link>
                </td>
                <td>
                  {b.customer_name}
                  <div className="small">{b.customer_email}</div>
                </td>
                <td>{dayRange(b.start_date, b.end_date, staff.timezone)}</td>
                <td>{b.machine_count}</td>
                <td>
                  <span className="chip chip--quiet">{STATUS_LABEL[b.status] ?? b.status}</span>
                </td>
                <td className="num">{money(b.total_cents, b.currency)}</td>
                <td className="num">
                  {b.balance_cents > 0
                    ? <strong style={{ color: 'var(--rust)' }}>{money(b.balance_cents, b.currency)}</strong>
                    : '—'}
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td colSpan={7} className="empty">Nothing matches.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
