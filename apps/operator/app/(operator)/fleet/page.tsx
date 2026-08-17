// ============================================================
// FLEET
//
// State, rates, hours and season windows. Changing a unit's state
// reshapes availability immediately — and says so, naming any live
// bookings still sitting on it rather than quietly evicting them.
//
// Rates edited here never re-price an existing booking:
// booking_items froze the rate at the moment of sale.
// ============================================================

import { requireStaff, can } from '@/lib/staff';
import { userClient } from '@/lib/supabase';
import { money, STATE_LABEL } from '@/lib/format';
import { ActionForm, SubmitButton } from '@/components/ActionForm';
import { createBlock, setMachineState, setSeasonWindow, updateMachine } from '@/app/actions';

export const dynamic = 'force-dynamic';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface SeasonWindow {
  start_month: number; start_day: number;
  end_month: number; end_day: number;
  label: string | null; scope: string;
}

export default async function FleetPage() {
  const staff = await requireStaff();
  const supabase = await userClient();

  const { data, error } = await supabase.from('op_fleet').select('*').order('code');
  const machines = data ?? [];
  const manager = can(staff, 'manager');

  const byCategory = machines.reduce<Record<string, typeof machines>>((acc, m) => {
    (acc[m.category] ??= []).push(m);
    return acc;
  }, {});

  return (
    <>
      <div className="section__hd">
        <h1 className="d1">Fleet</h1>
        <span className="small">{machines.length} units</span>
      </div>

      {error && <div className="card card--pad card--alert"><p>{error.message}</p></div>}

      {!manager && (
        <div className="card card--pad mt-s">
          <p className="small">
            You&rsquo;re signed in as staff. Rates, state and season windows need a manager.
          </p>
        </div>
      )}

      {Object.entries(byCategory).map(([category, units]) => (
        <section key={category}>
          <div className="section__hd">
            <h2 className="d3">{category.toUpperCase()}</h2>
            <span className="small">
              {units.filter((u) => u.state === 'in_service').length} of {units.length} in service
            </span>
          </div>

          <div className="stack">
            {units.map((m) => (
              <div key={m.id} className="card card--pad">
                <div className="spread">
                  <div>
                    <strong style={{ fontFamily: 'var(--font-ui)', fontSize: 17 }}>
                      {m.code} — {m.display_name}
                    </strong>
                    <div className="small">
                      {[m.make, m.model, m.model_year].filter(Boolean).join(' ')} ·{' '}
                      {m.seats} seat{m.seats === 1 ? '' : 's'} · {m.location_name}
                    </div>
                  </div>
                  <div className="row">
                    <span className={`chip ${m.state === 'in_service' ? 'chip--ok' : 'chip--bad'}`}>
                      {STATE_LABEL[m.state] ?? m.state}
                    </span>
                    {m.service_due && <span className="chip chip--warn">Service due</span>}
                  </div>
                </div>

                <div className="grid2 mt-s">
                  <div className="small">Day rate <strong>{money(m.day_rate_cents)}</strong></div>
                  <div className="small">Deposit <strong>{money(m.deposit_cents)}</strong></div>
                  <div className="small">
                    Hours <strong>{m.engine_hours}</strong>{' '}
                    ({m.hours_since_service} since service of {m.service_interval_hours})
                  </div>
                  <div className="small">
                    Season{' '}
                    <strong>
                      {(m.season_windows as SeasonWindow[] | null)?.length
                        ? (m.season_windows as SeasonWindow[])
                            .map((w) =>
                              `${MONTHS[w.start_month - 1]} ${w.start_day} – ${MONTHS[w.end_month - 1]} ${w.end_day}`)
                            .join(', ')
                        : 'all year'}
                    </strong>
                  </div>
                </div>

                <details className="mt-s">
                  <summary className="small">Block this unit off</summary>
                  <ActionForm action={createBlock} className="mt-s">
                    <input type="hidden" name="machine_id" value={m.id} />
                    <div className="grid2">
                      <label className="field">
                        <span>From</span>
                        <input className="input" name="start_date" type="date" required />
                      </label>
                      <label className="field">
                        <span>To</span>
                        <input className="input" name="end_date" type="date" required />
                      </label>
                      <label className="field">
                        <span>Why</span>
                        <select className="input" name="kind" defaultValue="maintenance">
                          <option value="maintenance">Maintenance</option>
                          <option value="weather">Weather</option>
                          <option value="seasonal">Seasonal closure</option>
                          <option value="turnaround">Extra turnaround</option>
                          <option value="other">Other</option>
                        </select>
                      </label>
                      <label className="field">
                        <span>Note</span>
                        <input className="input" name="note" placeholder="Waiting on parts" />
                      </label>
                    </div>
                    <p className="small">
                      Refused if a live booking sits on those dates — a paid reservation is never
                      silently evicted.
                    </p>
                    <SubmitButton variant="btn--ghost">Block</SubmitButton>
                  </ActionForm>
                </details>

                {manager && (
                  <details className="mt-s">
                    <summary className="small">Edit</summary>

                    <ActionForm action={setMachineState} className="mt-s">
                      <input type="hidden" name="machine_id" value={m.id} />
                      <label className="field">
                        <span>Physical state</span>
                        <select className="input" name="state" defaultValue={m.state}>
                          <option value="in_service">In service</option>
                          <option value="maintenance">Maintenance</option>
                          <option value="offline">Offline</option>
                          <option value="retired">Retired</option>
                        </select>
                      </label>
                      <label className="field">
                        <span>Note</span>
                        <input className="input" name="note" />
                      </label>
                      <SubmitButton variant="btn--ghost">Set state</SubmitButton>
                    </ActionForm>

                    <ActionForm action={updateMachine} className="mt-m">
                      <input type="hidden" name="machine_id" value={m.id} />
                      <div className="grid2">
                        <label className="field">
                          <span>Day rate (cents)</span>
                          <input className="input" name="day_rate_cents" type="number"
                            defaultValue={m.day_rate_cents} min={0} />
                        </label>
                        <label className="field">
                          <span>Half-day rate (cents)</span>
                          <input className="input" name="half_day_rate_cents" type="number"
                            defaultValue={m.half_day_rate_cents ?? ''} min={0} />
                        </label>
                        <label className="field">
                          <span>Deposit (cents)</span>
                          <input className="input" name="deposit_cents" type="number"
                            defaultValue={m.deposit_cents} min={0} />
                        </label>
                        <label className="field">
                          <span>Damage waiver per day (cents)</span>
                          <input className="input" name="damage_waiver_cents_per_day" type="number"
                            defaultValue={m.damage_waiver_cents_per_day} min={0} />
                        </label>
                        <label className="field">
                          <span>Engine hours</span>
                          <input className="input" name="engine_hours" type="number" step="0.1"
                            defaultValue={m.engine_hours} />
                        </label>
                        <label className="field">
                          <span>Hours at last service</span>
                          <input className="input" name="hours_at_last_service" type="number" step="0.1"
                            defaultValue={m.hours_at_last_service} />
                        </label>
                      </div>
                      <p className="small">
                        Rate changes apply to future bookings only. Existing lines keep the rate
                        they were sold at.
                      </p>
                      <SubmitButton variant="btn--ghost">Save</SubmitButton>
                    </ActionForm>

                    <ActionForm action={setSeasonWindow} className="mt-m">
                      <input type="hidden" name="machine_id" value={m.id} />
                      <div className="grid2">
                        <label className="field">
                          <span>Season opens</span>
                          <div className="row">
                            <select className="input" name="start_month" style={{ width: 100 }}>
                              {MONTHS.map((mo, i) => <option key={mo} value={i + 1}>{mo}</option>)}
                            </select>
                            <input className="input" name="start_day" type="number" min={1} max={31}
                              defaultValue={1} style={{ width: 80 }} />
                          </div>
                        </label>
                        <label className="field">
                          <span>Season closes</span>
                          <div className="row">
                            <select className="input" name="end_month" style={{ width: 100 }} defaultValue={12}>
                              {MONTHS.map((mo, i) => <option key={mo} value={i + 1}>{mo}</option>)}
                            </select>
                            <input className="input" name="end_day" type="number" min={1} max={31}
                              defaultValue={31} style={{ width: 80 }} />
                          </div>
                        </label>
                      </div>
                      <p className="small">
                        Wraps the year end correctly — Dec 1 to Mar 31 is a valid winter season.
                        This overrides the category window for this unit only.
                      </p>
                      <SubmitButton variant="btn--ghost">Set season for this unit</SubmitButton>
                    </ActionForm>
                  </details>
                )}
              </div>
            ))}
          </div>
        </section>
      ))}
    </>
  );
}
