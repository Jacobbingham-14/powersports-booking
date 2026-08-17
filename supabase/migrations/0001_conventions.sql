-- ============================================================
-- 0001 — CONVENTIONS
--
-- The rules every later migration is built on. Getting these wrong
-- is most of the pain in a rental system, so they are encoded as
-- types and functions rather than left to application discipline.
--
--   * Money is INTEGER CENTS plus a currency code. $549.00 -> 54900.
--     Dollars exist only at the moment of display. No numeric, no
--     float, ever.
--
--   * A rental occupies calendar DATES and named SLOTS in the
--     TENANT'S timezone. Duration is never computed by subtracting
--     two instants: a 2-day rental is 2 calendar days across a DST
--     change, a leap second, or a customer in another country.
--
--   * Event times (signed_at, captured_at, created_at) are
--     TIMESTAMPTZ, because those are true instants.
--
--   * The browser clock is never trusted for a business date.
--     app.tenant_today() is the only source of "today".
--
-- Two schemas:
--   public — the API surface. PostgREST exposes it, so everything
--            in here is deliberately callable by somebody.
--   app    — internals. Not in PostgREST's exposed schemas and
--            revoked from anon/authenticated, so a helper cannot be
--            reached over HTTP even if a policy is later wrong.
-- ============================================================

create schema if not exists app;

comment on schema app is
  'Internal helpers and invariants. Never exposed via PostgREST; never granted to anon or authenticated.';

create extension if not exists btree_gist with schema extensions;
create extension if not exists pgcrypto   with schema extensions;

-- ── enums ────────────────────────────────────────────────────

create type machine_category as enum ('utv', 'atv', 'snowmobile', 'jetski');

-- Physical state, set by the operator. "rented" is deliberately
-- absent: it is a consequence of a booking, and letting two systems
-- assert the same fact guarantees they will disagree.
create type machine_state as enum ('in_service', 'maintenance', 'offline', 'retired');

create type staff_role as enum ('owner', 'manager', 'staff');

-- The booking lifecycle. Transitions are enforced by
-- app.assert_transition(); nothing else may write bookings.status.
create type booking_status as enum (
  'draft',            -- being assembled, holds nothing
  'pending_payment',  -- holds inventory, expires
  'confirmed',        -- paid
  'checked_out',      -- machines are with the customer
  'returned',         -- machines are back, money may still be open
  'closed',           -- deposit released/captured, nothing outstanding
  'cancelled',
  'no_show'
);

-- Slot-capable from day one. v1 sells full_day only; am/pm need no
-- migration, only a tenant flag and UI.
create type rental_slot as enum ('full_day', 'am', 'pm');

-- Everything that can close a machine-slot, in ONE mechanism.
-- 'booking' rows are machine-written from booking_items; the other
-- kinds are operator-created blocks.
create type occupancy_kind as enum (
  'booking', 'maintenance', 'seasonal', 'weather', 'turnaround', 'other'
);

create type addon_basis as enum ('per_trip', 'per_day', 'per_rider_day');

create type payment_event_kind as enum (
  'authorize', 'capture', 'void', 'charge', 'refund', 'fee', 'payout_note'
);

create type notification_state as enum ('queued', 'sending', 'sent', 'failed', 'cancelled');

create type inspection_phase as enum ('checkout', 'return');

-- ── slot arithmetic ──────────────────────────────────────────
--
-- Occupancy is stored as an int8range of HALF-SLOT ordinals:
--
--     ordinal = (date - 1970-01-01) * 2 + (0 for am, 1 for pm)
--
-- One integer range therefore expresses "Aug 14 morning through
-- Aug 16 evening" in a single row, and — this is the point —
-- full_day, am and pm all live on the same number line, so a
-- full-day booking and an am block on the same date OVERLAP as
-- ranges. A single GiST exclusion constraint then rules out every
-- conflict: booking vs booking, booking vs block, block vs block,
-- half-day vs full-day. There is no second code path to forget.

create or replace function app.day_index(d date)
returns bigint
language sql immutable strict parallel safe
set search_path = ''
as $$ select (d - date '1970-01-01')::bigint $$;

comment on function app.day_index(date) is
  'Days since the unix epoch. Pure date arithmetic — no instants, no timezone.';

create or replace function app.occupancy_span(
  p_start_date date,
  p_start_slot rental_slot,
  p_end_date   date,
  p_end_slot   rental_slot
) returns int8range
language sql immutable strict parallel safe
set search_path = ''
as $$
  select int8range(
    app.day_index(p_start_date) * 2 + case p_start_slot when 'pm' then 1 else 0 end,
    app.day_index(p_end_date)   * 2 + case p_end_slot   when 'am' then 1 else 2 end,
    '[)'
  )
$$;

comment on function app.occupancy_span(date, rental_slot, date, rental_slot) is
  'Half-open range of half-slot ordinals covered by a rental or block. full_day start = am, full_day end = pm.';

-- Inverse, for reporting and for the availability function's
-- per-day expansion.
create or replace function app.span_days(p_span int8range)
returns table (day date, slot rental_slot)
language sql immutable strict parallel safe
set search_path = ''
as $$
  select
    date '1970-01-01' + (o / 2)::int,
    case when o % 2 = 0 then 'am'::public.rental_slot else 'pm'::public.rental_slot end
  from generate_series(lower(p_span), upper(p_span) - 1) as o
$$;

-- Number of *rental days* a span covers. A half-day counts as a day
-- for the purposes of "which calendar days is this machine out",
-- which is what the utilisation views want.
create or replace function app.span_day_count(p_span int8range)
returns integer
language sql immutable strict parallel safe
set search_path = ''
as $$
  select count(distinct (o / 2))::int
  from generate_series(lower(p_span), upper(p_span) - 1) as o
$$;

-- ── "today", in the tenant's timezone ────────────────────────
--
-- Every business-date decision (is this in the past? has the
-- cancellation window closed? which bookings are on the Today
-- board?) resolves through here. The browser is never asked.

create or replace function app.tenant_today(p_timezone text)
returns date
language sql stable strict parallel safe
set search_path = ''
as $$ select (now() at time zone p_timezone)::date $$;

create or replace function app.tenant_now_local(p_timezone text)
returns timestamp
language sql stable strict parallel safe
set search_path = ''
as $$ select now() at time zone p_timezone $$;

-- The instant a given local date+time occurs in a tenant's timezone.
-- Used to turn "pickup 08:00 on Aug 14" into a real instant for
-- cancellation windows and reminder scheduling.
create or replace function app.tenant_instant(p_timezone text, p_date date, p_time time)
returns timestamptz
language sql stable strict parallel safe
set search_path = ''
as $$ select (p_date + p_time) at time zone p_timezone $$;

-- ── money ────────────────────────────────────────────────────
-- Percentages are basis points so a "half a percent" fee is
-- representable without ever introducing a float.

create or replace function app.apply_bps(p_cents bigint, p_bps integer)
returns bigint
language sql immutable strict parallel safe
set search_path = ''
as $$ select (p_cents * p_bps) / 10000 $$;

comment on function app.apply_bps(bigint, integer) is
  'Integer basis-point maths. Truncates toward zero, deliberately: a discount never rounds up in the customer''s favour by a cent that then fails a total check.';

-- ── booking codes ────────────────────────────────────────────
-- Human-speakable over a phone: no vowels (no accidental words),
-- no 0/O/1/I/L.

create or replace function app.generate_code(p_prefix text)
returns text
language sql volatile
set search_path = ''
as $$
  select upper(p_prefix) || '-' || string_agg(
    substr('23456789BCDFGHJKMNPQRSTVWXYZ',
           1 + floor(random() * 28)::int, 1), '')
  from generate_series(1, 6)
$$;

-- ── updated_at ───────────────────────────────────────────────

create or replace function app.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- ── lock the internals down ──────────────────────────────────
revoke all on schema app from public;
revoke usage on schema app from anon, authenticated;
grant usage on schema app to service_role;
