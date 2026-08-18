// ============================================================
// One booking, and everything you can do to it.
//
// The screen is ordered by what the counter actually does in
// sequence: check the money and the waiver, photograph the
// machines, place the deposit hold, hand over the keys. Then, on
// the way back: photograph again, note damage, settle the deposit,
// close.
//
// Every button is a server action that ends in a `svc_` function.
// Nothing here writes a table, and nothing here decides policy —
// the refund figure shown is the one the database computed.
// ============================================================

import { notFound } from 'next/navigation';
import Link from 'next/link';
import { requireStaff, can } from '@/lib/staff';
import { serviceClient, userClient } from '@/lib/supabase';
import { ageToday, birthDate, day, dayRange, instant, money, STATUS_LABEL } from '@/lib/format';
import { ActionForm, SubmitButton } from '@/components/ActionForm';
import {
  authorizeDeposit, cancelBooking, checkIn, closeBooking, markNoShow,
  recordInspection, rescheduleBooking, returnBooking, settleDeposit, swapMachine,
} from '@/app/actions';

export const dynamic = 'force-dynamic';

interface Item {
  booking_item_id: string;
  machine_id: string;
  code: string;
  display_name: string;
  category: string;
  start_date: string;
  end_date: string;
  checkout_inspected: boolean;
  return_inspected: boolean;
}

export default async function BookingPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const staff = await requireStaff();
  const supabase = await userClient();

  const { data: rows } = await supabase
    .from('op_booking_summary')
    .select('*')
    .eq('code', code.toUpperCase())
    .limit(1);

  const booking = rows?.[0];
  if (!booking) notFound();

  const items = (booking.items ?? []) as Item[];

  const [{ data: payments }, { data: timeline }, { data: riders }, { data: waivers },
         { data: notifications }, { data: spare }] = await Promise.all([
    supabase.from('op_payments').select('*').eq('booking_id', booking.id).order('occurred_at'),
    supabase.from('op_booking_timeline').select('*').eq('booking_id', booking.id).order('at', { ascending: false }),
    supabase.from('riders').select('*').eq('booking_id', booking.id).order('is_primary', { ascending: false }),
    supabase.from('waiver_signatures').select('*').eq('booking_id', booking.id),
    supabase.from('notifications').select('template, state, sent_at, last_error').eq('booking_id', booking.id),
    supabase.from('op_fleet').select('id, code, display_name, category').eq('state', 'in_service').order('code'),
  ]);

  // The policy figure, computed by the database rather than guessed
  // in the UI. Shown before anyone presses Cancel.
  let refundPreview: { refund_cents: number; refund_bps: number; paid_cents: number } | null = null;
  if (['pending_payment', 'confirmed'].includes(booking.status)) {
    const { data } = await serviceClient().rpc('svc_cancellation_preview', { booking_id: booking.id });
    refundPreview = data ?? null;
  }

  const allCheckoutPhotos = items.every((i) => i.checkout_inspected);
  const allReturnPhotos = items.every((i) => i.return_inspected);

  return (
    <>
      <div className="section__hd">
        <div>
          <h1 className="d1">{booking.customer_name}</h1>
          <p className="small">
            <span className="job__code">{booking.code}</span>{' '}
            {dayRange(booking.start_date, booking.end_date, staff.timezone)} ·{' '}
            {booking.rider_count} rider{booking.rider_count === 1 ? '' : 's'}
          </p>
        </div>
        <Link className="btn btn--ghost btn--sm" href="/bookings">Back</Link>
      </div>

      {/* ── the money and the paperwork, at a glance ────────── */}
      <div className="card card--pad">
        <div className="row">
          <span className={`chip ${booking.status === 'cancelled' || booking.status === 'no_show'
            ? 'chip--bad' : 'chip--ok'}`}>
            {STATUS_LABEL[booking.status] ?? booking.status}
          </span>
          {booking.balance_cents > 0
            ? <span className="chip chip--bad">{money(booking.balance_cents, booking.currency)} owing</span>
            : <span className="chip chip--ok">Paid in full</span>}
          {booking.waiver_signed
            ? <span className="chip chip--ok">Waiver signed</span>
            : <span className="chip chip--bad">No waiver on file</span>}
          {booking.deposit_held_cents > 0 && (
            <span className="chip chip--sage">{money(booking.deposit_held_cents, booking.currency)} deposit held</span>
          )}
        </div>

        <div className="grid2 mt-m">
          <Fact label="Total" value={money(booking.total_cents, booking.currency)} />
          <Fact label="Paid" value={money(booking.paid_cents, booking.currency)} />
          <Fact label="Refunded" value={money(booking.refunded_cents, booking.currency)} />
          <Fact label="Deposit due at pickup" value={money(booking.deposit_cents, booking.currency)} />
        </div>

        <div className="grid2 mt-m">
          <Fact label="Email" value={booking.customer_email} />
          <Fact label="Phone" value={booking.customer_phone ?? '—'} />
        </div>

        {booking.customer_note && (
          <p className="small mt-m"><strong>Customer note:</strong> {booking.customer_note}</p>
        )}
      </div>

      {/* ── riders and the signed agreement ─────────────────── */}
      <section>
        <div className="section__hd"><h2 className="d3">Riders</h2></div>
        <div className="card card--pad">
          {(riders ?? []).length === 0 && <p className="small">No riders recorded.</p>}
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {(riders ?? []).map((r) => (
              <li key={r.id}>
                {r.full_name}
                <span className="small">
                  {' · born '}{birthDate(r.date_of_birth, staff.timezone)}
                  {' · '}{ageToday(r.date_of_birth, staff.timezone)} yrs
                </span>
                {r.is_primary && <span className="chip chip--quiet" style={{ marginLeft: 6 }}>signer</span>}
              </li>
            ))}
          </ul>

          {(waivers ?? []).length > 0 ? (
            (waivers ?? []).map((w) => (
              <p key={w.id} className="small mt-s">
                Agreement <strong>{w.document_version}</strong> signed by {w.signer_name} on{' '}
                {instant(w.signed_at, staff.timezone)}
                {w.ip_address ? ` from ${w.ip_address}` : ''}.
              </p>
            ))
          ) : (
            <p className="result result--bad">
              No signed agreement. Check-in will refuse to release a machine until there is one.
            </p>
          )}
        </div>
      </section>

      {/* ── machines and the walkaround ─────────────────────── */}
      <section>
        <div className="section__hd"><h2 className="d3">Machines</h2></div>
        <div className="stack">
          {items.map((item) => (
            <div key={item.booking_item_id} className="card card--pad">
              <div className="spread">
                <div>
                  <strong style={{ fontFamily: 'var(--font-ui)' }}>{item.display_name}</strong>
                  <div className="small">
                    {item.code} · {dayRange(item.start_date, item.end_date, staff.timezone)}
                  </div>
                </div>
                <div className="row">
                  <span className={`chip ${item.checkout_inspected ? 'chip--ok' : 'chip--warn'}`}>
                    {item.checkout_inspected ? 'Out photos ✓' : 'Out photos'}
                  </span>
                  {['checked_out', 'returned', 'closed'].includes(booking.status) && (
                    <span className={`chip ${item.return_inspected ? 'chip--ok' : 'chip--warn'}`}>
                      {item.return_inspected ? 'In photos ✓' : 'In photos'}
                    </span>
                  )}
                </div>
              </div>

              {/* Walkaround. Four photos is the convention; the
                  database does not enforce a count because a
                  genuinely damaged machine deserves more. */}
              {booking.status === 'confirmed' && (
                <details className="mt-s">
                  <summary className="small">Record the check-out walkaround</summary>
                  <ActionForm action={recordInspection} className="mt-s">
                    <input type="hidden" name="booking_item_id" value={item.booking_item_id} />
                    <input type="hidden" name="phase" value="checkout" />
                    <input type="hidden" name="code" value={booking.code} />
                    <label className="field">
                      <span>Photo paths (one per line — front, rear, both sides)</span>
                      <textarea className="input" name="photos" rows={4} required
                        defaultValue={''} placeholder="inspection-photos/…/front.jpg" />
                    </label>
                    <div className="grid2">
                      <label className="field">
                        <span>Engine hours</span>
                        <input className="input" name="engine_hours" type="number" step="0.1" />
                      </label>
                      <label className="field">
                        <span>Fuel %</span>
                        <input className="input" name="fuel_level" type="number" min={0} max={100} />
                      </label>
                    </div>
                    <label className="field">
                      <span>Existing damage</span>
                      <textarea className="input" name="damage_note" rows={2} />
                    </label>
                    <SubmitButton variant="btn--ghost">Save walkaround</SubmitButton>
                  </ActionForm>
                </details>
              )}

              {booking.status === 'checked_out' && (
                <details className="mt-s">
                  <summary className="small">Record the return walkaround</summary>
                  <ActionForm action={recordInspection} className="mt-s">
                    <input type="hidden" name="booking_item_id" value={item.booking_item_id} />
                    <input type="hidden" name="phase" value="return" />
                    <input type="hidden" name="code" value={booking.code} />
                    <label className="field">
                      <span>Photo paths (one per line)</span>
                      <textarea className="input" name="photos" rows={3} required />
                    </label>
                    <div className="grid2">
                      <label className="field">
                        <span>Engine hours</span>
                        <input className="input" name="engine_hours" type="number" step="0.1" />
                      </label>
                      <label className="field">
                        <span>Fuel %</span>
                        <input className="input" name="fuel_level" type="number" min={0} max={100} />
                      </label>
                    </div>
                    <label className="field">
                      <span>Damage found (free text in v1)</span>
                      <textarea className="input" name="damage_note" rows={2} />
                    </label>
                    <SubmitButton variant="btn--ghost">Save walkaround</SubmitButton>
                  </ActionForm>
                </details>
              )}

              {/* Swap and move, both conflict-checked by the
                  exclusion constraint rather than by this screen. */}
              {['confirmed', 'pending_payment'].includes(booking.status) && (
                <details className="mt-s">
                  <summary className="small">Swap machine or move dates</summary>

                  <ActionForm action={swapMachine} className="mt-s">
                    <input type="hidden" name="booking_item_id" value={item.booking_item_id} />
                    <input type="hidden" name="code" value={booking.code} />
                    <label className="field">
                      <span>Put them on</span>
                      <select className="input" name="machine_id" required defaultValue="">
                        <option value="" disabled>Choose a machine</option>
                        {(spare ?? [])
                          .filter((m) => m.id !== item.machine_id)
                          .map((m) => (
                            <option key={m.id} value={m.id}>{m.code} — {m.display_name}</option>
                          ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>Reason</span>
                      <input className="input" name="reason" placeholder="Wouldn't start" />
                    </label>
                    <SubmitButton variant="btn--ghost">Swap</SubmitButton>
                  </ActionForm>

                  <ActionForm action={rescheduleBooking} className="mt-m">
                    <input type="hidden" name="booking_id" value={booking.id} />
                    <input type="hidden" name="booking_item_id" value={item.booking_item_id} />
                    <input type="hidden" name="code" value={booking.code} />
                    <div className="grid2">
                      <label className="field">
                        <span>New pick up</span>
                        <input className="input" name="start_date" type="date"
                          defaultValue={item.start_date?.slice(0, 10)} required />
                      </label>
                      <label className="field">
                        <span>New return</span>
                        <input className="input" name="end_date" type="date"
                          defaultValue={item.end_date?.slice(0, 10)} required />
                      </label>
                    </div>
                    <p className="small">
                      Same trip length only. A longer or shorter rental is a new booking.
                    </p>
                    <SubmitButton variant="btn--ghost">Move dates</SubmitButton>
                  </ActionForm>
                </details>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* ── the counter actions, in the order they happen ───── */}
      <section>
        <div className="section__hd"><h2 className="d3">Counter</h2></div>

        {booking.status === 'confirmed' && (
          <div className="stack">
            <div className="card card--pad">
              <h3 className="eyebrow">1 · Deposit hold</h3>
              {booking.deposit_held_cents > 0 ? (
                <p className="result result--ok">
                  {money(booking.deposit_held_cents, booking.currency)} held on the card.
                </p>
              ) : booking.deposit_cents > 0 ? (
                <ActionForm action={authorizeDeposit} className="mt-s">
                  <input type="hidden" name="booking_id" value={booking.id} />
                  <input type="hidden" name="code" value={booking.code} />
                  <p className="small">
                    Places a {money(booking.deposit_cents, booking.currency)} hold on the card
                    that paid for the rental. Held, not charged.
                  </p>
                  <SubmitButton variant="btn--ghost">Place the hold</SubmitButton>
                </ActionForm>
              ) : (
                <p className="small">No deposit configured on these machines.</p>
              )}
            </div>

            <div className="card card--pad">
              <h3 className="eyebrow">2 · Hand over</h3>
              <p className="small mt-s">
                {allCheckoutPhotos
                  ? 'Every machine is photographed.'
                  : 'Photograph every machine above first — check-in will refuse otherwise.'}
                {!booking.waiver_signed && ' No waiver is on file yet.'}
              </p>
              <ActionForm action={checkIn} className="mt-s">
                <input type="hidden" name="booking_id" value={booking.id} />
                <input type="hidden" name="code" value={booking.code} />
                <SubmitButton variant="btn--amber" block>Check out — keys handed over</SubmitButton>
              </ActionForm>
            </div>

            <div className="card card--pad">
              <h3 className="eyebrow">Didn&rsquo;t turn up</h3>
              <ActionForm action={markNoShow} confirm="Mark this a no-show? The machines go back on sale.">
                <input type="hidden" name="booking_id" value={booking.id} />
                <input type="hidden" name="code" value={booking.code} />
                <label className="field">
                  <span>Note</span>
                  <input className="input" name="note" placeholder="Phone went to voicemail" />
                </label>
                <SubmitButton variant="btn--ghost">Mark no-show</SubmitButton>
              </ActionForm>
            </div>
          </div>
        )}

        {booking.status === 'checked_out' && (
          <div className="card card--pad">
            <h3 className="eyebrow">Take the return</h3>
            <p className="small mt-s">
              {allReturnPhotos ? 'Return photos recorded.' : 'Photograph each machine above as it comes in.'}
            </p>
            <ActionForm action={returnBooking} className="mt-s">
              <input type="hidden" name="booking_id" value={booking.id} />
              <input type="hidden" name="code" value={booking.code} />
              <label className="row" style={{ margin: '10px 0' }}>
                <input type="checkbox" name="damage_reported" />
                <span>Damage found — I&rsquo;ve noted it on the machine above</span>
              </label>
              <SubmitButton variant="btn--amber" block>Mark returned</SubmitButton>
            </ActionForm>
          </div>
        )}

        {booking.status === 'returned' && (
          <div className="stack">
            <div className="card card--pad">
              <h3 className="eyebrow">Settle the deposit</h3>
              {booking.deposit_held_cents > 0 ? (
                <>
                  <p className="small mt-s">
                    {money(booking.deposit_held_cents, booking.currency)} is on hold.
                  </p>
                  <ActionForm action={settleDeposit} className="mt-s">
                    <input type="hidden" name="booking_id" value={booking.id} />
                    <input type="hidden" name="code" value={booking.code} />
                    <input type="hidden" name="action" value="release" />
                    <SubmitButton variant="btn--ghost" block>Release it all — clean return</SubmitButton>
                  </ActionForm>

                  {can(staff, 'manager') && (
                    <ActionForm
                      action={settleDeposit}
                      className="mt-m"
                      confirm="Charge the customer for damage? This takes real money."
                    >
                      <input type="hidden" name="booking_id" value={booking.id} />
                      <input type="hidden" name="code" value={booking.code} />
                      <input type="hidden" name="action" value="capture" />
                      <label className="field">
                        <span>Charge for damage (cents)</span>
                        <input className="input" name="amount_cents" type="number" min={1}
                          max={booking.deposit_held_cents} required />
                      </label>
                      <label className="field">
                        <span>What for</span>
                        <input className="input" name="note" required />
                      </label>
                      <SubmitButton variant="btn--danger">Capture from the deposit</SubmitButton>
                    </ActionForm>
                  )}
                </>
              ) : (
                <p className="small">Nothing held.</p>
              )}
            </div>

            <div className="card card--pad">
              <h3 className="eyebrow">Close it out</h3>
              <ActionForm action={closeBooking}>
                <input type="hidden" name="booking_id" value={booking.id} />
                <input type="hidden" name="code" value={booking.code} />
                <SubmitButton variant="btn--amber" block>Close booking</SubmitButton>
              </ActionForm>
            </div>
          </div>
        )}

        {['pending_payment', 'confirmed'].includes(booking.status) && (
          <div className="card card--pad mt-m">
            <h3 className="eyebrow">Cancel</h3>
            {refundPreview && (
              <p className="small mt-s">
                Policy says <strong>{money(refundPreview.refund_cents, booking.currency)}</strong> back
                of the {money(refundPreview.paid_cents, booking.currency)} paid
                ({(refundPreview.refund_bps / 100).toFixed(0)}%).
              </p>
            )}
            <ActionForm
              action={cancelBooking}
              className="mt-s"
              confirm="Cancel this booking? The machines go back on sale and any refund is issued."
            >
              <input type="hidden" name="booking_id" value={booking.id} />
              <input type="hidden" name="code" value={booking.code} />
              <label className="field">
                <span>Reason</span>
                <input className="input" name="reason" required />
              </label>
              {can(staff, 'manager') && (
                <label className="field">
                  <span>Override the refund (cents — managers only, recorded)</span>
                  <input className="input" name="override_refund_cents" type="number" min={0} />
                </label>
              )}
              <SubmitButton variant="btn--danger">Cancel booking</SubmitButton>
            </ActionForm>
          </div>
        )}
      </section>

      {/* ── the ledger ──────────────────────────────────────── */}
      <section>
        <div className="section__hd"><h2 className="d3">Money</h2></div>
        <div className="card table-scroll">
          <table className="data">
            <thead>
              <tr><th>When</th><th>What</th><th>For</th><th className="num">Amount</th><th>Who</th><th>Ref</th></tr>
            </thead>
            <tbody>
              {(payments ?? []).map((p) => (
                <tr key={p.id}>
                  <td>{instant(p.occurred_at, staff.timezone)}</td>
                  <td>{p.kind}</td>
                  <td>{p.purpose}</td>
                  <td className="num">{money(p.amount_cents, p.currency)}</td>
                  <td>{p.staff_name ?? 'system'}</td>
                  <td className="small">{p.processor_ref ?? '—'}</td>
                </tr>
              ))}
              {(payments ?? []).length === 0 && (
                <tr><td colSpan={6} className="empty">Nothing has moved yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* ── email: what the system actually did ─────────────── */}
      <section>
        <div className="section__hd"><h2 className="d3">Email</h2></div>
        <div className="card card--pad">
          {(notifications ?? []).length === 0 && <p className="small">Nothing queued.</p>}
          {(notifications ?? []).map((n, i) => (
            <p key={i} className="small">
              <strong>{n.template}</strong>{' '}
              {/* Never "sent" unless the outbox row says sent. */}
              {n.state === 'sent'
                ? `sent ${instant(n.sent_at, staff.timezone)}`
                : n.state === 'failed'
                  ? `failed — ${n.last_error ?? 'no reason recorded'}`
                  : n.state}
            </p>
          ))}
        </div>
      </section>

      {/* ── audit ───────────────────────────────────────────── */}
      <section>
        <div className="section__hd"><h2 className="d3">History</h2></div>
        <div className="card card--pad">
          {(timeline ?? []).map((e) => (
            <p key={e.id} className="small">
              <span className="tabnum">{instant(e.at, staff.timezone)}</span>{' — '}
              <strong>{e.kind.replace(/_/g, ' ')}</strong>
              {e.from_status && e.to_status && e.from_status !== e.to_status
                ? ` (${e.from_status} → ${e.to_status})` : ''}
              {' · '}{e.staff_name ?? e.actor_kind}
            </p>
          ))}
        </div>
      </section>
    </>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="eyebrow">{label}</div>
      <div style={{ fontFamily: 'var(--font-ui)', fontSize: 17 }}>{value}</div>
    </div>
  );
}
