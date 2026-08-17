-- ============================================================
-- 0005 — OCCUPANCY AND DERIVED AVAILABILITY
--
-- The single most important file in the repo.
--
-- ONE table holds every reason a machine-slot is closed: a booking,
-- maintenance, a seasonal closure, a weather call, a turnaround
-- buffer. ONE exclusion constraint on that table therefore rules out
-- every conflict — booking vs booking, booking vs block, block vs
-- block, half-day vs full-day — inside Postgres, in the same
-- transaction, under any concurrency.
--
-- Why not a constraint on booking_items and a second one on a
-- blocks table: because a constraint cannot span two tables. Two
-- tables means an application-level check between them, and an
-- application-level check between two tables is exactly the race
-- ("a block and a booking for the same machine-slot both succeed")
-- this design is required to make impossible. So booking_items and
-- the operator's blocks both project into machine_occupancy, and
-- that projection is maintained by trigger, not by callers.
--
-- Availability is DERIVED from this table and never stored. There is
-- no availability table, and adding one would immediately be wrong.
-- ============================================================

create table machine_occupancy (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants (id) on delete cascade,
  machine_id  uuid not null references machines (id) on delete cascade,

  -- Half-slot ordinals; see app.occupancy_span in 0001.
  span        int8range not null check (not isempty(span)),
  kind        occupancy_kind not null,

  -- Set for kind='booking' (the projection of a booking_item) and
  -- for kind='turnaround' (the buffer that item earned). Cascades,
  -- so cancelling a booking releases both without a second query.
  booking_item_id uuid references booking_items (id) on delete cascade,

  note        text,
  created_by  uuid references staff_memberships (id) on delete set null,
  created_at  timestamptz not null default now(),

  constraint occupancy_booking_link check (
    case kind
      when 'booking'    then booking_item_id is not null
      when 'turnaround' then true                        -- may or may not originate from a booking
      else booking_item_id is null
    end
  ),

  -- THE constraint. Everything else in this system is convenience.
  constraint machine_occupancy_no_overlap
    exclude using gist (machine_id with =, span with &&)
);

comment on table machine_occupancy is
  'Every closed machine-slot, whatever the reason. The exclusion constraint here is the ONLY thing preventing double-booking; no application code is trusted with it.';
comment on constraint machine_occupancy_no_overlap on machine_occupancy is
  'Postgres refuses overlapping spans for one machine. Two customers pressing Confirm at the same instant cannot both win, and neither can a booking racing a maintenance block.';

-- One 'booking' projection per item, at most.
create unique index machine_occupancy_one_per_item
  on machine_occupancy (booking_item_id) where kind = 'booking';

create index on machine_occupancy (tenant_id, machine_id);
create index on machine_occupancy (booking_item_id) where booking_item_id is not null;

-- ── operator-facing name for the non-booking rows ────────────
-- Blocks and bookings share a table because they share a
-- constraint; they do not share a mental model, so the operator app
-- reads this.

create view availability_blocks as
  select id, tenant_id, machine_id, span, kind, booking_item_id, note, created_by, created_at,
         (date '1970-01-01' + (lower(span) / 2)::int) as start_date,
         case when lower(span) % 2 = 1 then 'pm' else 'am' end::rental_slot as start_slot,
         (date '1970-01-01' + ((upper(span) - 1) / 2)::int) as end_date,
         case when (upper(span) - 1) % 2 = 0 then 'am' else 'pm' end::rental_slot as end_slot
  from machine_occupancy
  where kind <> 'booking';

comment on view availability_blocks is
  'The blocks an operator created or the system created on their behalf. Same table, same constraint, minus the bookings.';

-- ============================================================
-- Projection: booking_items → machine_occupancy
-- ============================================================

-- Statuses that hold inventory. cancelled and no_show do not: a
-- no-show at 10am should let the counter walk-in-rent that machine
-- at 10:05.
create or replace function app.status_holds_inventory(p_status booking_status)
returns boolean
language sql immutable strict parallel safe
set search_path = ''
as $$ select p_status not in ('cancelled', 'no_show') $$;

-- The buffer a finished rental earns, expressed in half-slots.
create or replace function app.turnaround_span(p_span int8range, p_slots integer)
returns int8range
language sql immutable strict parallel safe
set search_path = ''
as $$
  select case when p_slots > 0
    then int8range(upper(p_span), upper(p_span) + p_slots, '[)')
    else null end
$$;

create or replace function app.sync_item_occupancy(p_item booking_items)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_status public.booking_status;
  v_turn   integer;
  v_span   int8range;
begin
  select b.status, t.turnaround_slots
    into v_status, v_turn
  from public.bookings b
  join public.tenants t on t.id = b.tenant_id
  where b.id = p_item.booking_id;

  delete from public.machine_occupancy where booking_item_id = p_item.id;

  if not app.status_holds_inventory(v_status) then
    return;
  end if;

  insert into public.machine_occupancy (tenant_id, machine_id, span, kind, booking_item_id)
  values (p_item.tenant_id, p_item.machine_id, p_item.span, 'booking', p_item.id);

  v_span := app.turnaround_span(p_item.span, v_turn);
  if v_span is not null then
    insert into public.machine_occupancy (tenant_id, machine_id, span, kind, booking_item_id, note)
    values (p_item.tenant_id, p_item.machine_id, v_span, 'turnaround', p_item.id,
            'automatic turnaround buffer');
  end if;
end $$;

comment on function app.sync_item_occupancy(booking_items) is
  'Callers never write machine_occupancy for a booking. They write booking_items and this keeps the projection exact.';

create or replace function app.booking_items_project()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform app.sync_item_occupancy(new);
  return new;
end $$;

create trigger booking_items_project
  after insert or update of machine_id, start_date, start_slot, end_date, end_slot
  on booking_items
  for each row execute function app.booking_items_project();

-- Status changes release or re-take every item on the booking in one
-- statement, inside the caller's transaction.
create or replace function app.bookings_project_status()
returns trigger
language plpgsql
set search_path = ''
as $$
declare it public.booking_items;
begin
  if app.status_holds_inventory(new.status) = app.status_holds_inventory(old.status) then
    return new;
  end if;
  for it in select * from public.booking_items where booking_id = new.id loop
    perform app.sync_item_occupancy(it);
  end loop;
  return new;
end $$;

create trigger bookings_project_status
  after update of status on bookings
  for each row execute function app.bookings_project_status();

-- ── booking envelope ─────────────────────────────────────────
-- bookings.start_date / end_date are a cache of the items. Kept
-- honest here so no write path can forget.

create or replace function app.refresh_booking_envelope(p_booking uuid)
returns void
language sql
set search_path = ''
as $$
  update public.bookings b
  set start_date = agg.lo, end_date = agg.hi
  from (
    select min(start_date) as lo, max(end_date) as hi
    from public.booking_items where booking_id = p_booking
  ) agg
  where b.id = p_booking
    and (b.start_date is distinct from agg.lo or b.end_date is distinct from agg.hi)
$$;

create or replace function app.booking_items_envelope()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform app.refresh_booking_envelope(coalesce(new.booking_id, old.booking_id));
  return null;
end $$;

create trigger booking_items_envelope
  after insert or update or delete on booking_items
  for each row execute function app.booking_items_envelope();

-- ============================================================
-- DERIVED AVAILABILITY
--
-- Returned as one compact string per machine rather than a row per
-- machine-day: 30 machines × 120 days is 3,600 cells, which is
-- 3.6 kB of alphabet and about 300 kB of JSON objects. The alphabet
-- is per DAY and encodes both half-slots, so half-day selling needs
-- no wire-format change:
--
--     O  both slots open       A  am only
--     P  pm only               X  neither
--
-- The window is clamped SERVER-SIDE. Anything outside the returned
-- from/to is unknown, and the client is required to render it as
-- "call us" — never as open, never as fully booked.
-- ============================================================

create or replace function public.get_availability(
  p_tenant_slug text,
  p_from date default null,
  p_to   date default null
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  t        public.tenants;
  v_today  date;
  v_from   date;
  v_to     date;
  v_days   jsonb;
begin
  t := app.tenant_by_slug(p_tenant_slug);
  if t.id is null then
    raise exception 'unknown tenant %', p_tenant_slug using errcode = 'no_data_found';
  end if;

  v_today := app.tenant_today(t.timezone);
  v_from  := greatest(coalesce(p_from, v_today), v_today);
  v_to    := least(coalesce(p_to, v_from + 30), v_from + t.availability_window_days);
  if v_to < v_from then
    v_to := v_from;
  end if;

  with days as (
    select generate_series(v_from, v_to, interval '1 day')::date as d
  ),
  mach as (
    select m.id, m.category
    from public.machines m
    where m.tenant_id = t.id and m.state = 'in_service'
  ),
  occ as (
    select o.machine_id, o.span
    from public.machine_occupancy o
    where o.tenant_id = t.id
      and o.span && int8range(app.day_index(v_from) * 2, app.day_index(v_to) * 2 + 2, '[)')
  ),
  cell as (
    select
      m.id as machine_id,
      d.d,
      app.in_season(t.id, m.id, m.category, d.d) as seasonal,
      not exists (
        select 1 from occ o where o.machine_id = m.id
          and o.span && int8range(app.day_index(d.d) * 2, app.day_index(d.d) * 2 + 1, '[)')
      ) as am_free,
      not exists (
        select 1 from occ o where o.machine_id = m.id
          and o.span && int8range(app.day_index(d.d) * 2 + 1, app.day_index(d.d) * 2 + 2, '[)')
      ) as pm_free
    from mach m cross join days d
  )
  select coalesce(jsonb_object_agg(machine_id::text, code), '{}'::jsonb)
    into v_days
  from (
    select machine_id,
           string_agg(
             case
               when not seasonal then 'X'
               when am_free and pm_free then 'O'
               when am_free then 'A'
               when pm_free then 'P'
               else 'X'
             end, '' order by d) as code
    from cell
    group by machine_id
  ) s;

  return jsonb_build_object(
    'tenant_slug',     t.slug,
    'timezone',        t.timezone,
    'today',           v_today,
    'from',            v_from,
    'to',              v_to,
    'sells_half_days', t.sells_half_days,
    'legend',          jsonb_build_object('O', 'both', 'A', 'am only', 'P', 'pm only', 'X', 'closed'),
    'days',            v_days
  );
end $$;

comment on function public.get_availability(text, date, date) is
  'The only way a browser learns availability. SECURITY DEFINER, so no booking row is ever exposed; the requested range is clamped to the tenant window server-side.';

-- ── the same question, for one prospective rental ────────────
-- Used by the write path before it even tries the insert, so the
-- customer gets "those dates just went" instead of a 500. The
-- constraint remains the authority; this is only a courtesy.

create or replace function app.is_span_free(p_machine uuid, p_span int8range)
returns boolean
language sql stable
set search_path = ''
as $$
  select not exists (
    select 1 from public.machine_occupancy o
    where o.machine_id = p_machine and o.span && p_span
  )
$$;

create or replace function app.is_bookable(
  p_tenant uuid, p_machine uuid,
  p_start date, p_start_slot rental_slot,
  p_end date, p_end_slot rental_slot
) returns boolean
language plpgsql stable
set search_path = ''
as $$
declare
  m public.machines;
  d date;
begin
  select * into m from public.machines where id = p_machine and tenant_id = p_tenant;
  if m.id is null or m.state <> 'in_service' then
    return false;
  end if;
  if not app.is_span_free(p_machine, app.occupancy_span(p_start, p_start_slot, p_end, p_end_slot)) then
    return false;
  end if;
  for d in select generate_series(p_start, p_end, interval '1 day')::date loop
    if not app.in_season(p_tenant, p_machine, m.category, d) then
      return false;
    end if;
  end loop;
  return true;
end $$;
