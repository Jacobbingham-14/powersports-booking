-- ============================================================
-- 0003 — FLEET, SEASONS, ADD-ONS, WAIVER DOCUMENTS
--
-- Everything the operator owns and the customer browses. Note what
-- is NOT here: no telemetry, no geofences, no GPS, no alert rules,
-- no dynamic pricing table. Those were prototype theatre and are
-- out of scope; leaving schema for them would invite them back.
-- ============================================================

create table machines (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants (id) on delete cascade,
  location_id    uuid not null references locations (id) on delete restrict,

  -- What the operator paints on the side of the machine. Unique per
  -- tenant, not globally: two operators may both run a "UTV-01".
  code           text not null,
  display_name   text not null,
  make           text,
  model          text,
  model_year     smallint,
  category       machine_category not null,
  seats          smallint not null check (seats between 1 and 12),

  -- Operator-set physical state. There is no 'rented' value; that is
  -- derived from machine_occupancy and always will be.
  state          machine_state not null default 'in_service',

  day_rate_cents            integer not null check (day_rate_cents >= 0),
  half_day_rate_cents       integer check (half_day_rate_cents >= 0),
  deposit_cents             integer not null default 0 check (deposit_cents >= 0),
  damage_waiver_cents_per_day integer not null default 0
                              check (damage_waiver_cents_per_day >= 0),

  -- Manual entry in v1. There is no telemetry feed and the UI never
  -- pretends there is.
  engine_hours   numeric(10,1) not null default 0 check (engine_hours >= 0),
  service_interval_hours integer not null default 100 check (service_interval_hours > 0),
  hours_at_last_service  numeric(10,1) not null default 0,

  specs          jsonb not null default '{}'::jsonb,
  photos         jsonb not null default '[]'::jsonb,
  blurb          text,
  flag           text,                       -- "Most booked", "New for 2026"
  sort           integer not null default 0,

  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),

  unique (tenant_id, code)
);

comment on column machines.photos is
  'Array of {url, alt, primary}. Empty is fine — the client falls back to generated artwork.';
comment on column machines.state is
  'Operator-set physical state only. Availability = state in_service AND in season AND no overlapping occupancy.';

create index on machines (tenant_id, category) where state = 'in_service';
create index on machines (location_id);

create trigger machines_touch before update on machines
  for each row execute function app.touch_updated_at();

-- ── seasons ──────────────────────────────────────────────────
--
-- Recurring annual windows, because "snowmobiles run Dec–Mar" is a
-- fact about the business, not about 2026. Stored as month/day pairs
-- so nobody has to remember to add next year's rows.
--
-- One-off closures (a bad-snow February, a lake drawdown) are NOT
-- modelled here — they are availability blocks of kind 'seasonal',
-- so there is still exactly one mechanism that closes a machine.

create table season_windows (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants (id) on delete cascade,

  -- Exactly one of these. A machine-level window overrides every
  -- category-level window for that machine.
  category    machine_category,
  machine_id  uuid references machines (id) on delete cascade,

  start_month smallint not null check (start_month between 1 and 12),
  start_day   smallint not null check (start_day between 1 and 31),
  end_month   smallint not null check (end_month between 1 and 12),
  end_day     smallint not null check (end_day between 1 and 31),

  label       text,
  created_at  timestamptz not null default now(),

  constraint season_scope check ((category is null) <> (machine_id is null))
);

create index on season_windows (tenant_id, category);
create index on season_windows (machine_id);

comment on table season_windows is
  'Recurring annual rentable windows. Dec 1 – Mar 31 wraps the year end and is handled; absence of any window means always in season.';

create or replace function app.md_ord(p_month smallint, p_day smallint)
returns integer
language sql immutable strict parallel safe
set search_path = ''
as $$ select p_month::int * 100 + p_day::int $$;

create or replace function app.window_covers(
  p_start_month smallint, p_start_day smallint,
  p_end_month   smallint, p_end_day   smallint,
  p_day date
) returns boolean
language sql immutable strict parallel safe
set search_path = ''
as $$
  select case
    when app.md_ord(p_start_month, p_start_day) <= app.md_ord(p_end_month, p_end_day)
      then app.md_ord(extract(month from p_day)::smallint, extract(day from p_day)::smallint)
             between app.md_ord(p_start_month, p_start_day)
                 and app.md_ord(p_end_month, p_end_day)
    -- wraps the year end: Dec 1 → Mar 31
    else app.md_ord(extract(month from p_day)::smallint, extract(day from p_day)::smallint)
             >= app.md_ord(p_start_month, p_start_day)
      or app.md_ord(extract(month from p_day)::smallint, extract(day from p_day)::smallint)
             <= app.md_ord(p_end_month, p_end_day)
  end
$$;

-- In season = no applicable window at all, or the day falls inside
-- one. Machine-level windows shadow category-level ones entirely.
create or replace function app.in_season(
  p_tenant uuid, p_machine uuid, p_category machine_category, p_day date
) returns boolean
language sql stable
set search_path = ''
as $$
  with scoped as (
    select w.*, (w.machine_id is not null) as machine_level
    from public.season_windows w
    where w.tenant_id = p_tenant
      and (w.machine_id = p_machine or w.category = p_category)
  ),
  applicable as (
    select * from scoped
    where machine_level = (select bool_or(machine_level) from scoped)
  )
  select case
    when not exists (select 1 from applicable) then true
    else exists (
      select 1 from applicable a
      where app.window_covers(a.start_month, a.start_day, a.end_month, a.end_day, p_day)
    )
  end
$$;

-- ── add-ons ──────────────────────────────────────────────────
-- Tenant-owned rows. The prototype's hardcoded ADDONS constant is
-- gone: an operator who does not tow machines to trailheads should
-- not have to ship a build to stop offering it.

create table addons (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants (id) on delete cascade,
  key         text not null check (key ~ '^[a-z][a-z0-9_]{1,30}$'),
  label       text not null,
  note        text,
  basis       addon_basis not null,
  unit_cents  integer not null check (unit_cents >= 0),
  max_quantity integer not null default 1 check (max_quantity between 1 and 99),
  active      boolean not null default true,
  sort        integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, key)
);

comment on column addons.basis is
  'per_trip = once per booking. per_day = × rental days. per_rider_day = × rental days × riders.';

create trigger addons_touch before update on addons
  for each row execute function app.touch_updated_at();

-- ── waiver documents ─────────────────────────────────────────
--
-- The prototype shipped two different texts under one version
-- string, which makes every signature it collected worthless. Here:
--
--   * the canonical text lives in the DB, not in a JS constant;
--   * (tenant, version) is unique;
--   * body_sha256 is stored and checked on every signature;
--   * once published, the body is IMMUTABLE — enforced by trigger,
--     not by convention. A change means a new version row.

create table waiver_documents (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (id) on delete cascade,
  version      text not null,
  title        text not null,
  -- Ordered [{ "heading": "...", "body": "..." }]
  body         jsonb not null,
  body_sha256  text not null,
  published_at timestamptz,
  retired_at   timestamptz,
  created_at   timestamptz not null default now(),
  unique (tenant_id, version)
);

comment on table waiver_documents is
  'Immutable once published. An e-signature is worth nothing unless the exact text signed can be reproduced years later.';

create or replace function app.waiver_body_hash(p_body jsonb)
returns text
language sql immutable strict parallel safe
set search_path = ''
as $$ select encode(extensions.digest(convert_to(jsonb_pretty(p_body), 'UTF8'), 'sha256'), 'hex') $$;

create or replace function app.waiver_document_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.body_sha256 := app.waiver_body_hash(new.body);
    return new;
  end if;

  if old.published_at is not null
     and (new.body is distinct from old.body
          or new.version is distinct from old.version
          or new.tenant_id is distinct from old.tenant_id) then
    raise exception
      'waiver_documents: version % is published and immutable; create a new version instead',
      old.version
      using errcode = 'raise_exception';
  end if;

  new.body_sha256 := app.waiver_body_hash(new.body);
  return new;
end $$;

create trigger waiver_documents_guard
  before insert or update on waiver_documents
  for each row execute function app.waiver_document_guard();

-- The live document for a tenant: published, not retired, newest first.
create or replace function app.current_waiver(p_tenant uuid)
returns waiver_documents
language sql stable
set search_path = ''
as $$
  select w.* from public.waiver_documents w
  where w.tenant_id = p_tenant
    and w.published_at is not null
    and w.retired_at is null
  order by w.published_at desc
  limit 1
$$;
