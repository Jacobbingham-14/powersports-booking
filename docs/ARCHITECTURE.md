# Architecture

One database, one codebase, several surfaces. There is no "booking side" and
"fleet side"; there is one system that a customer sees part of and an operator
sees the rest of.

```
                     ┌──────────────────────────────┐
  customer  ────────▶│ apps/site  (vanilla, static) │──┐
  operator's site ──▶│ apps/site/embed  (Shadow DOM)│──┤ reads: catalog_* views
                     └──────────────────────────────┘  │        + 2 RPCs
                                                       │        (publishable key)
                     ┌──────────────────────────────┐  │
  counter   ────────▶│ apps/operator  (Next.js)     │──┤ reads: op_* views under RLS
                     └───────────┬──────────────────┘  │        (staff's own JWT)
                                 │ server actions      │
                                 ▼                     ▼
                     ┌──────────────────────────────────────────┐
   Stripe ──webhook─▶│ supabase/functions/*  (Deno, service key)│
   cron   ──────────▶└───────────────┬──────────────────────────┘
                                     │ svc_* RPCs only
                                     ▼
                     ┌──────────────────────────────────────────┐
                     │ Postgres: schema `app` (writes, invariants)│
                     │           schema `public` (API surface)   │
                     └──────────────────────────────────────────┘
```

Two schemas, and the split is the point:

- **`public`** is the API surface. PostgREST exposes it, so everything in it is
  deliberately callable by *somebody* — and `0011_rls.sql` decides by whom.
- **`app`** holds every write function and every invariant. It is absent from
  `[api] schemas` in `supabase/config.toml`, so nothing in it is reachable over
  HTTP at all, and privileges on it are granted by *volatility*: read-only
  helpers are callable, anything that writes is `service_role` only. That split
  is applied mechanically by `app.enforce_privileges()`, so a write function
  added in a later migration is locked down by default rather than by
  remembering.

---

## Occupancy

The single most important design decision in the repo.

Every reason a machine-slot is closed — a booking, maintenance, a seasonal
closure, a weather call, a turnaround buffer — is a row in **one** table,
`machine_occupancy`, under **one** exclusion constraint:

```sql
exclude using gist (machine_id with =, span with &&)
```

### Why one table

The brief called for the no-double-booking constraint on `booking_items` and
for a separate `availability_blocks` mechanism. A Postgres constraint cannot
span two tables, and two tables means an application-level check between
them — which is exactly the race that must be impossible ("a block and a
booking for the same machine-slot both succeed").

So `booking_items` remains the order line, and its occupancy is *projected*
into `machine_occupancy` by trigger. Operator blocks are written there
directly. `availability_blocks` is a view over the non-booking rows, because
blocks and bookings share a constraint but not a mental model.

The cost is one layer of indirection. The benefit is that there is exactly one
place where "is this machine free" is decided, and it is inside Postgres.

### Why an integer range

Occupancy is an `int8range` of **half-slot ordinals**:

```
ordinal = (date − 1970-01-01) × 2 + (0 for am, 1 for pm)
```

A three-day rental is one row: `[41358, 41364)`. A morning is `[41358, 41359)`.

Because `full_day`, `am` and `pm` all live on the same number line, a full-day
booking and an am block on the same date *overlap as ranges* — so one GiST
constraint rules out half-day-versus-full-day conflicts with no extra code.
Half-day selling therefore needs a tenant flag and some UI, not a migration.

`daterange` could not do this, and the prototype's `daterange(start, end, '[]')`
had a second problem: inclusive-on-both-ends meant a booking ending Aug 15
blocked a rental *starting* Aug 15, baking a turnaround policy into a date
convention. Here the range is half-open and turnaround is an explicit,
configurable block — visible on the calendar, adjustable per tenant, and zero
by default.

### What follows from it

- Cancelling deletes the occupancy rows, so the machine is free the instant the
  status changes — including for a no-show, so the counter can walk-in-rent a
  machine at 10:05 that was a no-show at 10:00.
- The turnaround buffer cascades with its booking, so cancelling gives back the
  rental *and* its buffer.
- Swapping a machine is a single `UPDATE booking_items SET machine_id`. The
  trigger releases the old machine and takes the new one in the same statement,
  so there is no window in which the booking holds two machines or none.

---

## Availability

Derived on read by `public.get_availability(slug, from, to)` — a
`SECURITY DEFINER` function, so a browser learns free/busy without any booking
row ever being exposed.

The window is clamped server-side to the tenant's `availability_window_days`,
and the response says what it clamped to. The wire format is one string per
machine, one character per day:

```
O  both slots open     A  am only     P  pm only     X  closed
```

30 machines × 120 days is 3.6 kB this way and roughly 300 kB as nested
objects — which matters on a phone at a trailhead. Both halves are always
encoded, so half-day selling needs no wire-format change.

Anything outside the returned window is **unknown**, and both the site and the
widget render it as *"call us"*. `Availability.state()` in `apps/site/core/core.js`
returns `'unknown'` explicitly rather than defaulting either way, which is what
makes the honest rendering the easy one to write.

---

## The booking lifecycle

```
draft ──▶ pending_payment ──▶ confirmed ──▶ checked_out ──▶ returned ──▶ closed
  │              │                │
  └──▶ cancelled ┘                ├──▶ cancelled
                                  └──▶ no_show
```

Legal transitions are **rows** in `booking_transitions`, not a `CASE` statement,
so they can be read, tested and rendered. `app.assert_transition()` is enforced
by a trigger on `bookings.status`, which means even a mistaken one-off `UPDATE`
by `service_role` fails loudly instead of corrupting the lifecycle quietly.

A booking is born `pending_payment` with a short hold. It becomes `confirmed`
only when a Stripe webhook says a payment intent succeeded. If the customer
wanders off, `app.expire_stale_pending()` releases the machines.

**The expiry/payment race** has exactly two outcomes, because both paths take
the same row lock:

- Payment first: `confirm_booking_payment` holds the lock; the expiry job uses
  `FOR UPDATE SKIP LOCKED` and steps over the row rather than queueing behind
  a payment. The booking confirms.
- Expiry first: the booking is cancelled and the machines go back on sale. The
  late webhook is told `booking_not_payable` and **refunds** rather than
  resurrecting a booking somebody else may now hold.

There is no third outcome in which both believe they won. Both directions are
tested.

---

## Money

`payment_events` is an append-only ledger — updates and deletes raise. Every row
says what moved, what it was *for* (`rental`, `deposit`, `fee`), and who caused
it. `bookings.paid_cents` / `refunded_cents` / `deposit_held_cents` are a
materialisation maintained by trigger so a counter screen is one read;
`refunds.test.mjs` replays the ledger from zero and asserts they agree.

`app.ledger_delta()` is the single definition of how an event moves a balance,
used by both the trigger and that test.

Deposits are deliberately separate from rental revenue: authorising a hold is
not income, and conflating the two is how a customer ends up marked "paid" for
money that was never captured.

Stripe uses **direct charges on the operator's own connected account**, so funds
settle to them and the platform is not the merchant of record. The platform fee
is tenant config defaulting to zero, and when it is zero no
`application_fee_amount` is sent at all — the business model is undecided and
nothing in the code assumes one.

---

## Waiver before payment

Enforced in three places, only one of which is UI:

1. The checkout modal gates on three conditions — the agreement scrolled to the
   end, real ink on the canvas, the box ticked.
2. `app.create_booking()` refuses a web booking with no signature. A booking
   cannot exist unsigned, so a card cannot be charged against one.
3. `app.check_in_booking()` refuses to release a machine with no signature on
   file — which is what covers the counter booking that legitimately deferred it.

The document itself lives in the database, versioned and **immutable once
published** (trigger, not convention), with a stored `sha256` that a signature
copies rather than claims. The prototype shipped two different texts under one
version string; `state-machine.test.mjs` asserts that is now impossible.

---

## The two customer surfaces

`apps/site` and `apps/site/embed` load the *same* `core/core.js` and
`core/checkout.js`. Every price, every availability answer, every date helper
comes from there. There is no second implementation of anything, which is what
stops the widget and the site quoting different numbers.

The widget mounts into a Shadow DOM, injects the real `styles.css` with `:root`
rewritten to `:host`, and then overrides the design-system tokens from the
tenant's `brand` column. So `.mcard`, `.chip`, `.btn` and `.cal__*` inside the
widget are the genuine components, wearing the operator's colours. Most
operators run WordPress themes with aggressive global styles; without the shadow
boundary this breaks on contact.

Integration is two lines:

```html
<div id="booking-widget"></div>
<script src="https://…/embed/embed.js" data-tenant="your-slug" defer></script>
```

`apps/site/demo/adventourage.html` is a host page with deliberately hostile
styles, for checking that claim.

---

## The operator app

Reads go through the **staff member's own session**, so RLS applies on every
page load and the policies are exercised rather than decorative. Writes go
through server actions that resolve the session to a staff membership and then
call a `svc_*` function — which re-checks that staff id against the tenant, so a
bug in the app is not a privilege escalation.

The service-role key is used only inside server actions and never reaches the
browser.
