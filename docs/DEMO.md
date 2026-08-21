# Demoing this

Two ways, depending on how much you want to show.

| | Setup | Shows | Doesn't show |
|---|---|---|---|
| **A. Local** | ~2 min, no accounts | Everything: customer site, embed widget, **and the operator app** — real bookings, real RLS, every refusal | Stripe, email |
| **B. Supabase project** | ~15 min, free tier | All of it, plus real payments and mail | — |

A is enough for almost any demo. Do B when you need to take a card or
send an email in front of somebody.

---

## A. Local — no cloud, no keys, no Docker

Needs Node 20+ and Postgres 15. Nothing else.

```bash
npm install
npm run db:setup
npm run dev            # customer site  → http://localhost:8080
npm run operator:dev   # counter app    → http://localhost:3000
```

Three surfaces:

| | |
|---|---|
| **http://localhost:8080** | the customer booking site |
| **http://localhost:8080/demo/adventourage.html** | the widget, embedded in a partner's site with deliberately awful styles, to show the Shadow DOM isolation holding |
| **http://localhost:3000** | the operator app |

**Signing in to the counter app:** the login screen lists the three seeded
staff as one-click buttons — Owner, Manager, Counter. Or type
`counter@adventourage.test` with the password `seed-password`. Those buttons
appear only when the app points at the local dev backend; against a real
project the screen is just email and password.

Sign in as **Counter** for the normal flow, and as **Manager** to see the
role gates open up (rates, fleet state, capturing a deposit for damage).

**Switching between the three:** there is a small `Dev · Customer · Widget ·
Counter` control in the bottom-right corner of every surface. Locally it
appears by itself. On a deployment it stays hidden unless you turn it on — see
below.

`npm run dev` starts a static file server for `apps/site` plus
`scripts/dev-backend.mjs`, which stands in for PostgREST, Supabase Auth and
the Edge Functions against your local database. `apps/operator/.env.local`
points the counter app at the same thing:

```
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321
NEXT_PUBLIC_SUPABASE_ANON_KEY=dev-backend
SUPABASE_SERVICE_ROLE_KEY=dev-service-role-key
OPERATOR_TENANT_SLUG=adventourage
```

The dev backend does **no business logic**. Reads go to the same `catalog_*`
and `op_*` views; writes go to the same `svc_*` functions. Pricing,
availability, the exclusion constraint, the waiver rule and the state machine
are all really running — and **RLS is enforced**: every request is identified
and a signed-in user's queries run under `set local role authenticated` with
their claims in `request.jwt.claims`, exactly as PostgREST does. So the
operator app really is reading through the policies in migration 0011.

It is still a convenience, not evidence. `tests/security.test.mjs` is what
speaks to the security boundary, and it is worth saying so if anyone technical
asks.

There is no Stripe locally, so checkout finishes on the same honest path a
tenant without a connected account gets in production: *"Held for you —
ADV-XXXXXX. Online payment is not switched on for this operator yet."* The
booking is real, the machines are really held, and the hold really expires.
There is no mail either, so notifications sit in the outbox as `queued` — and
the booking's Email panel says exactly that rather than claiming a send.

### Putting the switcher on a deployed demo

The control is **opt-in off localhost**, because an operator's real customers
must never be offered a link to the counter app. For a demo deployment, ask
for it explicitly.

Booking site — `apps/site/core/config.js`:

```js
window.SITE_CONFIG = {
  url: 'https://<ref>.supabase.co',
  key: '<publishable key>',
  tenant: 'adventourage',
  demo: {
    enabled: true,
    operator: 'https://counter.yourdomain.com'
  }
};
```

Counter app — environment:

```
NEXT_PUBLIC_DEMO_SWITCHER=true
NEXT_PUBLIC_DEMO_SITE_URL=https://book.yourdomain.com
```

The booking site defaults to whatever origin serves it, so `site` is usually
unnecessary. Without an `operator` URL the Counter link is omitted rather than
left pointing at a localhost that is not there.

Off a developer machine the label reads **Demo** instead of **Dev**, so a
screenshot never leaves any doubt which it is.

`tests/view-switcher.test.mjs` loads the shipped file and asserts the default
on a real hostname is *hidden* — that guard is the point, so it is tested
rather than trusted.

---

## B. A real Supabase project

Everything runs locally already. Do this when the demo needs a card actually
charged or an email actually delivered — or when you want it on a URL somebody
else can open.

### 1. Create the project

supabase.com → new project (free tier is fine). Then collect four things from
Project Settings:

- **Project URL** — `https://<ref>.supabase.co`
- **Publishable / anon key** — API settings
- **Service role key** — API settings, keep it off screen
- **Connection string** — Database → URI, the **session pooler** on port 5432
  (the transaction pooler cannot run migrations)

### 2. Apply the schema

```bash
export DATABASE_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres'
npm run db:push
npm run db:seed-remote
```

`db:push` applies `supabase/migrations/*.sql` in order and never drops
anything. `db.sh reset` refuses to run against a non-local host, so you cannot
fat-finger a live database.

The seed creates one operator, two locations, 34 machines with season windows,
staff in all three roles, and bookings in every status — dated relative to
today, so the Today board is never empty whenever you demo.

### 3. Point the customer site at it

Edit `apps/site/core/config.js`:

```js
window.SITE_CONFIG = {
  url: 'https://<ref>.supabase.co',
  key: '<publishable key>',
  tenant: 'adventourage'
};
```

Filling in a real URL automatically disables the local dev fallback.

Then allow your demo origin to embed the widget:

```sql
update tenants
set allowed_origins = array['http://localhost:8080']
where slug = 'adventourage';
```

### 4. Run the operator app

```bash
cd apps/operator
cp .env.example .env.local     # fill in URL, anon key, service role key
npm install && npm run dev
```

**http://localhost:3000** → sign in with:

| Email | Password | Role |
|---|---|---|
| `owner@adventourage.test` | `seed-password` | owner |
| `manager@adventourage.test` | `seed-password` | manager |
| `counter@adventourage.test` | `seed-password` | staff |

Those are `.test` addresses on purpose — no mail can ever reach them, and no
real inbox can be surprised by a seeded account. It also means the emailed-code
sign-in will not work for them; use the password. **Change or delete these
before the project is anything but a demo.**

### 5. Optional: Edge Functions

Only needed for real payments and email. The site works without them apart from
completing a card payment.

```bash
supabase link --project-ref <ref>
supabase functions deploy
supabase secrets set \
  STRIPE_SECRET_KEY=sk_test_… \
  STRIPE_PUBLISHABLE_KEY=pk_test_… \
  STRIPE_WEBHOOK_SECRET=whsec_… \
  CRON_SECRET=$(openssl rand -hex 32)
```

### 6. Optional: Stripe, in test mode

Skip this unless taking a card is part of the story — the *"held for you, call
to pay"* path demos perfectly well and is a real product state.

If you do want it: Stripe dashboard → Connect → create a **test** connected
account and complete the onboarding stub, then

```sql
update tenants
set stripe_account_id = 'acct_…', stripe_charges_enabled = true
where slug = 'adventourage';
```

Card `4242 4242 4242 4242`, any future expiry, any CVC. Point a webhook at
`https://<ref>.functions.supabase.co/stripe-webhook` for
`payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`.

Until the webhook lands, a paid booking stays `pending_payment` — which is
correct, and worth knowing before you demo it rather than during.

---

## A walkthrough that tells the story

About six minutes. The order matters: each step sets up the next.

### 1. It's a real fleet (30s)

Home page. 33 machines, live counts by category. Change the dates — the counts
move.

Say: *availability is derived from bookings, blocks, machine state and season.
There is no availability table, and a test asserts no table with that name
exists.*

### 2. Snowmobiles in July (30s)

Filter to snowmobiles on a summer date. They're all in "Already booked".

Say: *season windows are recurring month/day ranges per category, and they wrap
the year end, so December-to-March is one window and nobody has to remember to
add next year's rows.*

### 3. The honest edge (45s)

Set the dates ten months out. Everything moves into **"Beyond our booking
window — call us."**

Say: *the server clamps how far ahead it will answer. Outside that window we
don't know, so we say we don't know. The easy bug is rendering unknown as
either open or booked, and both are lies. The site and the widget share one
function for this, so they can't disagree.*

### 4. A family takes three machines (2 min)

Add three machines to the trip. Open checkout.

One booking, one waiver, one payment, one code. Walk the four steps and stop on
the waiver:

- scroll to the bottom → the checkbox unlocks
- tick it → **Continue is still disabled**
- sign → now it's enabled

Say: *those three gates are UX. The rule is in the database —
`create_booking` refuses a web booking with no signature, and check-in refuses
to release a machine without one. And the agreement text comes from the
database, versioned and immutable once published with a stored hash, so we can
reproduce exactly what somebody signed, years later.*

Finish the booking. Note the code.

### 5. The machine is gone (30s)

Go back to browse on those dates. That machine is no longer offered.

If you want the sharpest moment: open a second browser window **before** step
4, get both to the same machine and dates, and complete both. One gets the
booking; the other gets *"Someone just booked one of those machines. Nothing
has been charged."*

Say: *that's a Postgres exclusion constraint, not application code. Two
customers pressing Confirm in the same millisecond can't both win, and the test
suite forces that interleaving rather than hoping for it.*

### 6. The counter (2 min)

Use the corner switcher to jump to **Counter**, then **Today**. Pickups, returns, anything overdue, and per booking:
paid or owing, waiver signed or not, deposit held.

Open the booking you just made. Then, to show the same constraint from the
other side, go to **Fleet**, find that machine, and try to block it for
maintenance over those dates:

> *A live booking sits on those dates. Move or cancel it first.*

Say: *one table, one constraint. A booking racing a maintenance block is the
same overlap test as two bookings racing each other. There's no second code
path to forget.*

Then **Calendar** for the machine × day grid, and **Reports** for
utilisation — with the point that available-days excludes days a machine was in
the shop or out of season, so a well-maintained fleet doesn't read as an
underperforming one.

### 7. The map (1 min)

The Today board has one, showing the machines that are actually out. Run the
simulator in another terminal and the dots move:

```bash
node scripts/simulate-telemetry.mjs
```

Leave it a minute and something will wander outside the permit area: the marker
turns red, an **Outside the boundary** panel appears with the customer's name
and a call button, and the alert is tagged `Simulated`.

Say: *no trackers are fitted yet, and the screen says so in a banner. Every
position and every alert carries where it came from — `device` or `simulator` —
declared at ingest and kept all the way to the screen. The prototype had a
beautiful map of machines that did not exist, and an ops screen that raises
imaginary alerts teaches people to ignore real ones. When hardware arrives it
points at the same ingest function the simulator uses; nothing else changes.*

### 8. If they ask what isn't finished

Be straight about it, it lands better than hedging:

- The cancellation percentages, the platform fee, pay-in-full vs deposit split,
  per-party vs per-rider waivers, and whether to sell a damage waiver at all
  are **open business decisions**. All five are tenant config with placeholder
  defaults and `TODO(decision:*)` markers — grep the tag. The *maths* around
  them is real and tested.
- No GPS, telemetry, geofencing, dynamic pricing, CRM or SMS, and no stub UIs
  pretending otherwise.
- Email is queued in an outbox and a worker sends it. No screen says "sent"
  unless a row says `sent`.

---

## Resetting between demos

Local:

```bash
npm run db:setup     # drops, rebuilds, reseeds
```

Supabase: re-run `npm run db:seed-remote`. It skips if bookings already exist,
so to get a clean slate first:

```sql
truncate bookings, customers restart identity cascade;
delete from machine_occupancy;
```

Then reseed. Dates are relative to today, so a project seeded last month still
demos correctly today.

---

## Things that will bite you on stage

- **A booking made more than 20 minutes ago and never paid is gone.** That's
  the hold expiring, working correctly. Make bookings during the demo, not
  before it.
- **Availability is cached in the page.** After booking in one tab, the other
  tab needs a reload — the site refreshes availability after its own checkout,
  not after someone else's.
- **`.test` staff emails cannot receive a code.** Use the password. The dev
  backend refuses the code flow outright and says why.
- **The dev backend is a convenience, not evidence.** It runs the real SQL and
  really enforces RLS, but it is not PostgREST and not GoTrue. For claims about
  the security model, use `npm test`.
- **The corner switcher and the one-click logins are dev-only** and disappear
  against a real project. If you are screen-sharing a real deployment and
  wondering where they went, that is why.
