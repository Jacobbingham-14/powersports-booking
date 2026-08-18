// ============================================================
// RESERVATION CALENDAR — machine × day, read-only.
//
// No drag-and-drop in v1, deliberately. Moving a booking is
// reschedule_booking(), which enforces the tenant's policy window
// and re-checks the exclusion constraint; a drag that skipped that
// would be a picture of a system we do not have.
//
// Rows come from op_calendar_cells, which is one row per occupied
// machine-half-slot — bookings, maintenance, weather, turnaround,
// all from the one table that carries the constraint.
// ============================================================

import Link from 'next/link';
import { requireStaff } from '@/lib/staff';
import { userClient } from '@/lib/supabase';
import { ActionForm, SubmitButton } from '@/components/ActionForm';
import { deleteBlock } from '@/app/actions';
import { day } from '@/lib/format';

export const dynamic = 'force-dynamic';

const SPAN_DAYS = 28;

interface Cell {
  machine_id: string;
  day: string;
  slot: string;
  kind: string;
  occupancy_id: string;
  booking_code: string | null;
  booking_status: string | null;
  customer_name: string | null;
  note: string | null;
}

export default async function CalendarPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string }>;
}) {
  const params = await searchParams;
  const staff = await requireStaff();
  const supabase = await userClient();

  // "Today" is the tenant's, taken from the database rather than
  // from whatever clock this server happens to run on.
  const { data: todayRow } = await supabase.from('op_today').select('tenant_today').limit(1);
  // slice(0,10) rather than trusting the shape: a date column should
  // arrive as YYYY-MM-DD, and a calendar that throws because one
  // arrived as a full instant is a bad way to find that out.
  const anchor = (params.from ?? todayRow?.[0]?.tenant_today ??
    new Date().toISOString()).slice(0, 10);

  const days: string[] = [];
  for (let i = 0; i < SPAN_DAYS; i++) {
    const d = new Date(`${anchor}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    days.push(d.toISOString().slice(0, 10));
  }
  const last = days[days.length - 1];

  const [{ data: machines }, { data: cells }, { data: blocks }] = await Promise.all([
    supabase.from('op_fleet').select('id, code, display_name, category, state')
      .neq('state', 'retired').order('code'),
    supabase.from('op_calendar_cells').select('*').gte('day', anchor).lte('day', last),
    supabase.from('availability_blocks').select('*').gte('end_date', anchor).order('start_date'),
  ]);

  // machine → day → the cell that should colour it. A day with both
  // an am and a pm entry collapses to whichever is more important to
  // see; bookings win over blocks.
  const grid = new Map<string, Map<string, Cell>>();
  for (const cell of (cells ?? []) as Cell[]) {
    const iso = String(cell.day).slice(0, 10);
    const row = grid.get(cell.machine_id) ?? new Map<string, Cell>();
    const existing = row.get(iso);
    if (!existing || (existing.kind !== 'booking' && cell.kind === 'booking')) {
      row.set(iso, cell);
    }
    grid.set(cell.machine_id, row);
  }

  const prev = shift(anchor, -SPAN_DAYS);
  const next = shift(anchor, SPAN_DAYS);

  return (
    <>
      <div className="section__hd">
        <h1 className="d1">Calendar</h1>
        <div className="row">
          <Link className="btn btn--ghost btn--sm" href={`/calendar?from=${prev}`}>‹ Earlier</Link>
          <Link className="btn btn--ghost btn--sm" href={`/calendar?from=${next}`}>Later ›</Link>
        </div>
      </div>

      <p className="small">
        {day(anchor, staff.timezone)} – {day(last, staff.timezone)}. Read-only: move a booking
        from its own page, where the policy window is checked.
      </p>

      <div className="card mt-s table-scroll">
        <table className="calgrid">
          <thead>
            <tr>
              <th className="machine">Machine</th>
              {days.map((d) => {
                const weekday = new Date(`${d}T12:00:00Z`).getUTCDay();
                return (
                  <th key={d} className={`day ${weekday === 0 || weekday === 6 ? 'weekend' : ''}`}>
                    {Number(d.slice(8, 10))}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {(machines ?? []).map((m) => (
              <tr key={m.id}>
                <th className="machine">
                  {m.code}
                  <div className="small" style={{ fontSize: 11 }}>{m.display_name}</div>
                </th>
                {days.map((d) => {
                  const cell = grid.get(m.id)?.get(d);
                  const outOfService = m.state !== 'in_service';
                  const cls = outOfService && !cell
                    ? 'out'
                    : cell
                      ? cell.kind === 'booking'
                        ? (cell.booking_status === 'pending_payment' ? 'pending' : 'booked')
                        : cell.kind
                      : '';
                  const title = cell
                    ? cell.kind === 'booking'
                      ? `${cell.booking_code} · ${cell.customer_name} · ${cell.booking_status}`
                      : `${cell.kind}${cell.note ? ` — ${cell.note}` : ''}`
                    : outOfService
                      ? `${m.code} is ${m.state}`
                      : `${m.code} free`;
                  return <td key={d} className={`cell ${cls}`} title={title} />;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="legend mt-s">
        <span><i style={{ background: 'var(--sage-dark)' }} />Booked</span>
        <span><i style={{ background: 'var(--amber)' }} />Awaiting payment</span>
        <span><i style={{ background: 'repeating-linear-gradient(45deg,var(--rust) 0 4px,#fff 4px 8px)' }} />Maintenance</span>
        <span><i style={{ background: 'repeating-linear-gradient(45deg,var(--sand) 0 4px,#fff 4px 8px)' }} />Weather / seasonal</span>
        <span><i style={{ background: 'var(--line-strong)' }} />Turnaround</span>
        <span><i style={{ background: '#F1EDE1' }} />Out of service</span>
      </div>

      <section>
        <div className="section__hd"><h2 className="d3">Blocks</h2></div>
        <div className="card table-scroll">
          <table className="data">
            <thead>
              <tr><th>Machine</th><th>Kind</th><th>Dates</th><th>Note</th><th /></tr>
            </thead>
            <tbody>
              {(blocks ?? []).map((b) => {
                const machine = (machines ?? []).find((m) => m.id === b.machine_id);
                return (
                  <tr key={b.id}>
                    <td>{machine?.code ?? '—'}</td>
                    <td><span className="chip chip--quiet">{b.kind}</span></td>
                    <td>{day(b.start_date, staff.timezone)} – {day(b.end_date, staff.timezone)}</td>
                    <td className="small">{b.note ?? '—'}</td>
                    <td>
                      {/* Turnaround blocks attached to a booking
                          disappear with it; removing one by hand is
                          allowed but rarely what you want. */}
                      <ActionForm action={deleteBlock} confirm="Remove this block?">
                        <input type="hidden" name="block_id" value={b.id} />
                        <SubmitButton variant="btn--ghost btn--sm">Remove</SubmitButton>
                      </ActionForm>
                    </td>
                  </tr>
                );
              })}
              {(blocks ?? []).length === 0 && (
                <tr><td colSpan={5} className="empty">No blocks. Add one from the Fleet screen.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function shift(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
