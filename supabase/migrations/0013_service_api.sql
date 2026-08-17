-- ============================================================
-- 0013 — THE SERVICE-ROLE RPC SURFACE
--
-- PostgREST exposes only the `public` schema, and everything that
-- writes lives in `app`. These thin wrappers are the bridge, and
-- deliberately the ONLY bridge: this file is a complete, readable
-- list of every mutation the servers can perform.
--
-- All of them are granted to service_role alone. The Edge Functions
-- and the operator app's server side hold that key; browsers never
-- do. Adding a capability means adding a wrapper here, in a reviewed
-- migration — not flipping a switch in a dashboard.
--
-- The `svc_` prefix is a reading aid: if you see it in a client
-- bundle, something has gone badly wrong.
-- ============================================================

-- ── customer-facing writes ───────────────────────────────────

create or replace function public.svc_create_booking(payload jsonb)
returns jsonb language sql security definer set search_path = ''
as $$ select app.create_booking(payload) $$;

create or replace function public.svc_confirm_payment(
  booking_id uuid, amount_cents integer, processor_ref text,
  processor_object jsonb default '{}'::jsonb)
returns jsonb language sql security definer set search_path = ''
as $$ select app.confirm_booking_payment(booking_id, amount_cents, processor_ref, processor_object) $$;

create or replace function public.svc_cancel_booking(
  booking_id uuid, actor_kind text default 'customer', staff_id uuid default null,
  reason text default null, override_refund_cents integer default null)
returns jsonb language sql security definer set search_path = ''
as $$ select app.cancel_booking(booking_id, actor_kind, staff_id, reason, override_refund_cents) $$;

create or replace function public.svc_record_refund(
  booking_id uuid, amount_cents integer, processor_ref text,
  purpose text default 'rental', staff_id uuid default null,
  processor_object jsonb default '{}'::jsonb)
returns jsonb language sql security definer set search_path = ''
as $$ select app.record_refund(booking_id, amount_cents, processor_ref, purpose, staff_id, processor_object) $$;

create or replace function public.svc_record_refund_failure(
  booking_id uuid, amount_cents integer, error text)
returns void language sql security definer set search_path = ''
as $$ select app.record_refund_failure(booking_id, amount_cents, error) $$;

create or replace function public.svc_reschedule_booking(
  booking_id uuid, lines jsonb, actor_kind text default 'customer', staff_id uuid default null)
returns jsonb language sql security definer set search_path = ''
as $$ select app.reschedule_booking(booking_id, lines, actor_kind, staff_id) $$;

create or replace function public.svc_cancellation_preview(booking_id uuid)
returns jsonb language sql security definer stable set search_path = ''
as $$ select app.cancellation_preview(booking_id) $$;

-- ── counter operations ───────────────────────────────────────

create or replace function public.svc_check_in(
  booking_id uuid, staff_id uuid, require_waiver boolean default true)
returns jsonb language sql security definer set search_path = ''
as $$ select app.check_in_booking(booking_id, staff_id, require_waiver) $$;

create or replace function public.svc_return(
  booking_id uuid, staff_id uuid, damage_reported boolean default false)
returns jsonb language sql security definer set search_path = ''
as $$ select app.return_booking(booking_id, staff_id, damage_reported) $$;

create or replace function public.svc_close(booking_id uuid, staff_id uuid)
returns jsonb language sql security definer set search_path = ''
as $$ select app.close_booking(booking_id, staff_id) $$;

create or replace function public.svc_no_show(
  booking_id uuid, staff_id uuid, note text default null)
returns jsonb language sql security definer set search_path = ''
as $$ select app.mark_no_show(booking_id, staff_id, note) $$;

create or replace function public.svc_swap_machine(
  booking_item_id uuid, new_machine_id uuid, staff_id uuid, reason text default null)
returns jsonb language sql security definer set search_path = ''
as $$ select app.swap_item_machine(booking_item_id, new_machine_id, staff_id, reason) $$;

create or replace function public.svc_record_inspection(
  booking_item_id uuid, phase inspection_phase, photos jsonb, staff_id uuid,
  damage_note text default null, engine_hours numeric default null,
  fuel_level smallint default null)
returns uuid language sql security definer set search_path = ''
as $$ select app.record_inspection(booking_item_id, phase, photos, staff_id,
                                   damage_note, engine_hours, fuel_level) $$;

create or replace function public.svc_deposit_authorize(
  booking_id uuid, amount_cents integer, processor_ref text, staff_id uuid default null,
  processor_object jsonb default '{}'::jsonb)
returns jsonb language sql security definer set search_path = ''
as $$ select app.record_deposit_authorization(booking_id, amount_cents, processor_ref,
                                              staff_id, processor_object) $$;

create or replace function public.svc_settle_deposit(
  booking_id uuid, action text, amount_cents integer, processor_ref text,
  staff_id uuid, note text default null)
returns jsonb language sql security definer set search_path = ''
as $$ select app.settle_deposit(booking_id, action, amount_cents, processor_ref, staff_id, note) $$;

-- ── fleet ────────────────────────────────────────────────────

create or replace function public.svc_create_block(
  tenant_id uuid, machine_id uuid, start_date date, end_date date,
  kind occupancy_kind, staff_id uuid, note text default null,
  start_slot rental_slot default 'full_day', end_slot rental_slot default 'full_day')
returns jsonb language sql security definer set search_path = ''
as $$ select app.create_block(tenant_id, machine_id, start_date, end_date, kind,
                              staff_id, note, start_slot, end_slot) $$;

create or replace function public.svc_delete_block(block_id uuid, staff_id uuid)
returns jsonb language sql security definer set search_path = ''
as $$ select app.delete_block(block_id, staff_id) $$;

create or replace function public.svc_set_machine_state(
  machine_id uuid, state machine_state, staff_id uuid, note text default null)
returns jsonb language sql security definer set search_path = ''
as $$ select app.set_machine_state(machine_id, state, staff_id, note) $$;

create or replace function public.svc_update_machine(
  machine_id uuid, patch jsonb, staff_id uuid)
returns jsonb language sql security definer set search_path = ''
as $$ select app.update_machine(machine_id, patch, staff_id) $$;

create or replace function public.svc_set_season_window(
  tenant_id uuid, staff_id uuid, category machine_category, machine_id uuid,
  start_month smallint, start_day smallint, end_month smallint, end_day smallint,
  label text default null)
returns uuid language sql security definer set search_path = ''
as $$ select app.set_season_window(tenant_id, staff_id, category, machine_id,
                                   start_month, start_day, end_month, end_day, label) $$;

-- ── identity resolution for the operator app ─────────────────
-- The server side has a Supabase user; it needs the staff membership
-- that user holds at a tenant, and the database is the one that
-- decides.

create or replace function public.svc_resolve_staff(tenant_slug text, user_id uuid)
returns jsonb language plpgsql security definer stable set search_path = ''
as $$
declare
  t public.tenants;
  s public.staff_memberships;
begin
  t := app.tenant_by_slug(tenant_slug);
  if t.id is null then
    return null;
  end if;
  s := app.resolve_staff(t.id, user_id);
  if s.id is null then
    return null;
  end if;
  return jsonb_build_object(
    'staff_id', s.id, 'role', s.role, 'display_name', s.display_name,
    'tenant_id', t.id, 'tenant_slug', t.slug, 'tenant_name', t.name,
    'timezone', t.timezone, 'currency', t.currency);
end $$;

create or replace function public.svc_tenant_config(tenant_slug text)
returns jsonb language plpgsql security definer stable set search_path = ''
as $$
declare t public.tenants;
begin
  t := app.tenant_by_slug(tenant_slug);
  if t.id is null then
    return null;
  end if;
  return to_jsonb(t);
end $$;

comment on function public.svc_tenant_config(text) is
  'Returns the FULL tenant row including Stripe account and fee config. service_role only — never reachable from a browser.';

-- ── the outbox worker ────────────────────────────────────────

create or replace function public.svc_claim_notifications(batch integer default 25)
returns setof notifications language sql security definer set search_path = ''
as $$ select * from app.claim_notifications(batch) $$;

create or replace function public.svc_mark_notification_sent(
  notification_id uuid, provider text, provider_ref text)
returns void language sql security definer set search_path = ''
as $$ select app.mark_notification_sent(notification_id, provider, provider_ref) $$;

create or replace function public.svc_mark_notification_failed(
  notification_id uuid, error text)
returns void language sql security definer set search_path = ''
as $$ select app.mark_notification_failed(notification_id, error) $$;

-- Rendering data for one queued mail: everything a template needs,
-- in one call, so the worker never assembles a booking by hand.
create or replace function public.svc_notification_context(booking_id uuid)
returns jsonb language sql security definer stable set search_path = ''
as $$
  select jsonb_build_object(
    'booking', to_jsonb(b) - 'idempotency_key',
    'tenant',  jsonb_build_object('name', t.name, 'slug', t.slug, 'brand', t.brand,
                                  'contact', t.contact, 'timezone', t.timezone),
    'customer', jsonb_build_object('full_name', c.full_name, 'email', c.email, 'phone', c.phone),
    'items', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'display_name', m.display_name, 'code', m.code, 'category', m.category,
               'start_date', bi.start_date, 'end_date', bi.end_date,
               'start_slot', bi.start_slot, 'end_slot', bi.end_slot)), '[]'::jsonb)
      from public.booking_items bi join public.machines m on m.id = bi.machine_id
      where bi.booking_id = b.id),
    'addons', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'label', a.label, 'amount_cents', a.amount_cents)), '[]'::jsonb)
      from public.booking_addons a where a.booking_id = b.id),
    'waiver', (
      select jsonb_build_object('version', w.document_version, 'signed_at', w.signed_at,
                                'signature_path', w.signature_path, 'signer_name', w.signer_name)
      from public.waiver_signatures w where w.booking_id = b.id
      order by w.signed_at limit 1)
  )
  from public.bookings b
  join public.tenants t on t.id = b.tenant_id
  join public.customers c on c.id = b.customer_id
  where b.id = booking_id
$$;

-- ── lock it all to service_role ──────────────────────────────
do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'svc\_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

select app.enforce_privileges();

-- Self-check: nothing prefixed svc_ may be reachable without the
-- service key.
do $$
declare v_bad text;
begin
  select string_agg(p.proname || ' → ' || r.rolname, ', ') into v_bad
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  cross join (values ('anon'), ('authenticated')) r(rolname)
  where n.nspname = 'public' and p.proname like 'svc\_%'
    and has_function_privilege(r.rolname, p.oid, 'execute');
  if v_bad is not null then
    raise exception 'service functions exposed to a browser role: %', v_bad;
  end if;
end $$;
