# Powersports Booking — customer-facing design prototype

A clickable, mobile-first design build of the customer app described in
`powersports-booking-prd.md`, styled off adventourage.com.

**Run it:**

```bash
cd ~/Desktop/powersports-booking && python3 -m http.server 8080
```

Then open http://localhost:8080. No build step, no dependencies. (Open
`index.html` directly and it works too, minus the Google Fonts.)

---

## What's built

| PRD section | Screen | Route |
|---|---|---|
| §3 Browsing | Home with dual entry (date-first / machine-first) | `#/` |
| §3 Date-first | Availability-filtered results | `#/browse?start=&end=` |
| §3 Machine-first | Fleet grid, category filters | `#/browse?cat=` |
| §3 Availability | Machine detail + 2-month live calendar | `#/m/:id` |
| §3 Checkout 1 | Confirm machine, dates, riders, add-ons | `#/book/1` |
| §3 Checkout 2 | Rider info → SMS one-time code | `#/book/2` |
| §3 Checkout 3 | Waiver, read-gated, signature capture | `#/book/3` |
| §3 Checkout 4 | Full price breakdown, payment | `#/book/4` |
| §3 | Confirmation + the SMS that goes out | `#/done` |
| §4 Sign-in | Phone + code, no password | `#/signin` |
| §4 Manage | My Bookings: cancel / reschedule / add a day | `#/bookings` |
| §5 Weather | Conditions widget on home + machine pages | — |

**Waiver-before-payment is enforced, not just sequenced.** Step 4 is
unreachable until three gates pass: the agreement is scrolled to the end,
the signature canvas has real ink, and the agree box is checked. Deep-linking
to `#/book/4` bounces back to step 3. Same for step 3 without rider info.

**Not built** (deliberately, per PRD scope): the API itself, real SMS, real
payments, dynamic pricing, referral credit.

---

## The API seam

> The proposed contract between this app and the fleet/owner app is drafted in
> **[API-CONTRACT.md](API-CONTRACT.md)** — unresolved questions are listed in §5.
> Nothing below is built yet.

`data.js` is the entire mock layer. Every export is annotated with the
endpoint it becomes, so wiring the real backend is a one-file change:

- `MACHINES` → `GET /api/machines` — shape mirrors PRD §2.2 (id, type,
  status, seats, rates). The fleet app owns `status`; this app only reads it.
- `dayStatus(machineId, iso)` → `GET /api/availability` — returns
  `open | booked | hold`. `hold` is a fleet-app maintenance block and is
  never sellable. `atv-outlander-max` is seeded with an active hold so you
  can see the behavior; `isRangeOpen()` is the no-double-booking check.
- `WEATHER` → OpenWeather `/data/2.5/forecast` at Midway (40.512, -111.474).
- `SEED_BOOKINGS` → `GET /api/bookings?phone=`.
- OTP → `POST /api/auth/start` and `/api/auth/verify`. Any 6 digits verify
  in the prototype.

Availability is generated deterministically from a hash so the calendar is
stable across reloads, and it's drawn in multi-day blocks because real
rentals and real shop holds span consecutive days.

`quote()` in `app.js` is the single pricing authority — the summary panel,
the sticky action bar, the payment page, and the "add a day" action all call
it, so no two numbers on screen can disagree.

---

## Operator Command Center (`/admin/`)

Dark-by-default operator console with a **light/dark toggle** in the top bar
(persisted per browser, defaults to the OS preference). Dark mode is nothing but
token overrides in `admin/admin.css`, so **light mode is the customer design
system unchanged** — `--paper`, `--ink`, `--line` and every shadow come straight
from `styles.css`. Only the status ramp is redefined per theme, because
`#7FC3A2` is unreadable on white.

### Basemap

Real satellite imagery via **MapLibre GL** + **Esri World Imagery**, which needs
no API key — it runs with nothing to provision. Swap providers in one place,
`SAT_STYLE.sources.sat.tiles` in `admin/admin.js`:

| Provider | Free tier | Notes |
|---|---|---|
| Esri World Imagery *(current)* | keyless | Attribution required. Check Esri's terms before commercial use. |
| MapTiler Satellite | ~100k tiles/mo | Token; restrict it by URL — this repo is public. |
| Mapbox Satellite Streets | 50k loads/mo | Best imagery + labels. Token; restrict by URL. |

Everything else is provider-agnostic: vehicles are lat/lon, geofences are
GeoJSON polygons, markers are DOM elements. Nothing but that one `tiles` array
knows who serves the imagery.

Geofences are evaluated **per vehicle category** — land units against the trail
ring, watercraft against the open-water ring. A single ring flags every jet ski
as permanently breached, which trains a dispatcher to ignore geofence alerts.

**No auth.** `robots.txt` disallows `/admin/` and the page sends `noindex`, but
that is obscurity, not access control. Put real auth in front of this before it
carries live telemetry or real customer names.

## Design system

Lifted from adventourage.com so this reads as the same company:

- **Type** — Bebas Neue (display), Oswald (UI/nav/buttons), Asap Condensed (body)
- **Color** — sage `#5C847C`, amber `#FFB033`, cream `#FFF4D8`, sand `#CCC399`,
  rust `#C0553C`, ink `#33373D`
- **Art** — no photography available, so machines get a generated retro
  sunburst in the logo's motif. The foreground varies by category (ridgelines
  + dust trail for UTV/ATV, snowfall for sleds, wave crests for jet skis) and
  the palette rotates per machine, so a grid of cards doesn't read as one
  repeated shape. Swap `artSVG()` for `<img>` when real photos exist.

Tokens live at the top of `styles.css`. Layout is mobile-first with a sticky
bottom action bar through checkout.

---

## Open items still owed (PRD §7)

- Cancellation windows on `#/policy` are placeholders — needs a real decision.
- Waiver copy is representative, not lawyer-reviewed.
- Field names need to be agreed with the fleet-side cofounder before the
  backend build starts.
