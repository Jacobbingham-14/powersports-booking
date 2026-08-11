-- ============================================================
-- Powersports rental platform — initial schema
--
-- Conventions are the ones pinned in API-CONTRACT.md §1, because
-- getting them wrong is most of the pain later:
--   * money is INTEGER CENTS, never float. $549.00 -> 54900.
--   * rental days are calendar DATEs in America/Denver. A 2-day
--     rental is 2 calendar days even across a DST change, so
--     duration is never computed by subtracting instants.
--   * event times are TIMESTAMPTZ (true instants).
--   * date ranges are stored as daterange with '[]' inclusive
--     bounds, matching how the booking UI reads to a customer.
--
-- RLS is enabled on every table at the bottom of this file. With
-- no policies that means deny-all, which is the safe default —
-- policies land in 0002_rls.sql. The repo is public and the anon
-- key ships in the client, so RLS is the security boundary.
-- ============================================================

create extension if not exists btree_gist;   -- needed for the no-double-booking constraint

-- ── enums ────────────────────────────────────────────────────
create type machine_category as enum ('utv', 'atv', 'snowmobile', 'jetski');

-- physical state is owned by the operator side. "rented" is
-- deliberately absent: it is a consequence of a booking, and
-- letting two systems assert it guarantees they disagree.
create type machine_state as enum ('in_service', 'maintenance', 'offline', 'retired');

create type booking_status as enum ('pending', 'confirmed', 'cancelled', 'completed', 'no_show');
create type payment_state  as enum ('none', 'authorized', 'paid', 'refunded', 'partial_refund', 'failed');
create type alert_severity as enum ('info', 'warn', 'crit');

-- ── operators ────────────────────────────────────────────────
create table operators (
  id          uuid primary key references auth.users (id) on delete cascade,
  name        text not null,
  email       text not null unique,
  role        text not null default 'staff' check (role in ('owner', 'manager', 'staff')),
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);
comment on table operators is 'Staff logins. Every financial action records operator_id for dispute defence.';

-- ── customers: phone is the identity, no passwords ───────────
create table customers (
  id             uuid primary key default gen_random_uuid(),
  phone          text not null unique,          -- E.164, e.g. +14355550142
  name           text not null,
  email          text,
  phone_verified boolean not null default false,
  notes          text,
  created_at     timestamptz not null default now()
);

-- ── machines: operator-owned records ─────────────────────────
create table machines (
  id             text primary key,              -- operator-minted, e.g. 'VEH-01'
  display_name   text not null,
  brand          text,
  category       machine_category not null,
  seats          smallint not null check (seats between 1 and 12),
  state          machine_state not null default 'in_service',
  day_rate_cents integer not null check (day_rate_cents >= 0),
  half_rate_cents integer check (half_rate_cents >= 0),
  deposit_cents  integer not null default 0 check (deposit_cents >= 0),
  insurance_cents_per_day integer not null default 0,
  engine_hours   numeric(10,1) not null default 0,
  service_interval_hours integer not null default 100,
  specs          jsonb not null default '{}'::jsonb,
  photos         jsonb not null default '[]'::jsonb,
  home_location  text,
  updated_at     timestamptz not null default now()
);
comment on column machines.photos is 'Array of {url, alt, primary}. Exactly one primary.';

-- ── bookings ─────────────────────────────────────────────────
create table bookings (
  id                 uuid primary key default gen_random_uuid(),
  code               text not null unique,       -- customer-facing, e.g. 'ADV-4417'
  customer_id        uuid not null references customers (id) on delete restrict,
  machine_id         text not null references machines (id) on delete restrict,
  starts_on          date not null,
  ends_on            date not null,
  -- '[]' inclusive on BOTH ends: a booking Aug 14-15 occupies both days.
  -- Consequence: the next rental cannot start Aug 15, which is what you
  -- want for a same-machine turnaround, but it is the opposite of the
  -- hotel-style exclusive-end convention. This is open question Q4 in
  -- API-CONTRACT.md — change it here and the constraint follows.
  stay               daterange not null generated always as
                       (daterange(starts_on, ends_on, '[]')) stored,
  rider_count        smallint not null default 1 check (rider_count > 0),
  status             booking_status not null default 'pending',
  payment_status     payment_state not null default 'none',
  subtotal_cents     integer not null default 0,
  discount_cents     integer not null default 0,
  tax_cents          integer not null default 0,
  total_cents        integer not null default 0,
  deposit_hold_cents integer not null default 0,
  currency           char(3) not null default 'USD',
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint ends_after_start check (ends_on >= starts_on)
);

-- The whole point of the availability calendar. Postgres itself
-- refuses two live bookings overlapping on one machine, so a race
-- between two customers clicking Confirm cannot double-book.
-- Cancelled and no-show rows are excluded so they free the dates.
alter table bookings add constraint no_double_booking
  exclude using gist (
    machine_id with =,
    stay with &&
  ) where (status in ('pending', 'confirmed', 'completed'));

create index on bookings (machine_id, starts_on);
create index on bookings (customer_id);
create index on bookings (status);

-- ── maintenance holds: operator blocks the unit off ──────────
create table maintenance_holds (
  id          uuid primary key default gen_random_uuid(),
  machine_id  text not null references machines (id) on delete cascade,
  starts_on   date not null,
  ends_on     date not null,
  reason      text not null default 'scheduled_service',
  created_by  uuid references operators (id),
  created_at  timestamptz not null default now(),
  constraint hold_ends_after_start check (ends_on >= starts_on)
);
create index on maintenance_holds (machine_id, starts_on);
comment on table maintenance_holds is
  'A hold overlapping a confirmed booking is rejected at the API layer with the conflicting bookings listed — never silently cancels a paid reservation.';

-- ── add-ons ──────────────────────────────────────────────────
create table booking_addons (
  id          uuid primary key default gen_random_uuid(),
  booking_id  uuid not null references bookings (id) on delete cascade,
  addon_key   text not null,                    -- delivery | helmets | fuel | guide
  label       text not null,
  unit_cents  integer not null,
  quantity    integer not null default 1,
  amount_cents integer not null
);
create index on booking_addons (booking_id);

-- ── waivers: the audit trail is the point ────────────────────
create table waivers (
  id             uuid primary key default gen_random_uuid(),
  booking_id     uuid not null references bookings (id) on delete restrict,
  customer_id    uuid not null references customers (id) on delete restrict,
  signer_name    text not null,
  document_version text not null,               -- which text they actually agreed to
  signature_url  text,                          -- stored image / PDF in Supabase Storage
  signed_at      timestamptz not null default now(),
  ip_address     inet,
  user_agent     text
);
create index on waivers (booking_id);
comment on table waivers is
  'Append-only in practice: an e-signature is worth little without signer, timestamp, IP, UA and the exact document version. Never update a row here.';

-- ── telemetry from the dongles ───────────────────────────────
create table telemetry_events (
  id           bigserial primary key,
  machine_id   text not null references machines (id) on delete cascade,
  booking_id   uuid references bookings (id) on delete set null,
  recorded_at  timestamptz not null,
  lat          double precision not null,
  lon          double precision not null,
  heading_deg  real,
  speed_mph    real,
  rpm          integer,
  fuel_pct     real,
  oil_pct      real,
  wheel_deg    real,
  lateral_g    real,
  engine_hours numeric(10,1),
  raw          jsonb                             -- whatever else the vendor sends
);
create index on telemetry_events (machine_id, recorded_at desc);
comment on column telemetry_events.raw is
  'Vendor field names are unconfirmed — keep the full frame so nothing is lost before the schema settles.';

-- ── geofences ────────────────────────────────────────────────
create table geofences (
  id          text primary key,
  label       text not null,
  kind        text not null check (kind in ('allowed', 'nowake', 'oob')),
  applies_to  machine_category[] not null default '{}',
  ring        jsonb not null,                   -- GeoJSON Polygon coordinates
  active      boolean not null default true,
  updated_at  timestamptz not null default now()
);
comment on column geofences.applies_to is
  'Per-category. One shared ring flags every jet ski as permanently breached and trains dispatchers to ignore geofence alerts.';

-- ── alerts ───────────────────────────────────────────────────
create table alerts (
  id             uuid primary key default gen_random_uuid(),
  machine_id     text not null references machines (id) on delete cascade,
  booking_id     uuid references bookings (id) on delete set null,
  rule           text not null,                 -- coldRpm | redline | rollover | geofence | nowake | lowfuel | returning
  severity       alert_severity not null,
  message        text not null,
  occurred_at    timestamptz not null default now(),
  acknowledged_at timestamptz,
  acknowledged_by uuid references operators (id)
);
create index on alerts (occurred_at desc);
create index on alerts (machine_id) where acknowledged_at is null;

-- ── pricing rules and turnaround buffers ─────────────────────
create table pricing_rules (
  key         text primary key,                 -- weekendSurge | holiday | earlyBird | lastMinute | multiDay
  label       text not null,
  pct         integer not null,                 -- +20 surge, -10 discount
  enabled     boolean not null default true,
  note        text,
  updated_at  timestamptz not null default now()
);

create table settings (
  key     text primary key,
  value   jsonb not null,
  updated_at timestamptz not null default now()
);
comment on table settings is 'Turnaround buffers (clean/fuel/inspect minutes), tax rate, pickup window.';

-- ── payments: processor-agnostic on purpose ──────────────────
create table payment_events (
  id            uuid primary key default gen_random_uuid(),
  booking_id    uuid not null references bookings (id) on delete restrict,
  kind          text not null check (kind in ('authorize','capture','refund','charge','link_sent','void')),
  amount_cents  integer not null,
  currency      char(3) not null default 'USD',
  processor     text,                           -- filled in once the processor is chosen
  processor_ref text,                           -- their id for this transaction
  operator_id   uuid references operators (id), -- who pressed the button
  created_at    timestamptz not null default now(),
  raw           jsonb
);
create index on payment_events (booking_id, created_at desc);
comment on table payment_events is
  'Append-only ledger. Processor is a column, not an assumption — the adapter fills it in.';

-- ── updated_at maintenance ───────────────────────────────────
create or replace function touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

create trigger machines_touch  before update on machines  for each row execute function touch_updated_at();
create trigger bookings_touch  before update on bookings  for each row execute function touch_updated_at();
create trigger geofences_touch before update on geofences for each row execute function touch_updated_at();

-- ── RLS on everywhere; policies in 0002 ──────────────────────
-- Enabled with no policies = deny all. Safe default while the
-- anon key is public and the policies are still being written.
alter table operators        enable row level security;
alter table customers        enable row level security;
alter table machines         enable row level security;
alter table bookings         enable row level security;
alter table maintenance_holds enable row level security;
alter table booking_addons   enable row level security;
alter table waivers          enable row level security;
alter table telemetry_events enable row level security;
alter table geofences        enable row level security;
alter table alerts           enable row level security;
alter table pricing_rules    enable row level security;
alter table settings         enable row level security;
alter table payment_events   enable row level security;
