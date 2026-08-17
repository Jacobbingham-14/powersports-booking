-- ============================================================
-- 0004 — CUSTOMERS, BOOKINGS, ITEMS, RIDERS, AUDIT
--
-- A booking is an ORDER HEADER. A family renting three machines is
-- ONE booking, one checkout, one payment, one confirmation, one
-- waiver flow — and three booking_items. The prototype's
-- one-machine-per-booking shape made that family into three
-- unrelated reservations with three codes and three emails.
--
-- The header carries money and status. The items carry inventory.
-- Occupancy (0005) is derived from the items.
-- ============================================================

create table customers (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants (id) on delete cascade,

  -- Optional link to an auth user. Customers can book without an
  -- account; signing in later attaches them so "my bookings" works
  -- from a different device.
  auth_user_id  uuid references auth.users (id) on delete set null,

  full_name     text not null,
  email         text not null,
  phone         text,                        -- E.164
  notes         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- Per-tenant identity, never global. One operator must not be able
-- to learn that a customer also rents from a competitor on this
-- platform — not by lookup, not by a unique-violation side channel.
create unique index customers_tenant_email_key on customers (tenant_id, lower(email));
create unique index customers_tenant_phone_key on customers (tenant_id, phone)
  where phone is not null;
create index on customers (auth_user_id) where auth_user_id is not null;

comment on table customers is
  'Scoped to one tenant by construction. Cross-tenant identity is deliberately impossible to observe.';

create trigger customers_touch before update on customers
  for each row execute function app.touch_updated_at();

-- ── bookings ─────────────────────────────────────────────────

create table bookings (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants (id) on delete cascade,
  code          text not null,
  customer_id   uuid not null references customers (id) on delete restrict,

  status        booking_status not null default 'draft',
  source        text not null default 'web'
                  check (source in ('web', 'widget', 'operator')),

  -- Denormalised envelope of the items, maintained by trigger in
  -- 0005. Present so the Today board is one indexed read instead of
  -- a join-and-aggregate on every page load.
  start_date    date,
  end_date      date,
  rider_count   smallint not null default 1 check (rider_count between 1 and 60),

  currency      char(3) not null default 'USD',
  rental_cents        integer not null default 0 check (rental_cents >= 0),
  addons_cents        integer not null default 0 check (addons_cents >= 0),
  damage_waiver_cents integer not null default 0 check (damage_waiver_cents >= 0),
  discount_cents      integer not null default 0 check (discount_cents >= 0),
  tax_cents           integer not null default 0 check (tax_cents >= 0),
  total_cents         integer not null default 0 check (total_cents >= 0),
  deposit_cents       integer not null default 0 check (deposit_cents >= 0),

  -- Materialised from payment_events by trigger (0006). The ledger
  -- stays the truth; these exist so a counter screen is fast. A test
  -- asserts they never diverge.
  paid_cents      integer not null default 0,
  refunded_cents  integer not null default 0,
  deposit_held_cents integer not null default 0,

  -- pending_payment only. The expiry job releases anything past it,
  -- so an abandoned checkout cannot sit on a machine all weekend.
  hold_expires_at timestamptz,

  stripe_payment_intent_id text,
  stripe_deposit_intent_id text,

  -- A double-tapped Confirm button must produce one booking, not
  -- two held machines and one angry customer.
  idempotency_key text,

  customer_note text,
  staff_note    text,
  created_by_staff uuid references staff_memberships (id) on delete set null,

  confirmed_at  timestamptz,
  checked_out_at timestamptz,
  returned_at   timestamptz,
  closed_at     timestamptz,
  cancelled_at  timestamptz,
  cancellation_reason text,

  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  unique (tenant_id, code),
  constraint booking_dates_ordered check (end_date is null or start_date is null or end_date >= start_date),
  constraint hold_only_when_pending check (
    hold_expires_at is null or status = 'pending_payment'
  )
);

comment on column bookings.paid_cents is
  'Materialised from the payment_events ledger by trigger. Never written directly.';
comment on column bookings.hold_expires_at is
  'Set on entry to pending_payment, cleared on every exit. An unpaid booking may not hold inventory indefinitely.';

create unique index bookings_idempotency_key
  on bookings (tenant_id, idempotency_key) where idempotency_key is not null;

create index on bookings (tenant_id, start_date);
create index on bookings (tenant_id, status);
create index on bookings (customer_id);
create index on bookings (hold_expires_at) where status = 'pending_payment';
create index on bookings (stripe_payment_intent_id) where stripe_payment_intent_id is not null;

create trigger bookings_touch before update on bookings
  for each row execute function app.touch_updated_at();

-- ── booking items ────────────────────────────────────────────
-- One row per machine per booking. This is the inventory grain.

create table booking_items (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (id) on delete cascade,
  booking_id   uuid not null references bookings (id) on delete cascade,
  machine_id   uuid not null references machines (id) on delete restrict,

  start_date   date not null,
  start_slot   rental_slot not null default 'full_day',
  end_date     date not null,
  end_slot     rental_slot not null default 'full_day',

  -- The canonical occupancy of this line, in half-slot ordinals.
  -- Generated, so it can never disagree with the dates above.
  span         int8range not null generated always as
                 (app.occupancy_span(start_date, start_slot, end_date, end_slot)) stored,

  -- Price frozen at booking time. Re-pricing a past booking because
  -- the operator raised rates is a bug, not a feature.
  day_rate_cents      integer not null check (day_rate_cents >= 0),
  rental_days         integer not null check (rental_days > 0),
  line_rental_cents   integer not null check (line_rental_cents >= 0),
  damage_waiver_cents integer not null default 0 check (damage_waiver_cents >= 0),
  deposit_cents       integer not null default 0 check (deposit_cents >= 0),

  created_at   timestamptz not null default now(),

  constraint item_dates_ordered check (end_date >= start_date),
  constraint item_slot_sane check (
    -- A same-day half-day rental must not run pm → am.
    start_date < end_date
    or not (start_slot = 'pm' and end_slot = 'am')
  ),
  -- One machine cannot appear twice on the same booking; add a
  -- second unit instead of double-listing the first.
  unique (booking_id, machine_id)
);

create index on booking_items (machine_id, start_date);
create index on booking_items (booking_id);
create index on booking_items (tenant_id, start_date);

comment on column booking_items.span is
  'Generated from the dates and slots. machine_occupancy (0005) mirrors this under the exclusion constraint that makes double-booking impossible.';

-- ── booking add-ons ──────────────────────────────────────────
-- Priced lines, not references: if the operator changes the price of
-- helmets tomorrow, this booking still says what was charged.

create table booking_addons (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants (id) on delete cascade,
  booking_id    uuid not null references bookings (id) on delete cascade,
  addon_id      uuid references addons (id) on delete set null,
  key           text not null,
  label         text not null,
  basis         addon_basis not null,
  unit_cents    integer not null check (unit_cents >= 0),
  quantity      integer not null default 1 check (quantity > 0),
  amount_cents  integer not null check (amount_cents >= 0),
  unique (booking_id, key)
);

create index on booking_addons (booking_id);

-- ── riders ───────────────────────────────────────────────────
-- Name + DOB. Age minimums are per category and per tenant
-- (tenants.min_operator_age), checked at booking and again at
-- check-in by a human.

create table riders (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants (id) on delete cascade,
  booking_id    uuid not null references bookings (id) on delete cascade,
  full_name     text not null,
  date_of_birth date not null,
  is_primary    boolean not null default false,
  created_at    timestamptz not null default now()
);

create index on riders (booking_id);
create unique index riders_one_primary on riders (booking_id) where is_primary;

create or replace function app.age_on(p_dob date, p_on date)
returns integer
language sql immutable strict parallel safe
set search_path = ''
as $$ select extract(year from age(p_on, p_dob))::int $$;

-- ── audit ────────────────────────────────────────────────────
-- Every transition, every operator action, every automated
-- expiry. Append-only: no update or delete policy is ever written
-- for this table, and the write functions only insert.

create table booking_events (
  id            bigint primary key generated always as identity,
  tenant_id     uuid not null references tenants (id) on delete cascade,
  booking_id    uuid not null references bookings (id) on delete cascade,
  at            timestamptz not null default now(),
  kind          text not null,
  from_status   booking_status,
  to_status     booking_status,
  actor_kind    text not null default 'system'
                  check (actor_kind in ('customer', 'staff', 'system')),
  actor_staff_id uuid references staff_memberships (id) on delete set null,
  actor_user_id  uuid,
  detail        jsonb not null default '{}'::jsonb
);

create index on booking_events (booking_id, at desc);
create index on booking_events (tenant_id, at desc);

comment on table booking_events is
  'Append-only audit trail. Every state change and every money movement writes a row here naming who did it.';

create or replace function app.log_event(
  p_booking uuid,
  p_kind text,
  p_from booking_status default null,
  p_to booking_status default null,
  p_actor_kind text default 'system',
  p_staff uuid default null,
  p_detail jsonb default '{}'::jsonb
) returns void
language plpgsql
set search_path = ''
as $$
declare v_tenant uuid;
begin
  select tenant_id into v_tenant from public.bookings where id = p_booking;
  insert into public.booking_events
    (tenant_id, booking_id, kind, from_status, to_status, actor_kind, actor_staff_id, actor_user_id, detail)
  values
    (v_tenant, p_booking, p_kind, p_from, p_to, p_actor_kind, p_staff, auth.uid(), p_detail);
end $$;

-- ── the state machine ────────────────────────────────────────
--
--   draft → pending_payment → confirmed → checked_out → returned → closed
--                    ↓             ↓            ↓
--                cancelled     cancelled    (no exit but returned)
--                                 ↓
--                              no_show
--
-- Encoded as data so it can be read, tested and shown in docs
-- without reading plpgsql.

create table booking_transitions (
  from_status booking_status not null,
  to_status   booking_status not null,
  note        text,
  primary key (from_status, to_status)
);

insert into booking_transitions (from_status, to_status, note) values
  ('draft',           'pending_payment', 'customer submitted checkout; inventory is now held'),
  ('draft',           'cancelled',       'abandoned before it ever held anything'),
  ('pending_payment', 'confirmed',       'payment intent succeeded'),
  ('pending_payment', 'cancelled',       'customer cancelled, payment failed, or the hold expired'),
  ('confirmed',       'checked_out',     'machines handed over at the counter'),
  ('confirmed',       'cancelled',       'cancelled inside or outside the policy window'),
  ('confirmed',       'no_show',         'never turned up'),
  ('checked_out',     'returned',        'machines are back'),
  ('returned',        'closed',          'deposit released or captured; nothing outstanding'),
  -- Operator-created bookings can be written straight to confirmed
  -- (paid at the counter, invoiced, comped).
  ('draft',           'confirmed',       'operator-created booking, payment handled off-platform');

create or replace function app.assert_transition(p_from booking_status, p_to booking_status)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_from = p_to then
    return;
  end if;
  if not exists (
    select 1 from public.booking_transitions
    where from_status = p_from and to_status = p_to
  ) then
    raise exception 'illegal booking transition % → %', p_from, p_to
      using errcode = 'check_violation', hint = 'see table booking_transitions';
  end if;
end $$;

-- Belt and braces: even a direct UPDATE by service_role cannot skip
-- the state machine. The write functions are still the only
-- supported path, but this makes a mistaken one-off UPDATE fail loud
-- instead of silently corrupting the lifecycle.
create or replace function app.bookings_status_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status is distinct from old.status then
    perform app.assert_transition(old.status, new.status);
  end if;
  if new.status <> 'pending_payment' then
    new.hold_expires_at := null;
  end if;
  return new;
end $$;

create trigger bookings_status_guard
  before update of status on bookings
  for each row execute function app.bookings_status_guard();

-- A booking may only be BORN in a state that makes sense: assembled
-- (draft), awaiting the customer's card (pending_payment), or taken
-- at the counter (confirmed). Nothing may spring into existence
-- already checked out or already cancelled.
create or replace function app.bookings_insert_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status not in ('draft', 'pending_payment', 'confirmed') then
    raise exception 'a booking cannot be created in status %', new.status
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger bookings_insert_guard
  before insert on bookings
  for each row execute function app.bookings_insert_guard();
