# Operations

Deploying, secrets, scheduled work, and onboarding an operator.

The rule underneath all of it: **nothing about this backend exists only in the
Supabase dashboard.** Schema, policies, functions and project settings are all
files in this repo, applied by CI. The prototype's security boundary lived
outside version control, which is why it could not be reviewed and could not be
rebuilt.

---

## Deploying the database

```bash
supabase link --project-ref <ref>
supabase db push            # applies supabase/migrations/*.sql in order
supabase functions deploy   # all five Edge Functions
```

CI runs the same migrations against a throwaway Postgres on every push, twice —
once with the seed applied and once from scratch — so a migration that depends
on leftover state fails before it reaches a project.

If you ever find yourself about to change something in the dashboard: write a
migration instead. `0011_rls.sql` and `0013_service_api.sql` both end in a
self-check that raises if the privilege model has drifted, so a dashboard-only
change will be noticed the next time CI runs — but it will already have been
live for however long.

### Local development

Docker is not required. Any Postgres 15 with `btree_gist` and `pgcrypto` works:

```bash
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGDATABASE=powersports
npm run db:setup
npm test
```

`supabase/local/00_platform_shim.sql` supplies the `auth` schema, the
`anon` / `authenticated` / `service_role` roles and `auth.uid()` — the parts
Supabase provides that a bare Postgres does not. It is **never** applied to a
Supabase project. If it and Supabase ever disagree, the shim is the bug.

---

## Secrets

| Name | Where | What it does |
|---|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | Edge Functions, operator app server env | Bypasses RLS. Never in a client bundle; CI greps `apps/site/` for it. |
| `STRIPE_SECRET_KEY` | Edge Functions, operator app | Platform key. Connected-account calls use the `Stripe-Account` header. |
| `STRIPE_PUBLISHABLE_KEY` | Edge Functions | Returned to the browser with the client secret. |
| `STRIPE_WEBHOOK_SECRET` | Edge Functions | Signature verification. This endpoint confirms bookings; it is verified, not trusted. |
| `CRON_SECRET` | Edge Functions, scheduler | Shared secret for `run-jobs` and `send-notifications`. |
| `RESEND_API_KEY`, `NOTIFY_FROM_EMAIL` | Edge Functions | Transactional mail. If unset, notifications are marked **failed** with that reason — never marked sent. |

```bash
supabase secrets set STRIPE_SECRET_KEY=sk_live_… STRIPE_WEBHOOK_SECRET=whsec_… CRON_SECRET=$(openssl rand -hex 32)
```

The publishable key in `apps/site/core/config.js` is *meant* to be public. It
ships in a script tag on operators' websites. RLS is the boundary, and
`tests/security.test.mjs` connects as that exact role and proves what it can
reach.

---

## Scheduled work

Two jobs. Both are plain SQL functions, so they can be driven by whatever
scheduler the platform has.

| Job | Frequency | What happens if it stops |
|---|---|---|
| `run_expiry_job()` | every minute | Unpaid bookings keep holding machines past their expiry. Nothing is corrupted, but inventory silently disappears. **Watch this one.** |
| `run_notification_maintenance()` | every 5 minutes | Mail claimed by a worker that then died stays stuck in `sending` instead of being requeued. |
| `send-notifications` | every minute | The outbox stops draining. Bookings still work; customers stop hearing about them. |

On Supabase, `0012_jobs.sql` schedules the first two with `pg_cron` if the
extension is available, and prints a notice if not. Elsewhere, hit the
endpoints:

```bash
curl -X POST -H "x-cron-secret: $CRON_SECRET" https://<ref>.functions.supabase.co/run-jobs
curl -X POST -H "x-cron-secret: $CRON_SECRET" https://<ref>.functions.supabase.co/send-notifications
```

Both are idempotent and safe to run concurrently with themselves: expiry takes
row locks with `SKIP LOCKED`, and the outbox claim does the same.

---

## Stripe

Direct charges on each operator's own connected account. Set up per tenant:

1. The operator completes Stripe Connect onboarding.
2. Record the result:
   ```sql
   update tenants
   set stripe_account_id = 'acct_…', stripe_charges_enabled = true
   where slug = 'their-slug';
   ```

Until `stripe_charges_enabled` is true, `create-booking` returns
`warning: payments_not_configured` and the checkout says so plainly — the
machines are held and the shop takes payment another way. It does not show a
card form that cannot work.

**Webhook**: point Stripe at `https://<ref>.functions.supabase.co/stripe-webhook`
and subscribe to `payment_intent.succeeded`, `payment_intent.payment_failed`,
`charge.refunded`. Deploy that function with `--no-verify-jwt`; Stripe does not
carry a Supabase JWT and the signature check is the authentication.

Refunds made in the Stripe dashboard rather than in the operator app still land
in our ledger, via `charge.refunded`.

---

## Onboarding an operator

Operator #2 is an `INSERT`, not a deploy. In order:

1. **Tenant row** — slug, name, IANA timezone, brand tokens, contact, tax bps,
   discount threshold and bps, hold minutes, turnaround slots, and
   `allowed_origins` for wherever they will embed the widget. Leaving
   `allowed_origins` empty means *any* origin may embed it, which is only sane
   in development.
2. **Location(s)** — at least one, even for a single-yard operator.
3. **Staff** — create their Supabase auth users, then a `staff_memberships` row
   each. Roles: `owner` > `manager` > `staff`. Counter hands are `staff`; rate
   changes, fleet state and damage captures need `manager`.
4. **Machines** — per-tenant codes, category, seats, rates in cents, deposits.
5. **Season windows** — recurring month/day pairs. Wrapping the year end is
   handled, so `Dec 1 – Mar 31` is valid.
6. **Add-ons** — with a pricing basis (`per_trip`, `per_day`, `per_rider_day`).
7. **Waiver document** — insert and set `published_at`. It becomes immutable at
   that moment; changing the text means a new version row.
8. **Stripe Connect** — as above.
9. **The widget** — two lines on their site:
   ```html
   <div id="booking-widget"></div>
   <script src="https://…/embed/embed.js" data-tenant="their-slug" defer></script>
   ```

`supabase/seed/seed.sql` does all of this for one tenant and is the working
reference. It drives the real write functions rather than `INSERT`ing past
them, so if it runs, the state machine works.

---

## When something looks wrong

**"A machine is showing as booked and shouldn't be."**

```sql
select o.kind, o.span, b.code, b.status, o.note
from machine_occupancy o
left join booking_items bi on bi.id = o.booking_item_id
left join bookings b on b.id = bi.booking_id
where o.machine_id = '…';
```

Occupancy is the whole truth. If a row is there, something put it there —
a booking, a block, or a turnaround buffer, and `kind` says which.

**"A customer says they paid and it isn't confirmed."**

```sql
select * from payment_events where booking_id = '…' order by occurred_at;
select * from booking_events where booking_id = '…' order by at;
```

If money arrived and the status did not move, the webhook did not land. Check
Stripe's webhook delivery log; the handler is idempotent, so redelivering is
safe. If the hold had already expired, look for a `refund_failed` event — the
webhook refunds an orphaned payment and records the failure if it cannot.

**"Did the confirmation email go out?"**

```sql
select template, state, attempts, last_error, sent_at
from notifications where booking_id = '…';
```

`sent` means a provider accepted it. Anything else means it did not go, and the
operator app shows exactly this rather than a reassuring tick.

**Never fix data with an `UPDATE`.** The state-machine trigger will refuse an
illegal transition, and the ledger is append-only for a reason. Use the `svc_*`
functions; they leave an audit trail naming who did it.
