# Decisions

Three lists: what is still open and left configurable, what was decided and
why, and what was deliberately thrown away.

---

## Open — left configurable, not decided

Each of these is tenant config with a clearly marked placeholder default and a
`TODO(decision:…)` at every point it touches code. Grep the tag to find them.

### `decision:platform-fee` — the business model

`tenants.platform_fee_bps` and `tenants.platform_fee_flat_cents`, **both
defaulting to zero.**

Stripe Connect is set up as *direct charges on the operator's own account*, so
funds settle to the operator and the platform is not the merchant of record.
When the fee is zero, no `application_fee_amount` is sent at all — the call is
honest rather than sending a zero.

Touches: `app.platform_fee_cents()`, `supabase/functions/create-booking/index.ts`.

Changing the model to per-seat or per-month later needs a billing table, not a
change to any of this.

### `decision:cancellation-windows` — the refund tiers

`tenants.cancellation_tiers`, a JSON array evaluated most-generous-first
against hours remaining until pickup. The shipped default —
100% / 50% / 0% at 7 days / 48 hours / inside — is a **placeholder**, and
`app.cancellation_preview()` returns `policy_is_placeholder: true` so no screen
can quietly present it as settled policy.

The *maths* is real and tested: refunds compute in integer cents against what
was actually captured, never against the quote, and can never exceed it.

Touches: `app.refund_bps_for()`, `app.cancellation_preview()`, the customer
policy page, the operator cancel form.

### `decision:payment-split` — pay in full, or deposit now and the rest later

`tenants.payment_mode`, currently constrained to `'full'`.

The ledger already distinguishes `rental` from `deposit` and supports partial
capture, so adding a split is a flow change and a check-constraint change, not
a schema migration.

### `decision:waiver-signing` — per party or per rider

`tenants.waiver_signing_mode`, `'party'` or `'per_rider'`, defaulting to
`'party'`.

`waiver_signatures.rider_id` is already nullable and per-rider capable, so both
modes are storable today. Only the checkout UI assumes one signer, and the
checkbox copy already changes with the mode. Pending legal review.

### `decision:damage-waiver-legality` — whether to sell it at all

`tenants.damage_waiver_enabled`, defaulting to **false**. Selling a damage
waiver is regulated as insurance in some states.

While it is off, `app.price_booking()` charges zero for it even if a client asks
for it, and no customer-facing copy mentions it. The seed turns it on for the
demo tenant only. Rates are per machine, because a $40k UTV and a $9k ATV do not
carry the same risk.

### `decision:waiver-legal-review` — the text itself

The agreement in the seed is representative, not lawyer-reviewed. It lives in
`waiver_documents` and is immutable once published, so replacing it is
publishing a new version — signatures already collected keep pointing at the
exact text and hash their signer agreed to.

---

## Decided, and why

**One database, not two apps.** `API-CONTRACT.md` described a booking app and a
fleet app synchronising over webhooks. That contract has been deleted. Its
*conventions* — cents, calendar dates, derived availability — are kept and are
now enforced by types and constraints rather than by agreement. Two systems
that both assert whether a machine is rented are two systems that will
eventually disagree, and reconciling them is unpaid work forever.

**The exclusion constraint lives on one table, not on `booking_items`.** A
constraint cannot span two tables, and two tables means an application-level
check, which is the exact race that has to be impossible. `booking_items`
remains the order line and projects into `machine_occupancy` by trigger. This is
the one place the implementation deliberately differs from the brief's wording,
in service of the brief's actual requirement.

**Half-open ranges over half-slot integers, not `daterange`.** Lets one
constraint cover half-days and full days together, and keeps turnaround an
explicit configurable block rather than a policy smuggled into an inclusive
end bound. The prototype's `'[]'` bounds meant a booking ending Aug 15 silently
blocked a rental starting Aug 15.

**All writes through functions; no write grants at all.** The prototype let a
customer `PATCH bookings` with the publishable key. The fix is not a better
policy — it is that `anon` and `authenticated` hold no `INSERT`/`UPDATE`/`DELETE`
privilege anywhere, so there is nothing for a policy to get wrong. Migration
`0011` fails the build if that changes.

**Reads through RLS, even in the operator app.** It would be simpler to read
everything with the service key. Reading as the staff member means the policies
are exercised on every page load instead of being decorative — and a
tenant-isolation test can catch a mistake before a customer does.

**A booking is an order header.** A family renting three machines is one
booking, one checkout, one payment, one waiver flow, one confirmation, three
`booking_items`. The prototype's one-machine-per-booking shape turned that
family into three unrelated reservations with three codes and three emails.

**Staff can back-date a booking; customers cannot.** The counter genuinely needs
to write down the walk-in who left an hour ago. Refusing that does not prevent
back-dating, it just moves the record off-system.

**No-show releases the machines.** A no-show at 10am should be rentable to the
walk-in at 10:05. What the customer forfeits is the cancellation policy's
business, not the inventory's.

**Turnaround is created at booking time *and* topped up at return.** Booking-time
creation is what prevents selling back-to-back; the return-time block covers a
late return and is best-effort — if the next slot is already sold, the block
cannot and must not be created, and the event says so.

**Reschedule moves dates only, keeping trip length and price.** A longer or
shorter rental needs a payment flow that is not a v1 decision. It is refused
with `reschedule_changes_length` rather than half-implemented.

**Cancel frees the machines before it refunds.** A payment-processor outage must
never be able to keep a machine off sale. If the refund then fails, the
cancellation stands and the failure is on the booking's timeline where an
operator will see it.

**Email is an outbox, drained by a worker.** Nothing sends mail inline with a
booking transaction, so a mail outage cannot fail a payment — and no screen can
claim a message was sent unless a row says `sent`.

**No SMS in v1.** US carriers require A2P 10DLC registration even for a booking
confirmation. Weeks of lead time, and nothing in the product depends on it.

---

## Discarded from the prototype

Not "deferred" — removed, with no schema left behind, because leftover schema
invites them back.

| Gone | Why |
|---|---|
| CAN gauges (RPM, fuel, oil, lateral g) | A far larger hardware ask than GPS, and the vendor's field names are unknown. Anything a device sends beyond position lands in `telemetry_events.raw`. Engine hours are entered by hand at inspection and no screen pretends otherwise. |
| The simulated alert feed | Replaced by geofence breaches raised from actual positions — see below. |
| The Gantt board and drag-to-move | Replaced by a read-only machine × day grid. Moving a booking is `reschedule_booking()`, which enforces the policy window; a drag that skipped that would be a picture of a system we do not have. |
| Dynamic pricing rules (weekend surge, holiday, early-bird, last-minute) | Only base day rate plus a configurable multi-day discount. |
| CRM panel and customer scoring | Not a rental operator's v1 problem. |
| The hardcoded `ADDONS` constant | Now tenant-owned rows with a pricing basis. An operator who does not tow to trailheads should not need a deploy to stop offering it. |
| Waiver text in a JS constant | Now versioned rows in the database with an immutability trigger. |
| Cancellation copy in JS | Now rendered from `tenants.cancellation_tiers`. |
| `API-CONTRACT.md` | See above. |
| The `/admin` console | Replaced by `apps/operator`, which has authentication, roles and real data. |

### Reinstated: the map

Removed in the first pass on the brief's instruction, then asked for back as a
demo capability. Built properly rather than as theatre:

- **Real schema.** `devices`, `telemetry_events`, `machine_positions`,
  `geofences`, `geofence_breaches`, with the ingest function a device's Edge
  Function will call. Fitting hardware means pointing trackers at that door.
- **The simulator moves real rentals.** Only machines that are genuinely
  `checked_out` appear, so a dot is somebody's booking and clicking it opens
  their record. The prototype wandered invented machines around an empty world.
- **`source` is the safety mechanism.** Declared by the caller at ingest,
  recorded verbatim, and carried to the position, the breach and the screen.
  Simulated markers are drawn differently, simulated alerts are tagged, and the
  map wears a banner. Simulated data may look realistic; it must never look
  real.
- **A breach is one event, not one per frame.** A machine outside the boundary
  for an hour is one thing that happened. Paging somebody 1,200 times about it
  is how alerting dies.
- **Fences are per category.** One ring for the whole fleet flags every jet ski
  on the reservoir as permanently out of bounds, and a dispatcher who sees that
  once stops reading geofence alerts. That was the prototype's one genuinely
  good instinct here and it is kept.
- **Off by default.** `tenants.telemetry_enabled` is false; an operator with no
  trackers gets no map rather than an empty one.

No PostGIS: point-in-polygon is twenty lines of ray casting, and with a handful
of fences against a hundred machines the difference is unmeasurable. The
function signature would not change if that stops being true.

### Salvaged, and why it survived

The design system (`styles.css`, tokens, components), the checkout UX and its
three waiver gates, the Shadow-DOM widget architecture with two-line install and
token-based theming, the shared-core discipline that stops the site and the
widget disagreeing, the generated placeholder artwork, and the friendly error
recovery for "dates just taken" and "price changed" — all kept. The prototype's
customer-facing thinking was right. What was wrong was underneath it.
