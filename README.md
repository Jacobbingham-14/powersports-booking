# Powersports rental platform

Booking and fleet operations for powersports rental operators — UTVs, ATVs,
snowmobiles, jet skis. One company, one product, one database: the customer
booking flow and the operator's counter tools are the same system, not two
apps talking over a webhook.

Multi-tenant. Each operator is a tenant with their own brand, fleet, rates,
policies and Stripe account. Onboarding operator #2 is an `INSERT`.

```
apps/site        customer booking site + embeddable widget (vanilla, no build)
apps/operator    the counter app (Next.js, authenticated)
supabase/        migrations, RLS, functions, Edge Functions, seed — all committed
tests/           concurrency, state machine, refunds, availability, security
```

---

## Run it

Needs Node 20+ and Postgres 15 with `btree_gist` and `pgcrypto` (both ship with
the standard build). Docker is not required.

```bash
npm install
npm run db:setup          # apply every migration, then seed
npm test                  # 126 tests against that database
```

`scripts/db.sh` applies `supabase/local/00_platform_shim.sql` — a stand-in for the
`auth` schema and the `anon`/`authenticated`/`service_role` roles Supabase
provides — and then every file in `supabase/migrations/` in filename order. The
tests therefore exercise the *same* SQL a deploy applies, including every RLS
policy.

To click through all three surfaces with no cloud account, no Stripe keys and
no Docker:

```bash
npm run dev               # customer site + widget → http://localhost:8080
npm run operator:dev      # the counter app        → http://localhost:3000
```

Both are served by `scripts/dev-backend.mjs`, a local stand-in for PostgREST,
Supabase Auth and the Edge Functions. It does no business logic of its own —
reads hit the same `catalog_*` and `op_*` views, writes hit the same `svc_*`
functions — so bookings really land, prices really come from the database, the
exclusion constraint really refuses a double-booking, and **RLS is enforced
per request** exactly as PostgREST does it. It is still a convenience rather
than evidence: `npm test` is what speaks to the security boundary.

The counter app's login screen offers the three seeded staff as one-click
buttons (or use `counter@adventourage.test` / `seed-password`), and every
surface carries a small `Customer · Widget · Counter` switcher in the corner.

Both appear automatically on localhost and are **hidden everywhere else unless
switched on** — an operator's customers must never be offered a link to the
counter app. A demo deployment can enable it deliberately; see
[docs/DEMO.md](docs/DEMO.md).

**[docs/DEMO.md](docs/DEMO.md) has both setups and a six-minute walkthrough.**

---

## The five rules

Everything else follows from these.

**Money is integer cents plus a currency code.** Dollars exist only at the
moment of display. Percentages are basis points. There is no float in any
pricing path, and `tests/pricing.test.mjs` fails by a cent if one appears.

**Rental length is calendar days and named slots in the tenant's timezone.**
Never a subtraction of two instants. `app.tenant_today()` is the only source of
"today"; the browser clock is never trusted for a business date. Event times —
`signed_at`, `captured_at` — are `timestamptz`, because those really are
instants.

**Availability is derived, never stored.** There is no availability table and a
test asserts that no table with such a name exists. It is a function of
bookings, blocks, machine state and season windows, computed on read.

**Double-booking is prevented by the database.** One exclusion constraint on
one table, `machine_occupancy`, covers every conflict: booking vs booking,
booking vs maintenance block, block vs block, half-day vs full-day. No
application code is trusted with it. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#occupancy).

**Machine state is what the operator set.** `in_service`, `maintenance`,
`offline`, `retired`. There is no `rented` state — that is a consequence of a
booking, and two systems asserting the same fact is two systems that will
disagree.

---

## The security boundary

The publishable key is public. It ships in a `<script>` tag on operators' own
websites, and everything is designed around an attacker holding it.

| Role | Can |
|---|---|
| `anon` | `SELECT` on the `catalog_*` views; `get_availability()`; `quote_booking()`. Nothing else. |
| `authenticated` | The above, plus their own customer rows — or, for staff, their tenant's rows. Still no writes. |
| `service_role` | Everything. Held only by Edge Function secrets and the operator app's server environment. |

There are **no** `INSERT`, `UPDATE` or `DELETE` grants to `anon` or
`authenticated` anywhere in the schema, and no write policies. A customer
cannot PATCH a booking because the privilege does not exist — not because a
policy happens to say no. Migration `0011` fails the build if that ever stops
being true, and `tests/security.test.mjs` connects *as those roles* and checks
it from the outside.

Every write goes through a function in `supabase/migrations/0009`–`0013`. The
complete list of mutations any server can perform is the `svc_*` functions in
`0013_service_api.sql`, which is short enough to read in one sitting.

---

## What the tests actually test

126 tests. All but one file run against real Postgres.

- **`concurrency.test.mjs`** — two connections, forced interleaving. Two
  customers booking the same machine-slot; a maintenance block racing a
  booking; the expiry job racing an incoming payment, in both directions. Each
  holds the first transaction open until the second is *provably* blocked on
  it, rather than firing two requests and hoping.
- **`state-machine.test.mjs`** — the full lifecycle, and every illegal
  shortcut being refused by the database rather than by a missing button.
- **`refunds.test.mjs`** — integer refund maths, deposit holds separate from
  rental revenue, and a replay of the whole `payment_events` ledger asserting
  it reproduces the cached balances exactly.
- **`availability.test.mjs`** — derivation, season wrap-around, server-side
  window clamping, and that no booking row leaks into an availability response.
- **`security.test.mjs`** — the table above, checked as `anon` and as
  `authenticated`.
- **`pricing.test.mjs`** — cents, basis points, and the server rejecting a
  client total that is wrong by one.
- **`telemetry.test.mjs`** — a breach is one event however many frames raise
  it, it closes on return, fences are per category so a jet ski is not
  permanently out of bounds, a late frame cannot overwrite a newer fix, and
  `source` survives from ingest to alert.
- **`pricing-parity.test.mjs`** — loads the shipped `apps/site/core/core.js`
  and asserts the browser's price mirror agrees with the SQL authority line by
  line across 100+ combinations. Drift here is the failure this whole design is
  arranged to prevent.
- **`view-switcher.test.mjs`** — the only file that needs no database. Loads the
  shipped switcher and asserts it stays hidden on a real hostname unless a
  deployment explicitly opts in.

---

## Honest edges

Two places where the easy thing would be a lie:

**Availability beyond the window.** The server clamps how far ahead it will
answer (tenant config, default 120 days). Dates outside the returned window
render as *"call us"* — never as open, never as fully booked. The site and the
widget share one function for this, so they cannot disagree.

**Email.** Every message is a row in `notifications` before it is a message. No
screen says "sent" unless a row says `sent`. If no mail provider is configured,
rows are marked `failed` with that reason — they are never marked sent.

---

## The map, and how it stays honest

The Today board carries a live fleet map: machines that are actually checked
out, on satellite imagery, inside per-category geofences, with breaches raised
as one event each and a call button next to the customer's name.

No trackers exist yet. `scripts/simulate-telemetry.mjs` moves the machines that
are genuinely on a rental, writing through `app.ingest_telemetry()` — the same
function a real device's Edge Function will call. Fitting hardware means
pointing it at that door, not a rewrite.

What keeps that from being the prototype's mistake: every frame, every position
and every breach carries `source`, declared by the caller and recorded verbatim.
Simulated data is drawn differently, labelled on each alert, and sits under a
banner saying so. **Simulated data may look realistic; it must never look real** —
an operations screen that cries wolf teaches people to ignore it.

Telemetry is off per tenant by default. No trackers, no map: an empty map looks
broken.

---

## What is deliberately not here

Dynamic pricing (weekend surge, holiday, early-bird, last-minute), CRM scoring,
SMS, native apps, weather automation, marketplace features. The prototype had
mocked versions of these; leaving schema for them would invite them back.

CAN-bus data — RPM, fuel, oil pressure, lateral g — is also absent. That is a
much larger hardware ask than GPS and the vendor's field names are unknown;
whatever a device sends beyond position lands in `telemetry_events.raw` until
there is something to map it onto.

"Weather closure" exists, as an `availability_block` kind an operator creates by
hand — which is what it actually is.

---

## Documents

- [docs/DEMO.md](docs/DEMO.md) — how to run it in front of somebody, and what
  to point at while you do
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — how the pieces fit, and why the
  occupancy table is shaped the way it is
- [docs/DECISIONS.md](docs/DECISIONS.md) — the open business decisions, where
  each one touches code, and what was discarded from the prototype
- [docs/DEPLOY.md](docs/DEPLOY.md) — the three things that deploy separately,
  and why the counter app gets its own project
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — secrets, scheduled jobs, and
  onboarding a new operator
