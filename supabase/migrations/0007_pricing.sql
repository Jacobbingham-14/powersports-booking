-- ============================================================
-- 0007 — PRICING
--
-- The database is the pricing authority. The browser computes the
-- same numbers so the customer sees a live total while choosing,
-- but the server re-prices from these rows at write time and
-- refuses the booking if the client's total disagrees by a single
-- cent. That check is what makes a tampered or merely stale client
-- harmless.
--
-- v1 has exactly two levers: the machine's day rate, and a
-- multi-day discount whose threshold and percentage are tenant
-- config. Weekend surge, holiday pricing, early-bird and
-- last-minute are deliberately absent — see docs/DECISIONS.md.
--
-- All arithmetic is integer cents and basis points. There is no
-- float anywhere in this file and there must never be.
-- ============================================================

-- Rental for one line: whole days at the day rate, a trailing or
-- leading half-day at the half-day rate. A tenant that has not set a
-- half-day rate gets half the day rate, rounded UP, so half a day is
-- never cheaper than the operator intended.
create or replace function app.line_rental_cents(
  p_span int8range,
  p_day_rate integer,
  p_half_rate integer
) returns integer
-- Deliberately NOT strict: a null half-day rate is the normal case
-- and means "half of the day rate", which the coalesce below has to
-- be reached to apply.
language sql immutable parallel safe
set search_path = ''
as $$
  select case when p_span is null or p_day_rate is null then null else (
    ((upper(p_span) - lower(p_span)) / 2) * p_day_rate
    + ((upper(p_span) - lower(p_span)) % 2)
      * coalesce(p_half_rate, (p_day_rate + 1) / 2)
  )::integer end
$$;

comment on function app.line_rental_cents(int8range, integer, integer) is
  'Whole days at the day rate plus any odd half-slot at the half-day rate. v1 only ever passes whole days; half-days need no pricing change.';

create or replace function app.platform_fee_cents(p_tenant tenants, p_subtotal integer)
returns integer
language sql immutable strict parallel safe
set search_path = ''
as $$
  select (app.apply_bps(p_subtotal, p_tenant.platform_fee_bps)
          + p_tenant.platform_fee_flat_cents)::integer
$$;

comment on function app.platform_fee_cents(tenants, integer) is
  'TODO(decision:platform-fee) Defaults to zero for every tenant. No caller assumes a fee exists; a fee of 0 is simply omitted from the Stripe call.';

-- ============================================================
-- app.price_booking — the authority.
--
-- p_lines:  [{"machine_id":uuid,"start_date":date,"start_slot":slot,
--             "end_date":date,"end_slot":slot}, …]
-- p_addons: [{"key":"helmets","quantity":2}, …]
-- ============================================================
create or replace function app.price_booking(
  p_tenant uuid,
  p_lines  jsonb,
  p_riders integer,
  p_addons jsonb default '[]'::jsonb,
  p_damage_waiver boolean default false
) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  t              public.tenants;
  v_items        jsonb := '[]'::jsonb;
  v_addon_lines  jsonb := '[]'::jsonb;
  v_rental       integer := 0;
  v_damage       integer := 0;
  v_deposit      integer := 0;
  v_addons       integer := 0;
  v_discount     integer := 0;
  v_subtotal     integer := 0;
  v_tax          integer := 0;
  v_trip_days    integer := 0;
  v_riders       integer := greatest(coalesce(p_riders, 1), 1);
  ln             jsonb;
  m              public.machines;
  a              public.addons;
  v_span         int8range;
  v_days         integer;
  v_line         integer;
  v_line_damage  integer;
  v_qty          integer;
  v_amount       integer;
  v_all_days     bigint[] := '{}';
begin
  select * into t from public.tenants where id = p_tenant;
  if t.id is null then
    raise exception 'unknown tenant' using errcode = 'no_data_found';
  end if;

  if p_lines is null or jsonb_array_length(p_lines) = 0 then
    raise exception 'a booking needs at least one machine' using errcode = 'check_violation';
  end if;

  -- ── per-machine lines ──────────────────────────────────────
  for ln in select * from jsonb_array_elements(p_lines) loop
    select * into m
    from public.machines
    where id = (ln ->> 'machine_id')::uuid and tenant_id = p_tenant;

    if m.id is null then
      raise exception 'machine % is not in this fleet', ln ->> 'machine_id'
        using errcode = 'foreign_key_violation';
    end if;

    v_span := app.occupancy_span(
      (ln ->> 'start_date')::date,
      coalesce((ln ->> 'start_slot')::public.rental_slot, 'full_day'),
      (ln ->> 'end_date')::date,
      coalesce((ln ->> 'end_slot')::public.rental_slot, 'full_day')
    );

    if isempty(v_span) or upper(v_span) <= lower(v_span) then
      raise exception 'that date range is empty' using errcode = 'check_violation';
    end if;

    if not t.sells_half_days
       and (lower(v_span) % 2 <> 0 or upper(v_span) % 2 <> 0) then
      raise exception 'this operator sells whole days only' using errcode = 'check_violation';
    end if;

    v_days := app.span_day_count(v_span);
    v_line := app.line_rental_cents(v_span, m.day_rate_cents, m.half_day_rate_cents);

    v_line_damage := 0;
    if p_damage_waiver and t.damage_waiver_enabled then
      v_line_damage := m.damage_waiver_cents_per_day * v_days;
    end if;

    v_rental  := v_rental + v_line;
    v_damage  := v_damage + v_line_damage;
    v_deposit := v_deposit + m.deposit_cents;

    select array_agg(distinct d) into v_all_days
    from (
      select unnest(v_all_days) as d
      union
      select lower(v_span) / 2 + g from generate_series(0, v_days - 1) g
    ) u;

    v_items := v_items || jsonb_build_object(
      'machine_id',          m.id,
      'code',                m.code,
      'display_name',        m.display_name,
      'category',            m.category,
      'start_date',          (ln ->> 'start_date')::date,
      'start_slot',          coalesce(ln ->> 'start_slot', 'full_day'),
      'end_date',            (ln ->> 'end_date')::date,
      'end_slot',            coalesce(ln ->> 'end_slot', 'full_day'),
      'day_rate_cents',      m.day_rate_cents,
      'rental_days',         v_days,
      'line_rental_cents',   v_line,
      'damage_waiver_cents', v_line_damage,
      'deposit_cents',       m.deposit_cents
    );
  end loop;

  -- Trip length = distinct calendar days the booking touches, so
  -- three machines for two days is a two-day trip, not six.
  v_trip_days := coalesce(array_length(v_all_days, 1), 0);

  -- ── multi-day discount ─────────────────────────────────────
  if t.multiday_discount_bps > 0 and v_trip_days >= t.multiday_threshold_days then
    v_discount := app.apply_bps(v_rental, t.multiday_discount_bps)::integer;
  end if;

  -- ── add-ons ────────────────────────────────────────────────
  for ln in select * from jsonb_array_elements(coalesce(p_addons, '[]'::jsonb)) loop
    select * into a
    from public.addons
    where tenant_id = p_tenant and key = (ln ->> 'key') and active;

    if a.id is null then
      raise exception 'add-on % is not offered', ln ->> 'key'
        using errcode = 'foreign_key_violation';
    end if;

    v_qty := greatest(coalesce((ln ->> 'quantity')::integer, 1), 1);
    if v_qty > a.max_quantity then
      raise exception 'at most % of %', a.max_quantity, a.label
        using errcode = 'check_violation';
    end if;

    v_amount := a.unit_cents * v_qty
              * case a.basis when 'per_trip' then 1 else v_trip_days end
              * case a.basis when 'per_rider_day' then v_riders else 1 end;

    v_addons := v_addons + v_amount;
    v_addon_lines := v_addon_lines || jsonb_build_object(
      'addon_id',     a.id,
      'key',          a.key,
      'label',        a.label,
      'basis',        a.basis,
      'unit_cents',   a.unit_cents,
      'quantity',     v_qty,
      'amount_cents', v_amount
    );
  end loop;

  v_subtotal := v_rental - v_discount + v_damage + v_addons;
  v_tax      := app.apply_bps(v_subtotal, t.tax_rate_bps)::integer;

  return jsonb_build_object(
    'currency',            t.currency,
    'trip_days',           v_trip_days,
    'riders',              v_riders,
    'items',               v_items,
    'addons',              v_addon_lines,
    'rental_cents',        v_rental,
    'discount_cents',      v_discount,
    'discount_bps',        case when v_discount > 0 then t.multiday_discount_bps else 0 end,
    'damage_waiver_cents', v_damage,
    'addons_cents',        v_addons,
    'subtotal_cents',      v_subtotal,
    'tax_bps',             t.tax_rate_bps,
    'tax_cents',           v_tax,
    'total_cents',         v_subtotal + v_tax,
    'deposit_cents',       v_deposit
  );
end $$;

comment on function app.price_booking(uuid, jsonb, integer, jsonb, boolean) is
  'The single pricing authority. The browser mirrors it for live display; create_booking re-runs it and rejects any client total that disagrees.';

-- Public wrapper: a browser may ask for a price without being able
-- to read the rate table, and cannot ask about another tenant.
create or replace function public.quote_booking(
  p_tenant_slug text,
  p_lines jsonb,
  p_riders integer default 1,
  p_addons jsonb default '[]'::jsonb,
  p_damage_waiver boolean default false
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare t public.tenants;
begin
  t := app.tenant_by_slug(p_tenant_slug);
  if t.id is null then
    raise exception 'unknown tenant %', p_tenant_slug using errcode = 'no_data_found';
  end if;
  return app.price_booking(t.id, p_lines, p_riders, p_addons, p_damage_waiver);
end $$;

-- ============================================================
-- CANCELLATION REFUNDS
--
-- Tiers are tenant config and the defaults are PLACEHOLDERS. The
-- maths, however, is real: refunds are computed in cents from what
-- was actually captured, never from the quoted total, so a partially
-- refunded booking cannot be refunded past zero.
-- ============================================================

create or replace function app.refund_bps_for(t tenants, p_pickup_at timestamptz, p_now timestamptz default now())
returns integer
language sql stable
set search_path = ''
as $$
  select coalesce(
    (select (tier ->> 'refund_bps')::integer
     from jsonb_array_elements(t.cancellation_tiers) tier
     where extract(epoch from (p_pickup_at - p_now)) / 3600.0 >= (tier ->> 'hours_before')::numeric
     order by (tier ->> 'hours_before')::numeric desc
     limit 1),
    0);
$$;

-- The instant a booking's first machine is due to be picked up, in
-- the tenant's timezone. Cancellation windows measure against this,
-- not against midnight and not against the customer's clock.
create or replace function app.booking_pickup_at(p_booking uuid)
returns timestamptz
language sql stable
set search_path = ''
as $$
  select app.tenant_instant(
           t.timezone,
           b.start_date,
           ((t.slot_times -> coalesce(
               (select bi.start_slot::text from public.booking_items bi
                where bi.booking_id = b.id order by bi.start_date, bi.start_slot limit 1),
               'full_day') ->> 'start'))::time)
  from public.bookings b
  join public.tenants t on t.id = b.tenant_id
  where b.id = p_booking
$$;

create or replace function app.cancellation_preview(p_booking uuid, p_now timestamptz default now())
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  b public.bookings;
  t public.tenants;
  v_pickup timestamptz;
  v_bps integer;
  v_net integer;
  v_refund integer;
begin
  select * into b from public.bookings where id = p_booking;
  if b.id is null then
    raise exception 'booking not found' using errcode = 'no_data_found';
  end if;
  select * into t from public.tenants where id = b.tenant_id;

  v_pickup := app.booking_pickup_at(p_booking);
  v_bps    := app.refund_bps_for(t, v_pickup, p_now);

  -- Refund against what was actually taken, less anything already
  -- given back. Never against the quote.
  v_net    := greatest(b.paid_cents - b.refunded_cents, 0);
  v_refund := least(app.apply_bps(v_net, v_bps)::integer, v_net);

  return jsonb_build_object(
    'pickup_at',        v_pickup,
    'hours_remaining',  round(extract(epoch from (v_pickup - p_now)) / 3600.0, 2),
    'refund_bps',       v_bps,
    'paid_cents',       b.paid_cents,
    'already_refunded_cents', b.refunded_cents,
    'refund_cents',     v_refund,
    'forfeit_cents',    v_net - v_refund,
    'policy_is_placeholder', true   -- TODO(decision:cancellation-windows)
  );
end $$;

create or replace function public.preview_cancellation(p_booking_code text, p_tenant_slug text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  t public.tenants;
  b public.bookings;
begin
  t := app.tenant_by_slug(p_tenant_slug);
  select * into b from public.bookings
  where tenant_id = t.id and code = upper(p_booking_code);
  if b.id is null then
    raise exception 'booking not found' using errcode = 'no_data_found';
  end if;
  -- A customer may only preview their own booking.
  if not exists (
    select 1 from public.customers c
    where c.id = b.customer_id and c.auth_user_id = auth.uid()
  ) and not app.is_staff(t.id) then
    raise exception 'not permitted' using errcode = 'insufficient_privilege';
  end if;
  return app.cancellation_preview(b.id);
end $$;
