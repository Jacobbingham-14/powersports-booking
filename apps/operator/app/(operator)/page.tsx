// ============================================================
// THE TODAY BOARD — priority one.
//
// The question this screen answers, from across a counter, without
// tapping anything: who is picking up, who is bringing something
// back, who is late, and is each of them paid and signed.
//
// Read through the staff member's own session, so RLS decides what
// appears. This page cannot show another operator's day even if the
// query were wrong.
// ============================================================

import Link from 'next/link';
import { requireStaff } from '@/lib/staff';
import { userClient } from '@/lib/supabase';
import { day, money, relativeMinutes, STATUS_LABEL } from '@/lib/format';
import { FleetMap, type Fence, type Position } from '@/components/FleetMap';
import { AcknowledgeBreach } from '@/components/AcknowledgeBreach';

export const dynamic = 'force-dynamic';

interface Item {
  booking_item_id: string;
  code: string;
  display_name: string;
  category: string;
  start_date: string;
  end_date: string;
  checkout_inspected: boolean;
  return_inspected: boolean;
}

interface Job {
  id: string;
  code: string;
  status: string;
  start_date: string;
  end_date: string;
  rider_count: number;
  currency: string;
  total_cents: number;
  paid_cents: number;
  refunded_cents: number;
  deposit_held_cents: number;
  balance_cents: number;
  hold_expires_at: string | null;
  customer_name: string;
  customer_phone: string | null;
  waiver_signed: boolean;
  machine_count: number;
  items: Item[];
  tenant_today: string;
  is_pickup_today: boolean;
  is_return_today: boolean;
  is_overdue: boolean;
}

export default async function TodayPage() {
  const staff = await requireStaff();
  const supabase = await userClient();

  const { data, error } = await supabase
    .from('op_today')
    .select('*')
    .order('start_date', { ascending: true });

  // Telemetry is opt-in per operator: no trackers, no map. An empty
  // map is worse than no map — it looks broken.
  const { data: tenantRows } = await supabase
    .from('tenants')
    .select('telemetry_enabled')
    .eq('id', staff.tenant_id)
    .limit(1);
  const telemetryOn = Boolean(tenantRows?.[0]?.telemetry_enabled);

  const [{ data: positions }, { data: fences }, { data: breaches }] = telemetryOn
    ? await Promise.all([
        supabase.from('op_live_positions').select('*').order('code'),
        supabase.from('op_geofences').select('*'),
        supabase.from('op_open_breaches').select('*').order('started_at', { ascending: false }),
      ])
    : [{ data: null }, { data: null }, { data: null }];

  if (error) {
    return (
      <div className="card card--pad card--alert mt-m">
        <p>Could not load today&rsquo;s board: {error.message}</p>
      </div>
    );
  }

  const jobs = (data ?? []) as Job[];
  const today = jobs[0]?.tenant_today;

  const overdue = jobs.filter((j) => j.is_overdue);
  const pickups = jobs.filter((j) => j.is_pickup_today && !j.is_overdue &&
    (j.status === 'confirmed' || j.status === 'pending_payment'));
  const returns = jobs.filter((j) => j.is_return_today && !j.is_overdue && j.status === 'checked_out');
  const out = jobs.filter((j) => j.status === 'checked_out' && !j.is_return_today && !j.is_overdue);

  return (
    <>
      <div className="section__hd">
        <h1 className="d1">Today</h1>
        <span className="small">
          {today
            ? day(today, staff.timezone)
            : new Intl.DateTimeFormat('en-US', {
                weekday: 'short', month: 'short', day: 'numeric', timeZone: staff.timezone,
              }).format(new Date())}
        </span>
      </div>

      {telemetryOn && (
        <FleetMap
          positions={(positions ?? []) as Position[]}
          fences={(fences ?? []) as Fence[]}
        />
      )}

      {(breaches ?? []).length > 0 && (
        <section>
          <div className="section__hd">
            <h2 className="d3">Outside the boundary</h2>
            <span className="small">{(breaches ?? []).length}</span>
          </div>
          <div className="stack">
            {(breaches ?? []).map((breach) => (
              <div key={breach.id} className="card card--pad card--alert">
                <div className="spread">
                  <div>
                    <strong>{breach.machine_code} · {breach.display_name}</strong>
                    <div className="small">
                      {breach.label ?? breach.kind}
                      {breach.customer_name ? ` · ${breach.customer_name}` : ''}
                      {' · '}{Math.max(1, Math.round(breach.open_for_seconds / 60))} min
                    </div>
                  </div>
                  <div className="row">
                    {/* A breach raised from simulated positions says
                        so on its face, not just in the banner. */}
                    {breach.source === 'simulator' && (
                      <span className="chip chip--warn">Simulated</span>
                    )}
                    {breach.acknowledged_at
                      ? <span className="chip chip--quiet">Acknowledged</span>
                      : <AcknowledgeBreach breachId={breach.id} />}
                  </div>
                </div>
                {breach.customer_phone && (
                  <a className="btn btn--ghost btn--sm mt-s" href={`tel:${breach.customer_phone}`}>
                    Call {breach.customer_name ?? breach.customer_phone}
                  </a>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {jobs.length === 0 && !telemetryOn && (
        <div className="card card--pad empty">
          <p>Nothing on the board. No pickups, no returns, nothing out.</p>
        </div>
      )}

      <Group title="Overdue" jobs={overdue} tone="alert" timezone={staff.timezone} />
      <Group title="Picking up" jobs={pickups} tone="flag" timezone={staff.timezone} />
      <Group title="Coming back" jobs={returns} tone="" timezone={staff.timezone} />
      <Group title="Still out" jobs={out} tone="ok" timezone={staff.timezone} />
    </>
  );
}

function Group({
  title, jobs, tone, timezone,
}: { title: string; jobs: Job[]; tone: string; timezone: string }) {
  if (!jobs.length) return null;
  return (
    <section>
      <div className="section__hd">
        <h2 className="d3">{title}</h2>
        <span className="small">{jobs.length}</span>
      </div>
      <div className="stack">
        {jobs.map((job) => <JobRow key={job.id} job={job} tone={tone} timezone={timezone} />)}
      </div>
    </section>
  );
}

function JobRow({ job, tone, timezone }: { job: Job; tone: string; timezone: string }) {
  const holdMinutes = relativeMinutes(job.hold_expires_at);

  return (
    <Link href={`/bookings/${job.code}`} className={`card ${tone ? `card--${tone}` : ''}`}>
      <div className="job">
        <div>
          <div className="job__who">{job.customer_name}</div>
          <div className="job__when">
            {job.machine_count} machine{job.machine_count === 1 ? '' : 's'} ·{' '}
            {job.rider_count} rider{job.rider_count === 1 ? '' : 's'} ·{' '}
            <span className="job__code">{job.code}</span>
          </div>
        </div>
        <div className="job__money tabnum">{money(job.total_cents, job.currency)}</div>

        <div className="job__machines">
          {job.items.map((i) => i.display_name).join(' · ')}
        </div>

        <div className="job__flags">
          <span className={`chip ${statusTone(job.status)}`}>{STATUS_LABEL[job.status] ?? job.status}</span>

          {/* Paid, signed, deposit — the three things that stop a
              handover, each stated as a fact from the ledger. */}
          {job.balance_cents > 0
            ? <span className="chip chip--bad">{money(job.balance_cents, job.currency)} owing</span>
            : <span className="chip chip--ok">Paid</span>}

          {job.waiver_signed
            ? <span className="chip chip--ok">Waiver signed</span>
            : <span className="chip chip--bad">No waiver</span>}

          {job.deposit_held_cents > 0 && (
            <span className="chip chip--sage">
              {money(job.deposit_held_cents, job.currency)} held
            </span>
          )}

          {job.status === 'confirmed' && job.items.some((i) => !i.checkout_inspected) && (
            <span className="chip chip--warn">Photos needed</span>
          )}

          {job.is_overdue && (
            <span className="chip chip--bad">
              Due back {day(job.end_date, timezone)}
            </span>
          )}

          {holdMinutes !== null && holdMinutes > 0 && (
            <span className="chip chip--warn">Hold lapses in {holdMinutes} min</span>
          )}
        </div>
      </div>
    </Link>
  );
}

function statusTone(status: string): string {
  if (status === 'confirmed') return 'chip--ok';
  if (status === 'checked_out') return 'chip--sage';
  if (status === 'pending_payment') return 'chip--warn';
  if (status === 'cancelled' || status === 'no_show') return 'chip--bad';
  return 'chip--quiet';
}
