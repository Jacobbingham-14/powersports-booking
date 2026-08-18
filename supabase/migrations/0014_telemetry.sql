-- ============================================================
-- 0014 — TELEMETRY, POSITIONS AND GEOFENCES
--
-- The prototype had a beautiful satellite map with imaginary
-- machines wandering it under Math.random(). The map was real; the
-- fleet on it was not, and an operations screen that raises
-- imaginary alerts teaches people to ignore real ones.
--
-- So this is the schema a real tracker feeds, built now so that
-- installing hardware is a matter of pointing devices at an ingest
-- endpoint rather than a rewrite. Until then a simulator writes
-- through the SAME function real devices will use.
--
-- The one rule that makes that safe: every frame, every position and
-- every breach carries `source`, and it is never inferred. A row
-- written by the simulator is marked 'simulator' at the point of
-- insert and stays marked all the way to the screen, which says so
-- in a banner nobody can miss. Simulated data may look realistic;
-- it must never look REAL.
--
-- Deliberately NOT here: RPM, fuel, oil pressure, lateral g. Those
-- come off a CAN bus, which is a much larger hardware ask than GPS,
-- and the vendor's field names are unknown. Whatever a device sends
-- beyond position lands in `raw` until there is something to map it
-- onto — the prototype had that instinct right.
--
-- No PostGIS: point-in-polygon is 20 lines of ray casting below, and
-- with a handful of fences against ~100 machines the difference is
-- unmeasurable. PostGIS is the upgrade path if fences ever get
-- complicated; the function signature would not change.
-- ============================================================

create type telemetry_source as enum ('device', 'simulator');
create type geofence_kind as enum ('allowed', 'exclusion', 'no_wake');

-- Hardware is opt-in per operator. A tenant with no trackers gets no
-- map at all rather than an empty one.
alter table tenants
  add column telemetry_enabled boolean not null default false;

comment on column tenants.telemetry_enabled is
  'No trackers, no map. An empty map is worse than no map — it looks broken.';

-- How long a position may go unheard from before the UI must stop
-- calling it live.
alter table tenants
  add column telemetry_stale_after_seconds integer not null default 600
    check (telemetry_stale_after_seconds between 30 and 86400);

-- ── devices ──────────────────────────────────────────────────
-- A tracker is a physical asset in its own right: it gets swapped
-- between machines, sits in a drawer, and has a SIM somebody pays
-- for. Modelling it as a column on machines would lose all of that.

create table devices (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants (id) on delete cascade,
  machine_id   uuid references machines (id) on delete set null,

  serial       text not null,
  label        text,
  sim_iccid    text,
  firmware     text,

  installed_at timestamptz,
  removed_at   timestamptz,
  last_seen_at timestamptz,
  active       boolean not null default true,

  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (tenant_id, serial)
);

create index on devices (tenant_id) where active;
create index on devices (machine_id) where machine_id is not null;

create trigger devices_touch before update on devices
  for each row execute function app.touch_updated_at();

-- ── the event stream ─────────────────────────────────────────
-- Append-only and high volume — one row per machine every few
-- seconds once hardware is live. Everything else in this schema is
-- small; this is the one table that will not be.

create table telemetry_events (
  id           bigint primary key generated always as identity,
  tenant_id    uuid not null references tenants (id) on delete cascade,
  device_id    uuid references devices (id) on delete set null,
  machine_id   uuid not null references machines (id) on delete cascade,

  -- When the DEVICE says it happened, versus when we heard it. A
  -- tracker that loses signal in a canyon backfills an hour later,
  -- and the difference matters for reconstructing a trip.
  recorded_at  timestamptz not null,
  received_at  timestamptz not null default now(),

  lat          double precision not null check (lat between -90 and 90),
  lon          double precision not null check (lon between -180 and 180),
  heading_deg  real check (heading_deg >= 0 and heading_deg < 360),
  speed_mph    real check (speed_mph >= 0),

  -- Never inferred, never defaulted. See the header.
  source       telemetry_source not null,

  -- Vendor frames are unconfirmed; keep everything so nothing is
  -- lost before the schema settles.
  raw          jsonb not null default '{}'::jsonb
);

-- BRIN, not btree: an append-mostly time series ordered by time
-- indexes in kilobytes rather than gigabytes this way.
create index telemetry_events_recorded_brin
  on telemetry_events using brin (recorded_at);
create index on telemetry_events (machine_id, recorded_at desc);

comment on table telemetry_events is
  'Append-only. At real volume this wants partitioning by month; app.prune_telemetry() is the interim answer.';

create trigger telemetry_events_append_only
  before update or delete on telemetry_events
  for each row execute function app.append_only_guard();

-- ── current position ─────────────────────────────────────────
-- One row per machine. The map reads this; asking the event stream
-- for "latest per machine" is the query that kills the screen.

create table machine_positions (
  machine_id   uuid primary key references machines (id) on delete cascade,
  tenant_id    uuid not null references tenants (id) on delete cascade,
  device_id    uuid references devices (id) on delete set null,

  recorded_at  timestamptz not null,
  received_at  timestamptz not null default now(),
  lat          double precision not null,
  lon          double precision not null,
  heading_deg  real,
  speed_mph    real,
  source       telemetry_source not null,

  -- Which rental this position belongs to, resolved at ingest. It is
  -- what turns a dot on a map into "Alan Whitfield's Defender, out
  -- since Tuesday".
  booking_id   uuid references bookings (id) on delete set null
);

create index on machine_positions (tenant_id);

-- ── geofences ────────────────────────────────────────────────

create table geofences (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants (id) on delete cascade,
  label       text not null,
  kind        geofence_kind not null,

  -- Empty means every category. The prototype's hard-won lesson:
  -- one ring for the whole fleet flags every jet ski as permanently
  -- out of bounds, and a dispatcher who sees that once stops reading
  -- geofence alerts forever.
  applies_to  machine_category[] not null default '{}',

  -- [[lon, lat], …]. GeoJSON order, so this drops straight into
  -- MapLibre without transposition.
  ring        jsonb not null,
  colour      text,
  active      boolean not null default true,

  created_by  uuid references staff_memberships (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),

  constraint ring_is_a_ring check (jsonb_array_length(ring) >= 3)
);

create index on geofences (tenant_id) where active;

create trigger geofences_touch before update on geofences
  for each row execute function app.touch_updated_at();

-- Ray casting: count crossings of a ray heading east from the point.
-- Odd means inside. Ring may be open or closed; both work.
create or replace function app.point_in_ring(
  p_lon double precision, p_lat double precision, p_ring jsonb
) returns boolean
language plpgsql immutable strict parallel safe
set search_path = ''
as $$
declare
  n integer := jsonb_array_length(p_ring);
  inside boolean := false;
  i integer := 0;
  j integer;
  xi double precision; yi double precision;
  xj double precision; yj double precision;
begin
  if n < 3 then
    return false;
  end if;
  j := n - 1;
  while i < n loop
    xi := (p_ring -> i ->> 0)::double precision;
    yi := (p_ring -> i ->> 1)::double precision;
    xj := (p_ring -> j ->> 0)::double precision;
    yj := (p_ring -> j ->> 1)::double precision;

    if ((yi > p_lat) <> (yj > p_lat))
       and (p_lon < (xj - xi) * (p_lat - yi) / nullif(yj - yi, 0) + xi) then
      inside := not inside;
    end if;

    j := i;
    i := i + 1;
  end loop;
  return inside;
end $$;

comment on function app.point_in_ring(double precision, double precision, jsonb) is
  'Planar ray casting. Good to a few metres at rental distances; swap for PostGIS ST_Contains if fences ever span a degree.';

-- ── breaches ─────────────────────────────────────────────────
-- One row per continuous breach, not one per frame. A machine that
-- sits outside the boundary for an hour is ONE thing that happened,
-- and paging somebody 1,200 times about it is how alerting dies.

create table geofence_breaches (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants (id) on delete cascade,
  machine_id    uuid not null references machines (id) on delete cascade,
  geofence_id   uuid references geofences (id) on delete set null,
  booking_id    uuid references bookings (id) on delete set null,

  kind          geofence_kind not null,
  label         text,

  started_at    timestamptz not null,
  last_seen_at  timestamptz not null,
  resolved_at   timestamptz,

  first_lat     double precision not null,
  first_lon     double precision not null,

  -- A breach raised from simulated positions is itself simulated,
  -- and says so rather than relying on a screen to remember.
  source        telemetry_source not null,

  acknowledged_at timestamptz,
  acknowledged_by uuid references staff_memberships (id) on delete set null,
  created_at    timestamptz not null default now()
);

create index on geofence_breaches (tenant_id, started_at desc);
-- At most one open breach per machine per fence.
create unique index geofence_breaches_one_open
  on geofence_breaches (machine_id, coalesce(geofence_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where resolved_at is null;

-- ── evaluation ───────────────────────────────────────────────

/**
 * Which fences a machine is breaching right now.
 *
 *   exclusion / no_wake : inside is a breach
 *   allowed             : outside EVERY applicable allowed fence is
 *                         a breach, reported against the nearest
 *                         one by name
 */
create or replace function app.geofence_breaches_at(
  p_tenant uuid, p_category machine_category,
  p_lon double precision, p_lat double precision
) returns table (geofence_id uuid, label text, kind geofence_kind)
language sql stable
set search_path = ''
as $$
  with applicable as (
    select g.* from public.geofences g
    where g.tenant_id = p_tenant and g.active
      and (cardinality(g.applies_to) = 0 or p_category = any (g.applies_to))
  ),
  inside as (
    select a.*, app.point_in_ring(p_lon, p_lat, a.ring) as is_inside
    from applicable a
  )
  -- inside somewhere it must not be
  select i.id, i.label, i.kind
  from inside i
  where i.kind in ('exclusion', 'no_wake') and i.is_inside
  union all
  -- outside everywhere it must be
  select i.id, i.label, i.kind
  from inside i
  where i.kind = 'allowed'
    and not exists (select 1 from inside x where x.kind = 'allowed' and x.is_inside)
$$;

-- ── ingest ───────────────────────────────────────────────────
--
-- The single door. Real devices come through an Edge Function that
-- calls this; the simulator calls it directly. Neither gets to
-- decide what `source` says — the caller declares it and it is
-- recorded verbatim, which is the whole basis for trusting the
-- labelling downstream.

create or replace function app.ingest_telemetry(
  p_tenant uuid,
  p_source telemetry_source,
  p_frames jsonb
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  f            jsonb;
  v_machine    uuid;
  v_device     uuid;
  v_category   public.machine_category;
  v_recorded   timestamptz;
  v_lat        double precision;
  v_lon        double precision;
  v_booking    uuid;
  v_accepted   integer := 0;
  v_breached   integer := 0;
  v_resolved   integer := 0;
  b            record;
  v_open       uuid[];
  v_count      integer;
begin
  for f in select * from jsonb_array_elements(p_frames) loop
    v_machine := nullif(f ->> 'machine_id', '')::uuid;
    v_device  := nullif(f ->> 'device_id', '')::uuid;

    -- A real device knows its own serial, not our machine uuid.
    if v_machine is null and v_device is not null then
      select machine_id into v_machine from public.devices where id = v_device;
    end if;
    if v_machine is null and (f ? 'device_serial') then
      select d.id, d.machine_id into v_device, v_machine
      from public.devices d
      where d.tenant_id = p_tenant and d.serial = f ->> 'device_serial';
    end if;

    select m.category into v_category
    from public.machines m where m.id = v_machine and m.tenant_id = p_tenant;

    -- Unknown machine, or a device not yet fitted to one: drop the
    -- frame rather than invent somewhere to put it.
    if v_category is null then
      continue;
    end if;

    v_recorded := coalesce((f ->> 'recorded_at')::timestamptz, now());
    v_lat := (f ->> 'lat')::double precision;
    v_lon := (f ->> 'lon')::double precision;

    -- Which rental is this machine on right now, if any.
    select b2.id into v_booking
    from public.booking_items bi
    join public.bookings b2 on b2.id = bi.booking_id
    where bi.machine_id = v_machine
      and b2.status = 'checked_out'
    limit 1;

    insert into public.telemetry_events
      (tenant_id, device_id, machine_id, recorded_at, lat, lon,
       heading_deg, speed_mph, source, raw)
    values
      (p_tenant, v_device, v_machine, v_recorded, v_lat, v_lon,
       (f ->> 'heading_deg')::real, (f ->> 'speed_mph')::real, p_source,
       coalesce(f -> 'raw', '{}'::jsonb));

    -- Latest wins, but an out-of-order backfill must not overwrite a
    -- newer fix with an older one.
    insert into public.machine_positions
      (machine_id, tenant_id, device_id, recorded_at, lat, lon,
       heading_deg, speed_mph, source, booking_id)
    values
      (v_machine, p_tenant, v_device, v_recorded, v_lat, v_lon,
       (f ->> 'heading_deg')::real, (f ->> 'speed_mph')::real, p_source, v_booking)
    on conflict (machine_id) do update
      set device_id = excluded.device_id,
          recorded_at = excluded.recorded_at,
          received_at = now(),
          lat = excluded.lat, lon = excluded.lon,
          heading_deg = excluded.heading_deg,
          speed_mph = excluded.speed_mph,
          source = excluded.source,
          booking_id = excluded.booking_id
      where excluded.recorded_at >= public.machine_positions.recorded_at;

    if v_device is not null then
      update public.devices set last_seen_at = greatest(coalesce(last_seen_at, v_recorded), v_recorded)
      where id = v_device;
    end if;

    v_accepted := v_accepted + 1;

    -- ── geofences ──────────────────────────────────────────
    v_open := '{}';
    for b in select * from app.geofence_breaches_at(p_tenant, v_category, v_lon, v_lat) loop
      v_open := v_open || b.geofence_id;

      insert into public.geofence_breaches
        (tenant_id, machine_id, geofence_id, booking_id, kind, label,
         started_at, last_seen_at, first_lat, first_lon, source)
      values
        (p_tenant, v_machine, b.geofence_id, v_booking, b.kind, b.label,
         v_recorded, v_recorded, v_lat, v_lon, p_source)
      on conflict (machine_id, coalesce(geofence_id, '00000000-0000-0000-0000-000000000000'::uuid))
        where resolved_at is null
      do update set last_seen_at = greatest(public.geofence_breaches.last_seen_at, v_recorded);

      v_breached := v_breached + 1;
    end loop;

    -- Back where it belongs: close anything still open for it. An
    -- empty v_open closes every open breach, which is the point.
    update public.geofence_breaches
    set resolved_at = v_recorded
    where machine_id = v_machine
      and resolved_at is null
      and not (geofence_id = any (v_open));
    get diagnostics v_count = row_count;
    v_resolved := v_resolved + v_count;
  end loop;

  return jsonb_build_object(
    'accepted', v_accepted, 'source', p_source,
    'breaches_touched', v_breached, 'breaches_resolved', v_resolved);
end $$;

-- ── retention ────────────────────────────────────────────────
-- Positions are cheap; a year of 5-second frames is not. Current
-- position and breaches survive; the raw stream does not.

create or replace function app.prune_telemetry(p_older_than interval default '90 days')
returns integer
language sql
set search_path = ''
as $$
  with gone as (
    delete from public.telemetry_events
    where recorded_at < now() - p_older_than
    returning 1
  )
  select count(*)::int from gone
$$;

select app.enforce_privileges();

-- ============================================================
-- READ SURFACES
--
-- security_invoker like every other op_* view, so the map is subject
-- to the same RLS as the rest of the counter app.
-- ============================================================

create view op_live_positions
with (security_invoker = true) as
  select
    p.machine_id, p.tenant_id, p.device_id,
    p.lat, p.lon, p.heading_deg, p.speed_mph,
    p.recorded_at, p.received_at, p.source,
    m.code, m.display_name, m.category, m.state,
    p.booking_id, b.code as booking_code, b.status as booking_status,
    b.end_date as due_back, c.full_name as customer_name, c.phone as customer_phone,
    -- Never render a fix from an hour ago as live. The threshold is
    -- tenant config because a trail bike in a canyon and a jet ski on
    -- open water do not lose signal the same way.
    (p.received_at < now() - make_interval(secs => t.telemetry_stale_after_seconds)) as stale,
    extract(epoch from (now() - p.received_at))::int as age_seconds,
    (select count(*) from geofence_breaches gb
      where gb.machine_id = p.machine_id and gb.resolved_at is null)::int as open_breaches
  from machine_positions p
  join machines m on m.id = p.machine_id
  join tenants t on t.id = p.tenant_id
  left join bookings b on b.id = p.booking_id
  left join customers c on c.id = b.customer_id;

comment on view op_live_positions is
  'What the map draws. `source` and `stale` travel with every row so no screen has to guess whether a dot is real or current.';

create view op_geofences
with (security_invoker = true) as
  select g.id, g.tenant_id, g.label, g.kind, g.applies_to, g.ring, g.colour, g.active
  from geofences g
  where g.active;

create view op_open_breaches
with (security_invoker = true) as
  select
    gb.id, gb.tenant_id, gb.machine_id, gb.kind, gb.label, gb.source,
    gb.started_at, gb.last_seen_at, gb.first_lat, gb.first_lon,
    gb.acknowledged_at,
    m.code as machine_code, m.display_name,
    b.code as booking_code, c.full_name as customer_name, c.phone as customer_phone,
    extract(epoch from (now() - gb.started_at))::int as open_for_seconds
  from geofence_breaches gb
  join machines m on m.id = gb.machine_id
  left join bookings b on b.id = gb.booking_id
  left join customers c on c.id = b.customer_id
  where gb.resolved_at is null;

-- ── the service surface ──────────────────────────────────────

create or replace function public.svc_ingest_telemetry(
  tenant_slug text, source telemetry_source, frames jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare t public.tenants;
begin
  t := app.tenant_by_slug(tenant_slug);
  if t.id is null then
    raise exception 'unknown_tenant' using errcode = 'P0001';
  end if;
  if not t.telemetry_enabled then
    raise exception 'telemetry_not_enabled' using errcode = 'P0001';
  end if;
  return app.ingest_telemetry(t.id, source, frames);
end $$;

create or replace function public.svc_acknowledge_breach(p_breach_id uuid, p_staff_id uuid)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare gb public.geofence_breaches;
begin
  select * into gb from public.geofence_breaches where id = p_breach_id;
  if gb.id is null then
    raise exception 'breach_not_found' using errcode = 'P0001';
  end if;
  perform app.assert_staff(gb.tenant_id, p_staff_id, 'staff');

  update public.geofence_breaches
  set acknowledged_at = now(), acknowledged_by = p_staff_id
  where id = p_breach_id;

  -- Acknowledging is an operator action on a rental, so it belongs on
  -- that booking's timeline like every other one.
  if gb.booking_id is not null then
    perform app.log_event(gb.booking_id, 'geofence_acknowledged', null, null, 'staff', p_staff_id,
      jsonb_build_object('breach_id', p_breach_id, 'kind', gb.kind, 'source', gb.source));
  end if;

  return jsonb_build_object('breach_id', p_breach_id, 'acknowledged', true);
end $$;

-- Parameters are p_-prefixed throughout: an unprefixed `label` would
-- resolve to the COLUMN inside the UPDATE, quietly setting it to
-- itself, and `where tenant_id = tenant_id` is a tautology that
-- would let one tenant edit another's fence.
create or replace function public.svc_upsert_geofence(
  p_tenant_id uuid, p_staff_id uuid, p_label text, p_kind geofence_kind,
  p_applies_to machine_category[], p_ring jsonb, p_colour text default null,
  p_geofence_id uuid default null)
returns uuid language plpgsql security definer set search_path = ''
as $$
declare v_id uuid;
begin
  perform app.assert_staff(p_tenant_id, p_staff_id, 'manager');

  if p_geofence_id is null then
    insert into public.geofences (tenant_id, label, kind, applies_to, ring, colour, created_by)
    values (p_tenant_id, p_label, p_kind, coalesce(p_applies_to, '{}'), p_ring, p_colour, p_staff_id)
    returning id into v_id;
  else
    update public.geofences g
    set label = p_label, kind = p_kind,
        applies_to = coalesce(p_applies_to, '{}'),
        ring = p_ring, colour = p_colour
    where g.id = p_geofence_id and g.tenant_id = p_tenant_id
    returning g.id into v_id;

    if v_id is null then
      raise exception 'geofence_not_found' using errcode = 'P0001';
    end if;
  end if;
  return v_id;
end $$;

create or replace function public.run_telemetry_retention(older_than interval default '90 days')
returns jsonb language sql security definer set search_path = ''
as $$ select jsonb_build_object('pruned', app.prune_telemetry(older_than)) $$;

-- ── privileges ───────────────────────────────────────────────
do $$
declare r text;
begin
  foreach r in array array['devices', 'telemetry_events', 'machine_positions',
                           'geofences', 'geofence_breaches']
  loop
    execute format('alter table public.%I enable row level security', r);
    execute format('grant select on public.%I to authenticated', r);
    execute format($f$
      create policy %1$I_staff_read on public.%1$I
        for select to authenticated
        using (tenant_id in (select app.my_tenant_ids()))
    $f$, r);
  end loop;
end $$;

grant select on op_live_positions, op_geofences, op_open_breaches to authenticated;
grant all on devices, telemetry_events, machine_positions, geofences, geofence_breaches
  to service_role;
grant usage, select on sequence telemetry_events_id_seq to service_role;

do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and (p.proname like 'svc\_%' or p.proname like 'run\_%')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

select app.enforce_privileges();
