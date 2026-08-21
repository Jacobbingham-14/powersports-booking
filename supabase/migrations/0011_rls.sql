-- ============================================================
-- 0011 — ROW LEVEL SECURITY AND GRANTS
--
-- The publishable key is public. It ships in a <script> tag on
-- somebody else's WordPress site. Everything in this file assumes an
-- attacker has it and is talking to PostgREST directly.
--
-- Shape of the boundary:
--
--   anon           SELECT on the catalog_* views only, plus two
--                  read-only RPCs. No base table, no write, ever.
--   authenticated  SELECT on their OWN customer rows, or — for staff
--                  — on their tenant's rows. Still no writes.
--   service_role   everything. Held only by the Edge Functions and
--                  the operator app's server side.
--
-- Postgres grants EXECUTE on new functions to PUBLIC by default,
-- which is a footgun in a database whose anon role is on the open
-- internet. The first thing this file does is take that back.
-- ============================================================

revoke execute on all functions in schema public from public, anon, authenticated;
revoke all on all tables in schema public from public, anon, authenticated;

-- Future migrations inherit the closed default rather than the
-- Postgres one — and, more importantly, rather than SUPABASE's.
--
-- A Supabase project ships with:
--
--   alter default privileges in schema public
--     grant all on tables to postgres, anon, authenticated, service_role;
--
-- so every table created in `public` AFTER this file ran would be
-- INSERT/UPDATE/DELETE/TRUNCATE-able with the publishable key. The
-- telemetry tables in 0014 were, until this was added. The revokes
-- above only cover tables that existed when this migration ran; these
-- cover the ones that do not exist yet.
alter default privileges in schema public
  revoke execute on functions from public;
alter default privileges in schema public
  revoke all on tables from anon, authenticated;
alter default privileges in schema public
  revoke all on sequences from anon, authenticated;

-- ── enable RLS everywhere; deny-all is the starting point ────
do $$
declare r record;
begin
  for r in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
  loop
    execute format('alter table public.%I enable row level security', r.relname);
  end loop;
end $$;

-- ── app schema: read-only helpers are callable, writers are not ──
--
-- RLS policies and security_invoker views call app helpers, so the
-- reading role needs USAGE. The privilege split is done by
-- VOLATILITY, mechanically, so a write function added in a later
-- migration is locked down by default rather than by remembering:
--   immutable/stable -> readable helpers -> granted
--   volatile         -> it writes        -> service_role only
--
-- Schema `app` is also absent from the PostgREST schema list in
-- supabase/config.toml, so none of it is reachable over HTTP.
grant usage on schema app to anon, authenticated;

create or replace function app.enforce_privileges()
returns void
language plpgsql
set search_path = ''
as $$
declare
  f record;
  r record;
  v_bad text;
begin
  -- ── schema app: split by volatility ──────────────────────
  for f in
    select p.oid::regprocedure as sig, p.provolatile
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'app'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.provolatile in ('i', 's') then
      execute format('grant execute on function %s to anon, authenticated', f.sig);
    end if;
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;

  -- ── schema public: browsers never write ──────────────────
  -- Sweeps every relation rather than trusting default privileges,
  -- because Supabase's defaults grant anon everything and a table
  -- created after this file ran would otherwise inherit that.
  -- All four privileges on every relkind, views included. TRUNCATE on
  -- a view is meaningless but it IS grantable, and Supabase's
  -- `grant all on tables` hands it out — the first version of this
  -- loop skipped it for views on the assumption it could not exist,
  -- and the self-check below caught three views still carrying it.
  -- REVOKE of a privilege that was never granted is a no-op, so
  -- there is no reason to be clever here.
  for r in
    select c.relname
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'v', 'm', 'p')
  loop
    execute format(
      'revoke insert, update, delete, truncate on public.%I from public, anon, authenticated',
      r.relname);
  end loop;

  -- ── anon reads the catalogue and nothing else ────────────
  -- The documented boundary is "SELECT on the catalog_* views only,
  -- plus booking_transitions". Supabase's default grants hand anon
  -- SELECT on every table created after this file ran, and while RLS
  -- denies the rows, a privilege nobody intended is not a boundary
  -- anybody can reason about. Stated as a rule so it holds for
  -- relations that do not exist yet.
  for r in
    select c.relname
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'v', 'm', 'p')
      and c.relname not like 'catalog\_%'
      and c.relname <> 'booking_transitions'
  loop
    execute format('revoke select on public.%I from anon', r.relname);
  end loop;

  -- ── and prove it ─────────────────────────────────────────
  select string_agg(format('%s.%s:%s', table_schema, table_name, privilege_type), ', ')
    into v_bad
  from information_schema.role_table_grants
  where grantee in ('anon', 'authenticated')
    and table_schema = 'public'
    and privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');

  if v_bad is not null then
    raise exception 'anon/authenticated still hold write grants: %', v_bad;
  end if;

  select string_agg(table_name, ', ') into v_bad
  from information_schema.role_table_grants
  where grantee = 'anon' and table_schema = 'public'
    and privilege_type = 'SELECT'
    and table_name not like 'catalog\_%'
    and table_name <> 'booking_transitions';

  if v_bad is not null then
    raise exception 'anon can read more than the catalogue: %', v_bad;
  end if;
end $$;

comment on function app.enforce_privileges() is
  'Re-applies the privilege model: schema app split by volatility, and no write grant to a browser role anywhere in public. EVERY later migration must call this as its last statement — it raises if the result is wrong, so a migration that creates a table and forgets cannot succeed.';

select app.enforce_privileges();

-- Belt and braces for anything added later: even before
-- enforce_privileges() runs, a new app function is not public.
alter default privileges in schema app
  revoke execute on functions from public;
alter default privileges in schema app
  grant execute on functions to service_role;

-- ============================================================
-- PUBLIC CATALOGUE — anonymous read
-- ============================================================
grant select on catalog_tenants, catalog_machines, catalog_addons,
                catalog_waiver_documents, catalog_locations
  to anon, authenticated;

-- Derived availability and pricing. Both SECURITY DEFINER, both
-- clamped and tenant-scoped internally, neither able to return a
-- booking row.
grant execute on function public.get_availability(text, date, date) to anon, authenticated;
grant execute on function public.quote_booking(text, jsonb, integer, jsonb, boolean) to anon, authenticated;

-- The state machine is reference data; publishing it costs nothing
-- and lets the operator app render a legend without a copy of it.
grant select on booking_transitions to anon, authenticated;
create policy booking_transitions_read on booking_transitions
  for select to anon, authenticated using (true);

-- ============================================================
-- STAFF READS
--
-- One predicate, everywhere: the row's tenant is one this user is an
-- active member of. app.my_tenant_ids() is SECURITY DEFINER so a
-- policy on staff_memberships cannot recurse into itself.
-- ============================================================

grant select on tenants, locations, staff_memberships, machines, season_windows,
                addons, waiver_documents, customers, bookings, booking_items,
                booking_addons, riders, booking_events, machine_occupancy,
                waiver_signatures, payment_events, inspections, notifications
  to authenticated;

grant select on availability_blocks, op_booking_summary, op_today, op_calendar_cells,
                op_fleet, op_utilization_90d, op_utilization_by_category_90d,
                op_payments, op_booking_timeline
  to authenticated;

grant execute on function public.utilization_report(text, date, date) to authenticated;
grant execute on function public.preview_cancellation(text, text) to authenticated;

do $$
declare
  r text;
  tbls text[] := array[
    'locations', 'staff_memberships', 'machines', 'season_windows', 'addons',
    'waiver_documents', 'customers', 'bookings', 'booking_items', 'booking_addons',
    'riders', 'booking_events', 'machine_occupancy', 'waiver_signatures',
    'payment_events', 'inspections', 'notifications'
  ];
begin
  foreach r in array tbls loop
    execute format($f$
      create policy %1$I_staff_read on public.%1$I
        for select to authenticated
        using (tenant_id in (select app.my_tenant_ids()))
    $f$, r);
  end loop;
end $$;

-- tenants keys on id, not tenant_id.
create policy tenants_staff_read on tenants
  for select to authenticated
  using (id in (select app.my_tenant_ids()));

-- ============================================================
-- CUSTOMER SELF-READS
--
-- A signed-in customer sees their own row and their own bookings —
-- and nothing about the fleet's occupancy, other customers, or the
-- money ledger. These policies are ADDITIONAL to the staff ones;
-- Postgres ORs permissive policies together.
-- ============================================================

create policy customers_self_read on customers
  for select to authenticated
  using (auth_user_id = auth.uid());

create policy bookings_self_read on bookings
  for select to authenticated
  using (customer_id in (
    select c.id from customers c where c.auth_user_id = auth.uid()
  ));

do $$
declare
  r text;
  tbls text[] := array['booking_items', 'booking_addons', 'riders', 'waiver_signatures'];
begin
  foreach r in array tbls loop
    execute format($f$
      create policy %1$I_self_read on public.%1$I
        for select to authenticated
        using (booking_id in (
          select b.id from public.bookings b
          join public.customers c on c.id = b.customer_id
          where c.auth_user_id = auth.uid()
        ))
    $f$, r);
  end loop;
end $$;

-- ============================================================
-- WRITES
--
-- There are no INSERT, UPDATE or DELETE grants to anon or
-- authenticated anywhere in this schema, and no write policies. A
-- customer cannot PATCH a booking because the privilege does not
-- exist, not because a policy happens to say no.
--
-- service_role bypasses RLS and holds every grant; it lives only in
-- Edge Function secrets and the operator app's server environment.
-- ============================================================

grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
  loop
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

alter default privileges in schema public
  grant all on tables to service_role;
alter default privileges in schema public
  grant execute on functions to service_role;

-- ============================================================
-- A self-check that runs as part of every migration.
--
-- If a later change grants anon a write anywhere, the migration
-- itself fails rather than the mistake reaching production.
-- ============================================================
do $$
declare v_bad text;
begin
  select string_agg(format('%s.%s:%s', table_schema, table_name, privilege_type), ', ')
    into v_bad
  from information_schema.role_table_grants
  where grantee in ('anon', 'authenticated')
    and table_schema = 'public'
    and privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');

  if v_bad is not null then
    raise exception 'anon/authenticated hold write grants: %', v_bad;
  end if;

  select string_agg(c.relname, ', ') into v_bad
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;

  if v_bad is not null then
    raise exception 'tables without row level security: %', v_bad;
  end if;
end $$;

-- ============================================================
-- STORAGE
--
-- Signatures and walkaround photos. Both buckets are PRIVATE: they
-- are written by Edge Functions with the service key and read
-- through short-lived signed URLs. No storage policy grants anon
-- anything, so there is nothing to get wrong.
--
-- Guarded, because the local test cluster has no storage schema.
-- ============================================================
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public)
    values ('waiver-signatures', 'waiver-signatures', false),
           ('inspection-photos', 'inspection-photos', false)
    on conflict (id) do nothing;
  end if;
end $$;
