-- ============================================================
-- 0010 — READ SURFACES
--
-- Two families, with deliberately different privilege models:
--
--   catalog_*   — public. Owner rights (the default), because the
--                 VIEW is the column filter: a browser can read a
--                 machine's day rate but there is no view that
--                 exposes tenants.stripe_account_id, so no policy
--                 mistake can leak it.
--
--   op_*        — operator. security_invoker, so the RLS policies in
--                 0011 apply to the person reading. The operator app
--                 queries these with the staff member's own JWT.
-- ============================================================

-- ── public catalog ───────────────────────────────────────────

create view catalog_tenants as
  select
    t.id, t.slug, t.name, t.timezone, t.currency,
    t.brand, t.contact, t.allowed_origins,
    t.tax_rate_bps,
    t.multiday_threshold_days, t.multiday_discount_bps,
    t.sells_half_days, t.slot_times,
    t.availability_window_days,
    t.damage_waiver_enabled,
    t.cancellation_tiers,
    t.min_operator_age,
    t.hold_minutes
  from tenants t
  where t.active;

comment on view catalog_tenants is
  'Everything a booking surface legitimately needs and nothing else. Stripe account, platform fee and payment mode are absent by construction.';

create view catalog_machines as
  select
    m.id, m.tenant_id, m.code, m.display_name, m.make, m.model, m.model_year,
    m.category, m.seats, m.day_rate_cents, m.half_day_rate_cents,
    m.deposit_cents, m.damage_waiver_cents_per_day,
    m.specs, m.photos, m.blurb, m.flag, m.sort,
    m.location_id
  from machines m
  join tenants t on t.id = m.tenant_id
  where m.state = 'in_service' and t.active;

comment on view catalog_machines is
  'Only in_service units. A machine in maintenance is not merely unavailable — it is not in the catalogue at all.';

create view catalog_addons as
  select a.id, a.tenant_id, a.key, a.label, a.note, a.basis, a.unit_cents, a.max_quantity, a.sort
  from addons a
  join tenants t on t.id = a.tenant_id
  where a.active and t.active;

-- The exact text the customer is about to sign, served from the
-- database. The prototype kept it in a JS constant, which is how it
-- ended up shipping two different texts under one version string.
create view catalog_waiver_documents as
  select w.id, w.tenant_id, w.version, w.title, w.body, w.body_sha256, w.published_at
  from waiver_documents w
  join tenants t on t.id = w.tenant_id
  where w.published_at is not null and w.retired_at is null and t.active;

create view catalog_locations as
  select l.id, l.tenant_id, l.code, l.name, l.address, l.lat, l.lon
  from locations l
  join tenants t on t.id = l.tenant_id
  where l.active and t.active;

-- ── operator: the today board ────────────────────────────────
--
-- Priority one of the operator app. One row per booking with the
-- counter's whole question answered: are they paid, is the waiver
-- signed, how many machines, which ones.

create view op_booking_summary
with (security_invoker = true) as
  select
    b.id, b.tenant_id, b.code, b.status, b.source,
    b.start_date, b.end_date, b.rider_count,
    b.currency, b.total_cents, b.deposit_cents,
    b.paid_cents, b.refunded_cents, b.deposit_held_cents,
    (b.paid_cents - b.refunded_cents) as net_paid_cents,
    -- What the customer still owes. A cancelled or no-show booking
    -- owes nothing: whatever was captured has either been refunded
    -- or been forfeited under the policy, and both are settled. The
    -- naive total-minus-net would show a fully refunded cancellation
    -- as owing its entire value, in red, forever.
    (case
       when b.status in ('cancelled', 'no_show') then 0
       else b.total_cents - (b.paid_cents - b.refunded_cents)
     end) as balance_cents,
    b.hold_expires_at, b.confirmed_at, b.checked_out_at, b.returned_at,
    b.cancelled_at, b.cancellation_reason, b.customer_note, b.staff_note,
    b.created_at,
    c.id as customer_id, c.full_name as customer_name,
    c.email as customer_email, c.phone as customer_phone,
    exists (select 1 from waiver_signatures w where w.booking_id = b.id) as waiver_signed,
    (select count(*) from booking_items bi where bi.booking_id = b.id) as machine_count,
    (select coalesce(jsonb_agg(jsonb_build_object(
              'booking_item_id', bi.id,
              'machine_id', m.id,
              'code', m.code,
              'display_name', m.display_name,
              'category', m.category,
              'start_date', bi.start_date, 'start_slot', bi.start_slot,
              'end_date', bi.end_date, 'end_slot', bi.end_slot,
              'checkout_inspected', exists (
                select 1 from inspections i where i.booking_item_id = bi.id and i.phase = 'checkout'),
              'return_inspected', exists (
                select 1 from inspections i where i.booking_item_id = bi.id and i.phase = 'return')
            ) order by m.code), '[]'::jsonb)
     from booking_items bi join machines m on m.id = bi.machine_id
     where bi.booking_id = b.id) as items
  from bookings b
  join customers c on c.id = b.customer_id;

create view op_today
with (security_invoker = true) as
  select
    s.*,
    app.tenant_today(t.timezone) as tenant_today,
    (s.start_date = app.tenant_today(t.timezone)) as is_pickup_today,
    (s.end_date   = app.tenant_today(t.timezone)) as is_return_today,
    (s.status = 'checked_out' and s.end_date < app.tenant_today(t.timezone)) as is_overdue
  from op_booking_summary s
  join tenants t on t.id = s.tenant_id
  where s.status in ('pending_payment', 'confirmed', 'checked_out')
    and s.start_date <= app.tenant_today(t.timezone)
    and s.end_date   >= app.tenant_today(t.timezone) - 7;

comment on view op_today is
  'Pickups, returns and anything still out. Reaches seven days back so an overdue machine cannot fall off the board.';

-- ── operator: the reservation calendar ───────────────────────
-- Read-only machine × day grid in v1. No drag and drop: moving a
-- booking is reschedule_booking, which enforces policy, and a
-- calendar drag that silently skips that would be a lie.

create view op_calendar_cells
with (security_invoker = true) as
  select
    o.tenant_id,
    o.machine_id,
    d.day,
    d.slot,
    o.kind,
    o.id as occupancy_id,
    bi.booking_id,
    b.code as booking_code,
    b.status as booking_status,
    c.full_name as customer_name,
    o.note
  from machine_occupancy o
  cross join lateral app.span_days(o.span) d
  left join booking_items bi on bi.id = o.booking_item_id and o.kind = 'booking'
  left join bookings b on b.id = bi.booking_id
  left join customers c on c.id = b.customer_id;

-- ── operator: fleet ──────────────────────────────────────────

create view op_fleet
with (security_invoker = true) as
  select
    m.id, m.tenant_id, m.location_id, l.name as location_name,
    m.code, m.display_name, m.make, m.model, m.model_year,
    m.category, m.seats, m.state,
    m.day_rate_cents, m.half_day_rate_cents, m.deposit_cents,
    m.damage_waiver_cents_per_day,
    m.engine_hours, m.hours_at_last_service, m.service_interval_hours,
    (m.engine_hours - m.hours_at_last_service) as hours_since_service,
    (m.engine_hours - m.hours_at_last_service) >= m.service_interval_hours as service_due,
    m.photos, m.flag, m.sort,
    (select coalesce(jsonb_agg(jsonb_build_object(
              'start_month', w.start_month, 'start_day', w.start_day,
              'end_month', w.end_month, 'end_day', w.end_day, 'label', w.label,
              'scope', case when w.machine_id is not null then 'machine' else 'category' end)), '[]'::jsonb)
     from season_windows w
     where w.machine_id = m.id
        or (w.machine_id is null and w.category = m.category and w.tenant_id = m.tenant_id)
    ) as season_windows
  from machines m
  join locations l on l.id = m.location_id;

-- ── utilisation ──────────────────────────────────────────────
--
-- booked-days ÷ available-days. "Available" excludes days the unit
-- was out of season or blocked for maintenance, because counting
-- those against the machine turns a well-maintained fleet into a
-- badly performing one.

create or replace function app.utilization(p_tenant uuid, p_from date, p_to date)
returns table (
  machine_id uuid,
  code text,
  category machine_category,
  in_service boolean,
  window_days integer,
  season_days integer,
  blocked_days integer,
  available_days integer,
  booked_days integer,
  utilization_bps integer,
  rental_cents bigint
)
language sql stable
set search_path = ''
as $$
  with days as (
    select generate_series(p_from, p_to, interval '1 day')::date as d
  ),
  mach as (
    select m.id, m.code, m.category, (m.state = 'in_service') as in_service
    from public.machines m where m.tenant_id = p_tenant and m.state <> 'retired'
  ),
  cell as (
    select
      m.id, m.code, m.category, m.in_service, d.d,
      app.in_season(p_tenant, m.id, m.category, d.d) as seasonal,
      exists (
        select 1 from public.machine_occupancy o
        where o.machine_id = m.id and o.kind = 'booking'
          and o.span && int8range(app.day_index(d.d) * 2, app.day_index(d.d) * 2 + 2, '[)')
      ) as booked,
      exists (
        select 1 from public.machine_occupancy o
        where o.machine_id = m.id and o.kind in ('maintenance', 'seasonal', 'weather', 'other')
          and o.span && int8range(app.day_index(d.d) * 2, app.day_index(d.d) * 2 + 2, '[)')
      ) as blocked
    from mach m cross join days d
  ),
  agg as (
    select
      id, code, category, in_service,
      count(*)::int as window_days,
      count(*) filter (where seasonal)::int as season_days,
      count(*) filter (where blocked)::int as blocked_days,
      count(*) filter (where seasonal and not blocked and in_service)::int as available_days,
      count(*) filter (where booked)::int as booked_days
    from cell group by id, code, category, in_service
  )
  select
    a.id, a.code, a.category, a.in_service,
    a.window_days, a.season_days, a.blocked_days, a.available_days, a.booked_days,
    case when a.available_days = 0 then 0
         else ((a.booked_days::bigint * 10000) / a.available_days)::int end,
    coalesce((
      select sum(bi.line_rental_cents)::bigint
      from public.booking_items bi
      join public.bookings b on b.id = bi.booking_id
      where bi.machine_id = a.id
        and b.status not in ('cancelled', 'draft')
        and bi.start_date <= p_to and bi.end_date >= p_from
    ), 0)
  from agg a
  order by a.code
$$;

comment on function app.utilization(uuid, date, date) is
  'Denominator excludes out-of-season and blocked days on purpose: a fleet that services its machines should not read as an underperforming one.';

create or replace function public.utilization_report(
  p_tenant_slug text, p_from date, p_to date
) returns table (
  machine_id uuid, code text, category machine_category, in_service boolean,
  window_days integer, season_days integer, blocked_days integer,
  available_days integer, booked_days integer, utilization_bps integer,
  rental_cents bigint
)
language plpgsql stable security definer
set search_path = ''
as $$
declare t public.tenants;
begin
  t := app.tenant_by_slug(p_tenant_slug);
  if t.id is null or not app.is_staff(t.id) then
    raise exception 'not permitted' using errcode = 'insufficient_privilege';
  end if;
  return query select * from app.utilization(t.id, p_from, p_to);
end $$;

-- Rolling 90-day view for the operator app's default screen.
create view op_utilization_90d
with (security_invoker = true) as
  select m.tenant_id, u.*
  from (select distinct tenant_id from machines) m
  cross join lateral app.utilization(
    m.tenant_id,
    (current_date - 89),
    current_date
  ) u;

-- Category rollup: the number an owner actually asks for.
create view op_utilization_by_category_90d
with (security_invoker = true) as
  select
    tenant_id, category,
    count(*)::int as machines,
    sum(available_days)::int as available_days,
    sum(booked_days)::int as booked_days,
    case when sum(available_days) = 0 then 0
         else ((sum(booked_days)::bigint * 10000) / sum(available_days))::int end as utilization_bps,
    sum(rental_cents)::bigint as rental_cents
  from op_utilization_90d
  group by tenant_id, category;

-- ── the ledger, as an operator reads it ──────────────────────

create view op_payments
with (security_invoker = true) as
  select
    p.id, p.tenant_id, p.booking_id, b.code as booking_code,
    p.kind, p.purpose, p.amount_cents, p.currency,
    p.processor, p.processor_ref, p.note, p.occurred_at,
    s.display_name as staff_name
  from payment_events p
  join bookings b on b.id = p.booking_id
  left join staff_memberships s on s.id = p.staff_id;

create view op_booking_timeline
with (security_invoker = true) as
  select
    e.id, e.tenant_id, e.booking_id, e.at, e.kind,
    e.from_status, e.to_status, e.actor_kind, e.detail,
    s.display_name as staff_name
  from booking_events e
  left join staff_memberships s on s.id = e.actor_staff_id;
