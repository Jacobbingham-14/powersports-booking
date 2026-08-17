-- ============================================================
-- 0002 — TENANTS, LOCATIONS, STAFF
--
-- This is multi-tenant SaaS. Adventourage is tenant #1, not the
-- owner of the system, so nothing anywhere is allowed to assume a
-- single operator.
--
-- Everything an operator can vary lives on the tenant row rather
-- than in code: brand tokens, tax, discount thresholds, policy
-- windows, waiver rules, platform fee. The prototype hardcoded all
-- of these in JavaScript, which meant operator #2 was a deploy.
-- Here operator #2 is an INSERT.
-- ============================================================

create table tenants (
  id                 uuid primary key default gen_random_uuid(),
  slug               text not null unique
                       check (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  name               text not null,
  active             boolean not null default true,

  -- IANA name. The single source of truth for what "today" means to
  -- this operator; app.tenant_today() is fed from here and nothing
  -- reads a clock any other way.
  timezone           text not null default 'America/Denver',
  currency           char(3) not null default 'USD',

  -- Design-system token overrides. The customer site and the embed
  -- widget wear these; see apps/site/core/checkout.js brandVars().
  brand              jsonb not null default '{}'::jsonb,
  contact            jsonb not null default '{}'::jsonb,

  -- Domains permitted to mount the embed widget. Empty = any, which
  -- is only sane for local development.
  allowed_origins    text[] not null default '{}',

  -- ── money ────────────────────────────────────────────────
  tax_rate_bps       integer not null default 0 check (tax_rate_bps between 0 and 10000),

  -- The only pricing lever in v1. Dynamic pricing (weekend surge,
  -- holiday, early-bird, last-minute) is deliberately not built:
  -- see docs/DECISIONS.md.
  multiday_threshold_days integer not null default 3
                       check (multiday_threshold_days >= 1),
  multiday_discount_bps   integer not null default 0
                       check (multiday_discount_bps between 0 and 10000),

  -- ── inventory timing ─────────────────────────────────────
  -- How long an unpaid booking may hold inventory before the expiry
  -- job releases it. Short on purpose.
  hold_minutes       integer not null default 20 check (hold_minutes between 5 and 240),

  -- Half-slots of turnaround (clean / fuel / inspect) auto-blocked
  -- after every rental. 0 = back-to-back rentals allowed. 1 = the
  -- next half-day is blocked; 2 = the next full day.
  turnaround_slots   integer not null default 0 check (turnaround_slots between 0 and 8),

  -- Server-side clamp on how far ahead availability may be queried.
  -- Beyond this the client is told nothing, and must render
  -- "unknown / call us" rather than guessing open or booked.
  availability_window_days integer not null default 120
                       check (availability_window_days between 7 and 400),

  -- v1 sells whole days. The schema and the exclusion constraint
  -- already support am/pm; flipping this is a config change, not a
  -- migration.
  sells_half_days    boolean not null default false,

  -- Local clock times for each slot, used for pickup/return copy,
  -- cancellation-window maths and reminder scheduling.
  slot_times         jsonb not null default
    '{"full_day":{"start":"08:00","end":"18:00"},
      "am":{"start":"08:00","end":"12:30"},
      "pm":{"start":"13:30","end":"18:00"}}'::jsonb,

  -- ── policy (placeholders — see docs/DECISIONS.md) ─────────
  -- Tiers are evaluated most-generous-first against hours remaining
  -- until pickup. THESE NUMBERS ARE NOT A BUSINESS DECISION YET.
  -- TODO(decision:cancellation-windows) replace before launch.
  cancellation_tiers jsonb not null default
    '[{"hours_before": 168, "refund_bps": 10000},
      {"hours_before": 48,  "refund_bps": 5000},
      {"hours_before": 0,   "refund_bps": 0}]'::jsonb,

  -- TODO(decision:waiver-signing) 'party' = one adult signs for
  -- everyone; 'per_rider' = every rider signs. Legal review pending.
  waiver_signing_mode text not null default 'party'
                       check (waiver_signing_mode in ('party', 'per_rider')),

  -- TODO(decision:payment-split) 'full' charges the whole rental at
  -- booking. 'deposit' would charge a percentage now and the rest at
  -- pickup; the ledger already supports it, the flow does not.
  payment_mode       text not null default 'full'
                       check (payment_mode in ('full')),

  -- Minimum operator age per machine category, e.g.
  -- {"utv": 18, "atv": 16, "snowmobile": 18, "jetski": 18}.
  min_operator_age   jsonb not null default '{}'::jsonb,

  -- TODO(decision:damage-waiver-legality) Selling a damage waiver is
  -- regulated as insurance in some states. Defaults OFF: until an
  -- operator turns it on, the product is not offered and no UI
  -- mentions it. Rates are per machine.
  damage_waiver_enabled boolean not null default false,

  -- ── Stripe Connect ───────────────────────────────────────
  -- Each operator connects their own Stripe account; funds settle to
  -- them, not to the platform.
  stripe_account_id       text,
  stripe_charges_enabled  boolean not null default false,

  -- TODO(decision:platform-fee) The business model is undecided, so
  -- the default is ZERO and nothing in the code assumes otherwise.
  -- Both are applied: bps of the rental subtotal, plus a flat cent
  -- amount, both floored at the Stripe minimum by the payment code.
  platform_fee_bps        integer not null default 0
                       check (platform_fee_bps between 0 and 10000),
  platform_fee_flat_cents integer not null default 0
                       check (platform_fee_flat_cents >= 0),

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

comment on table tenants is
  'One row per rental operator. Every configurable business rule lives here so onboarding operator #2 is an INSERT, never a deploy.';
comment on column tenants.timezone is
  'IANA zone. Rental dates are calendar dates in THIS zone, resolved server-side. Never inferred from a request.';
comment on column tenants.availability_window_days is
  'Server-side clamp. get_availability() truncates any wider request, and clients must render dates outside the returned window as unknown.';

create trigger tenants_touch before update on tenants
  for each row execute function app.touch_updated_at();

-- ── locations ────────────────────────────────────────────────
-- Even a single-location operator gets a row. Machines belong to a
-- location, so adding a second yard later is data, not a migration.

create table locations (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants (id) on delete cascade,
  code        text not null,
  name        text not null,
  address     jsonb not null default '{}'::jsonb,
  lat         double precision,
  lon         double precision,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, code)
);

create index on locations (tenant_id) where active;

create trigger locations_touch before update on locations
  for each row execute function app.touch_updated_at();

-- ── staff ────────────────────────────────────────────────────
-- auth user ↔ tenant ↔ role. A person can hold roles at more than
-- one tenant (a platform operator helping onboard, say) without any
-- cross-tenant read ever becoming implicit.

create table staff_memberships (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  role        staff_role not null default 'staff',
  display_name text not null,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, user_id)
);

create index on staff_memberships (user_id) where active;

comment on table staff_memberships is
  'Every operator action records the staff row that performed it. Roles: owner > manager > staff.';

create trigger staff_touch before update on staff_memberships
  for each row execute function app.touch_updated_at();

-- ── the authorisation primitives ─────────────────────────────
-- Every RLS policy and every write function funnels through these
-- three functions. There is exactly one definition of "may this
-- person act for this tenant", so tightening it is a one-line change.

create or replace function app.role_rank(p_role staff_role)
returns integer
language sql immutable strict parallel safe
set search_path = ''
as $$ select case p_role when 'owner' then 3 when 'manager' then 2 else 1 end $$;

create or replace function app.staff_role_for(p_tenant uuid)
returns staff_role
language sql stable
security definer
set search_path = ''
as $$
  select s.role
  from public.staff_memberships s
  where s.tenant_id = p_tenant
    and s.user_id = auth.uid()
    and s.active
  limit 1
$$;

comment on function app.staff_role_for(uuid) is
  'SECURITY DEFINER so RLS policies on staff_memberships cannot recurse into themselves.';

create or replace function app.is_staff(p_tenant uuid, p_min staff_role default 'staff')
returns boolean
language sql stable
set search_path = ''
as $$
  select app.role_rank(app.staff_role_for(p_tenant)) >= app.role_rank(p_min)
$$;

-- Tenants the current auth user may see at all. Used by RLS on every
-- operator-visible table.
create or replace function app.my_tenant_ids()
returns setof uuid
language sql stable
security definer
set search_path = ''
as $$
  select s.tenant_id
  from public.staff_memberships s
  where s.user_id = auth.uid() and s.active
$$;

-- Resolve a slug without granting a table read. Public catalog
-- functions take a slug; everything internal takes a uuid.
create or replace function app.tenant_by_slug(p_slug text)
returns tenants
language sql stable
security definer
set search_path = ''
as $$
  select t.* from public.tenants t
  where t.slug = lower(p_slug) and t.active
$$;

-- Used by the write functions, which run as service_role and are
-- handed a staff membership id resolved from the caller's JWT by the
-- server layer. The database still checks it: a bug in the server
-- layer must not become a privilege escalation.
create or replace function app.assert_staff(
  p_tenant uuid, p_staff uuid, p_min staff_role default 'staff'
) returns staff_memberships
language plpgsql stable
set search_path = ''
as $$
declare s public.staff_memberships;
begin
  if p_staff is null then
    raise exception 'staff_required' using errcode = 'P0001';
  end if;
  select * into s from public.staff_memberships
  where id = p_staff and tenant_id = p_tenant and active;
  if s.id is null then
    raise exception 'not_staff_of_tenant' using errcode = 'P0001';
  end if;
  if app.role_rank(s.role) < app.role_rank(p_min) then
    raise exception 'insufficient_role' using errcode = 'P0001',
      detail = jsonb_build_object('has', s.role, 'needs', p_min)::text;
  end if;
  return s;
end $$;

create or replace function app.resolve_staff(p_tenant uuid, p_user uuid)
returns staff_memberships
language sql stable
set search_path = ''
as $$
  select * from public.staff_memberships
  where tenant_id = p_tenant and user_id = p_user and active
$$;

revoke all on function app.staff_role_for(uuid), app.is_staff(uuid, staff_role),
                      app.my_tenant_ids(), app.tenant_by_slug(text),
                      app.assert_staff(uuid, uuid, staff_role),
                      app.resolve_staff(uuid, uuid)
  from public;
