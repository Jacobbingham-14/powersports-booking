# API Contract — Booking ⇄ Fleet

**Status:** Draft for review. Nothing here is built yet — this is the thing to
argue about *before* either side writes code.

**Parties:** the customer-facing Booking app (Jacob) and the Fleet/Owner app
(cofounder). Booking owns and hosts the API; Fleet is a client that both reads
from and writes to it.

---

## 0. The one decision everything else depends on

**Who owns what:**

| Data | System of record | The other side |
|---|---|---|
| Machine records (identity, specs, photos) | **Fleet** | Booking mirrors them, never edits |
| Physical state (in the shop, sold, offline) | **Fleet** | Booking respects it, never sets it |
| Bookings (who, when, paid) | **Booking** | Fleet subscribes to changes |
| Availability | **Neither — it's derived** | see below |

**Availability is computed, not stored.** A machine is bookable on a date when
it exists, is not `maintenance`/`offline`, has no maintenance hold, and has no
confirmed booking. Fleet owns half the inputs, Booking owns the other half, and
the Booking API is the only place they're combined. Neither side should keep its
own availability table — that's how the two apps end up disagreeing and
double-booking a machine.

### The status trap

The PRD lists machine status as `available / rented / maintenance / offline`.
**Recommend dropping `rented` from what Fleet sends.** `rented` is a
*consequence* of a booking, which Booking already knows. If both sides can
assert it, they will eventually disagree — Fleet says `rented`, Booking has no
booking, and now nobody knows the truth.

Proposed split:

- **Fleet sets** `physical_state`: `in_service` · `maintenance` · `offline` · `retired`
- **Booking derives** `commercial_state`: `available` · `booked` · `out` for any date

Fleet's app can still *display* "rented" — it just reads it from us instead of
setting it. **← Needs cofounder sign-off, this changes their data model.**

---

## 1. Conventions

Getting these wrong is most of the pain, so they're pinned first.

**IDs.** Fleet mints machine IDs; they're opaque strings to us, stable across
renames, max 64 chars. Booking mints booking IDs. Never reuse an ID after
deletion.

**Money is integer cents. Never floats.** `$549.00` → `54900`. Every amount
field carries a matching `currency: "USD"`. This is not pedantry — the prototype
computed a total of `1349.5720000000001` in float math on the second test
booking.

**Two different time types, never mixed:**
- **Rental days** are calendar dates in `America/Denver`: `"2026-08-14"`.
  A rental is days, not instants — pickup 8:00a, return 6:00p local.
- **Event times** are RFC 3339 UTC: `"2026-08-11T03:31:44Z"`.

Utah observes DST. A "2-day rental" is always 2 calendar days, even across a
clock change. Do not compute rental length by subtracting timestamps.

**Date ranges are inclusive on both ends.** `start: "08-14", end: "08-15"` is a
2-day rental and blocks both days. (Flagged in §5 — worth confirming, since
hotel-style exclusive-end is the other common convention.)

**Auth.** Service-to-service bearer token in `Authorization`, issued per
environment. Fleet gets one for staging and one for production; they are not
interchangeable. No token in query strings.

**Versioning.** All paths under `/api/v1/`. Additive changes only within a
version — new optional fields never break a client. Removing or retyping a field
means `v2`.

**Errors** are consistent, machine-readable, and never bare HTTP codes:

```json
{ "error": { "code": "hold_conflicts_with_booking",
             "message": "3 confirmed bookings overlap 2026-09-02..2026-09-04",
             "details": { "booking_ids": ["bkg_8871", "bkg_8903", "bkg_8944"] } } }
```

---

## 2. Fleet → Booking (what we need from you)

### 2.1 Upsert a machine

```
PUT /api/v1/machines/{machine_id}
```

```json
{
  "machine_id": "cam-mav-x3-004",
  "display_name": "Maverick X3 MAX",
  "brand": "Can-Am",
  "category": "utv",
  "seats": 4,
  "physical_state": "in_service",
  "home_location": "midway-homestead",
  "photos": [
    { "url": "https://.../mav-x3-004-front.jpg", "alt": "…", "primary": true }
  ],
  "specs": { "engine": "900cc Turbo RR", "power_hp": 172, "drive": "Selectable 4x4" },
  "updated_at": "2026-08-11T03:31:44Z"
}
```

- `category` — closed set: `utv` · `atv` · `snowmobile` · `jetski`. Adding a
  category is a contract change, not a data change.
- `specs` — free-form string/number map. Booking renders keys verbatim, so send
  them display-ready.
- `photos` — **we need real URLs.** The live prototype has no photography, so
  it generates illustrations as a placeholder. Exactly one `primary: true`.
- `updated_at` — your timestamp. We reject writes older than what we hold, so
  retries can't resurrect stale data.

Idempotent. Full replacement, not a merge — send the whole record.

### 2.2 Change physical state

```
POST /api/v1/machines/{machine_id}/state
```

```json
{ "physical_state": "maintenance", "note": "clutch replacement", "effective_at": "2026-08-11T14:00:00Z" }
```

State alone does **not** block dates. To make a machine unbookable for a date
range, place a hold. This separation is deliberate: "it's in the shop right now"
and "it's unbookable Sept 2–4" are different facts, and conflating them is why
maintenance windows leak into the booking calendar.

### 2.3 Place a maintenance hold

```
POST /api/v1/holds
```

```json
{
  "machine_id": "cam-mav-x3-004",
  "start_date": "2026-09-02",
  "end_date": "2026-09-04",
  "reason": "scheduled_service",
  "idempotency_key": "fleet-hold-99213"
}
```

→ `201` with `hold_id`, or **`409` if it overlaps a confirmed booking**, listing
the conflicting bookings.

**We will not silently cancel a customer's paid reservation to make room for a
hold.** A human has to decide. See open question Q3 for who that is and how the
override works.

```
DELETE /api/v1/holds/{hold_id}
```

### 2.4 Reconciliation pull

```
GET /api/v1/bookings?updated_since=2026-08-11T00:00:00Z&limit=100
```

Cursor-paginated. Use this on startup and after any webhook outage — webhooks
are the fast path, this is the source of truth. Anything built on the assumption
that every webhook arrives will eventually be wrong.

---

## 3. Booking → Fleet (what you get from us)

You give us one HTTPS endpoint per environment. We `POST` events to it.

```json
{
  "event_id": "evt_01J9X2",
  "event_type": "booking.created",
  "occurred_at": "2026-08-11T03:31:44Z",
  "data": {
    "booking_id": "bkg_8871",
    "confirmation_code": "ADV-4417",
    "machine_id": "cam-mav-x3-004",
    "start_date": "2026-08-19",
    "end_date": "2026-08-21",
    "rider_count": 4,
    "status": "confirmed",
    "payment": {
      "state": "paid",
      "amount_charged_cents": 189342,
      "deposit_hold_cents": 150000,
      "currency": "USD"
    },
    "customer": { "name": "Jacob Bingham", "phone": "+14355550142" },
    "addons": ["helmets", "delivery"]
  }
}
```

**Events:** `booking.created` · `booking.cancelled` · `booking.rescheduled` ·
`booking.extended` · `booking.payment_updated`

Every event carries the **complete current state** of the booking, not a diff.
Process any event without needing the ones before it.

**Delivery guarantees:**

- **At-least-once.** Duplicates will happen — dedupe on `event_id`.
- **Order is not guaranteed.** Compare `occurred_at` and drop anything older
  than what you've already applied to that booking.
- **Retries:** 6 attempts with exponential backoff over ~24h on non-`2xx`.
  Respond `2xx` fast and process async — we time out at 5s.
- **Signature:** `X-Adv-Signature: sha256=<hmac>` over the raw body using a
  shared secret. Verify it before trusting anything in the payload.

**PII:** events carry customer name and phone because your app needs them at the
counter. No email, no payment method, no card data ever. Say now if you'd rather
not store phone numbers — we can send a lookup token instead.

---

## 4. Worked example

A normal weekend, both directions:

| When | Who | What |
|---|---|---|
| Mon | Fleet | `PUT /machines/cam-mav-x3-004` — new rig, `in_service` |
| Tue | Customer | Books Aug 19–21 on the website |
| Tue | Booking | → `booking.created` webhook to Fleet |
| Tue | Booking | Aug 19, 20, 21 now return `booked`; the calendar closes them |
| Wed | Customer | Texts `X` to add a day |
| Wed | Booking | → `booking.extended`, Aug 22 blocked, total re-priced |
| Thu | Fleet | `POST /holds` for Sept 2–4 → `201` |
| Thu | Fleet | `POST /holds` for Aug 20–21 → **`409`**, conflicts `bkg_8871` |
| Fri | Fleet | Machine goes out; Fleet shows "rented" by reading our booking |

---

## 5. Open questions — please answer before we build

Numbered so we can work the list on the call.

1. **Does dropping `rented` from your side work?** (§0) It's the biggest change
   to your data model and everything else assumes it.
2. **Are you the system of record for machines, or is something else?** If rigs
   live in a spreadsheet or a shop-management tool today, that changes who
   writes to whom.
3. **Hold vs. paid booking — who resolves it, and how?** Someone has to call the
   customer. Does your app get a force-override that auto-cancels and refunds,
   or does it always land in a human's queue?
4. **Inclusive or exclusive end dates?** (§1) Cheap to agree now, brutal to
   discover later when a machine gets double-booked on changeover day.
5. **Real-time enough?** Webhooks land in seconds. If you need sub-second, say so
   now — that's a different transport.
6. **Do you have machine photos?** The site currently ships generated
   illustrations because there are none. Real photos will move bookings.
7. **Multiple locations?** `home_location` is in the schema as a guess. If
   everything is Midway forever, we drop it and simplify.
8. **Staging environment** — do you want one? Recommend yes, with separate
   tokens, so neither of us tests against live reservations.

---

## 6. What's already decided (and where to see it)

The deployed prototype at **https://powersports-booking.vercel.app** already
models these shapes on mock data — `data.js` is annotated with which endpoint
each mock stands in for. Availability there is `open` / `booked` / `hold`, and
holds are already honored and never sellable, so the behavior in §0 is visible
in the calendar today.

The prototype uses dollar floats for display. **The API uses integer cents** per
§1; that conversion is on the Booking side and doesn't affect Fleet.
