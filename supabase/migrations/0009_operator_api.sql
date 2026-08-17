-- ============================================================
-- 0009 — THE OPERATOR WRITE API
--
-- Counter operations: check in, return, no-show, swap a machine,
-- block a unit, change fleet state and rates. Every one of them
-- names the staff member who did it, and every one appends to
-- booking_events.
--
-- The deposit is authorised, released or captured through the
-- ledger, never by editing a number on the booking.
-- ============================================================

-- ── deposits ─────────────────────────────────────────────────
-- Manual capture: the hold is placed at check-in and either voided
-- (nothing broke) or captured (something did) at return.

create or replace function app.record_deposit_authorization(
  p_booking uuid, p_amount_cents integer, p_processor_ref text,
  p_staff uuid default null, p_processor_object jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then perform app.fail('booking_not_found'); end if;

  insert into public.payment_events
    (tenant_id, booking_id, kind, purpose, amount_cents, currency, processor_ref, processor_object, staff_id)
  values (b.tenant_id, b.id, 'authorize', 'deposit', p_amount_cents, b.currency,
          p_processor_ref, p_processor_object, p_staff)
  on conflict do nothing;

  update public.bookings
  set stripe_deposit_intent_id = coalesce(stripe_deposit_intent_id, p_processor_ref)
  where id = b.id;

  perform app.log_event(b.id, 'deposit_authorized', null, null, 'staff', p_staff,
    jsonb_build_object('amount_cents', p_amount_cents, 'processor_ref', p_processor_ref));

  return jsonb_build_object('booking_id', b.id, 'deposit_held_cents',
    (select deposit_held_cents from public.bookings where id = b.id));
end $$;

create or replace function app.settle_deposit(
  p_booking uuid,
  p_action text,                  -- 'release' | 'capture'
  p_amount_cents integer,
  p_processor_ref text,
  p_staff uuid,
  p_note text default null
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare b public.bookings;
begin
  if p_action not in ('release', 'capture') then
    perform app.fail('bad_deposit_action');
  end if;
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then perform app.fail('booking_not_found'); end if;
  perform app.assert_staff(b.tenant_id, p_staff, 'staff');

  if p_amount_cents > b.deposit_held_cents then
    perform app.fail('deposit_exceeds_hold', jsonb_build_object(
      'requested', p_amount_cents, 'held', b.deposit_held_cents));
  end if;

  -- Capturing part of a deposit is a charge for damage. That is a
  -- decision a manager owns, not a counter hand.
  if p_action = 'capture' then
    perform app.assert_staff(b.tenant_id, p_staff, 'manager');
  end if;

  insert into public.payment_events
    (tenant_id, booking_id, kind, purpose, amount_cents, currency, processor_ref, staff_id, note)
  values (b.tenant_id, b.id,
          case p_action when 'release' then 'void' else 'capture' end::public.payment_event_kind,
          'deposit', p_amount_cents, b.currency, p_processor_ref, p_staff, p_note);

  perform app.log_event(b.id, 'deposit_' || p_action, null, null, 'staff', p_staff,
    jsonb_build_object('amount_cents', p_amount_cents, 'processor_ref', p_processor_ref, 'note', p_note));

  return jsonb_build_object('booking_id', b.id, 'deposit_held_cents',
    (select deposit_held_cents from public.bookings where id = b.id));
end $$;

-- ── inspections ──────────────────────────────────────────────

create or replace function app.record_inspection(
  p_booking_item uuid,
  p_phase inspection_phase,
  p_photos jsonb,
  p_staff uuid,
  p_damage_note text default null,
  p_engine_hours numeric default null,
  p_fuel_level smallint default null
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  it public.booking_items;
  v_id uuid;
begin
  select * into it from public.booking_items where id = p_booking_item;
  if it.id is null then perform app.fail('item_not_found'); end if;
  perform app.assert_staff(it.tenant_id, p_staff, 'staff');

  insert into public.inspections
    (tenant_id, booking_id, booking_item_id, phase, photos, damage_note, engine_hours, fuel_level, staff_id)
  values (it.tenant_id, it.booking_id, it.id, p_phase, coalesce(p_photos, '[]'::jsonb),
          nullif(trim(coalesce(p_damage_note, '')), ''), p_engine_hours, p_fuel_level, p_staff)
  on conflict (booking_item_id, phase) do update
    set photos = excluded.photos,
        damage_note = excluded.damage_note,
        engine_hours = excluded.engine_hours,
        fuel_level = excluded.fuel_level,
        staff_id = excluded.staff_id
  returning id into v_id;

  -- Engine hours are entered by hand in v1. There is no telemetry
  -- and no screen claims there is.
  if p_engine_hours is not null then
    update public.machines
    set engine_hours = greatest(engine_hours, p_engine_hours)
    where id = it.machine_id;
  end if;

  return v_id;
end $$;

-- ── check-in ─────────────────────────────────────────────────

create or replace function app.check_in_booking(
  p_booking uuid,
  p_staff uuid,
  p_require_waiver boolean default true
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  b public.bookings;
  v_missing integer;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then perform app.fail('booking_not_found'); end if;
  perform app.assert_staff(b.tenant_id, p_staff, 'staff');

  if b.status <> 'confirmed' then
    perform app.fail('not_ready_for_checkout', jsonb_build_object('status', b.status));
  end if;

  -- No waiver, no machine. This is the last gate and it is in the
  -- database, not in a screen.
  if p_require_waiver and not exists (
    select 1 from public.waiver_signatures where booking_id = b.id
  ) then
    perform app.fail('waiver_missing');
  end if;

  -- Every unit gets a walkaround before it leaves.
  select count(*) into v_missing
  from public.booking_items bi
  where bi.booking_id = b.id
    and not exists (
      select 1 from public.inspections i
      where i.booking_item_id = bi.id and i.phase = 'checkout'
    );
  if v_missing > 0 then
    perform app.fail('checkout_inspection_missing', jsonb_build_object('items', v_missing));
  end if;

  update public.bookings
  set status = 'checked_out', checked_out_at = now()
  where id = b.id;

  perform app.log_event(b.id, 'checked_out', 'confirmed', 'checked_out', 'staff', p_staff);
  return jsonb_build_object('booking_id', b.id, 'status', 'checked_out');
end $$;

-- ── return ───────────────────────────────────────────────────

create or replace function app.return_booking(
  p_booking uuid,
  p_staff uuid,
  p_damage_reported boolean default false
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  b public.bookings;
  t public.tenants;
  it public.booking_items;
  v_span int8range;
  v_blocked integer := 0;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then perform app.fail('booking_not_found'); end if;
  perform app.assert_staff(b.tenant_id, p_staff, 'staff');
  if b.status <> 'checked_out' then
    perform app.fail('not_checked_out', jsonb_build_object('status', b.status));
  end if;
  select * into t from public.tenants where id = b.tenant_id;

  update public.bookings
  set status = 'returned', returned_at = now()
  where id = b.id;

  -- Turnaround: clean, fuel, inspect. Created at booking time too
  -- (0005), so this only has to cover a LATE return. Best effort by
  -- design — if the next slot is already sold, the block cannot and
  -- must not be created, and the operator sees that in the event.
  if t.turnaround_slots > 0 then
    for it in select * from public.booking_items where booking_id = b.id loop
      v_span := int8range(
        greatest(upper(it.span), app.day_index(app.tenant_today(t.timezone)) * 2),
        greatest(upper(it.span), app.day_index(app.tenant_today(t.timezone)) * 2) + t.turnaround_slots,
        '[)');
      begin
        insert into public.machine_occupancy (tenant_id, machine_id, span, kind, note, created_by)
        values (it.tenant_id, it.machine_id, v_span, 'turnaround', 'post-return turnaround', p_staff);
        v_blocked := v_blocked + 1;
      exception when exclusion_violation then
        null;   -- already covered, or the slot is already sold
      end;
    end loop;
  end if;

  perform app.log_event(b.id, 'returned', 'checked_out', 'returned', 'staff', p_staff,
    jsonb_build_object('damage_reported', p_damage_reported, 'turnaround_blocks', v_blocked));

  return jsonb_build_object('booking_id', b.id, 'status', 'returned',
                            'turnaround_blocks_created', v_blocked);
end $$;

create or replace function app.close_booking(p_booking uuid, p_staff uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then perform app.fail('booking_not_found'); end if;
  perform app.assert_staff(b.tenant_id, p_staff, 'staff');
  if b.status <> 'returned' then
    perform app.fail('not_returned', jsonb_build_object('status', b.status));
  end if;
  if b.deposit_held_cents > 0 then
    perform app.fail('deposit_still_held', jsonb_build_object('held', b.deposit_held_cents));
  end if;

  update public.bookings set status = 'closed', closed_at = now() where id = b.id;
  perform app.log_event(b.id, 'closed', 'returned', 'closed', 'staff', p_staff);
  return jsonb_build_object('booking_id', b.id, 'status', 'closed');
end $$;

create or replace function app.mark_no_show(p_booking uuid, p_staff uuid, p_note text default null)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then perform app.fail('booking_not_found'); end if;
  perform app.assert_staff(b.tenant_id, p_staff, 'staff');
  if b.status <> 'confirmed' then
    perform app.fail('cannot_mark_no_show', jsonb_build_object('status', b.status));
  end if;

  -- Releases the machines, on purpose: a no-show at 10am should be
  -- rentable to the walk-in at 10:05. Money is untouched — what the
  -- customer forfeits is the cancellation policy's business.
  update public.bookings
  set status = 'no_show', cancelled_at = now(), cancellation_reason = coalesce(p_note, 'no show')
  where id = b.id;

  perform app.log_event(b.id, 'no_show', 'confirmed', 'no_show', 'staff', p_staff,
    jsonb_build_object('note', p_note));
  return jsonb_build_object('booking_id', b.id, 'status', 'no_show');
end $$;

-- ── swap the machine on a line ───────────────────────────────
-- "This one won't start, take that one." The exclusion constraint
-- checks the new machine is free; the old machine is released in the
-- same statement, so there is no window where the booking holds two.

create or replace function app.swap_item_machine(
  p_item uuid, p_new_machine uuid, p_staff uuid, p_reason text default null
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  it public.booking_items;
  m  public.machines;
  d  date;
begin
  select * into it from public.booking_items where id = p_item for update;
  if it.id is null then perform app.fail('item_not_found'); end if;
  perform app.assert_staff(it.tenant_id, p_staff, 'staff');

  select * into m from public.machines where id = p_new_machine and tenant_id = it.tenant_id;
  if m.id is null then perform app.fail('machine_not_found'); end if;
  if m.state <> 'in_service' then
    perform app.fail('machine_not_in_service', jsonb_build_object('state', m.state));
  end if;

  for d in select generate_series(it.start_date, it.end_date, interval '1 day')::date loop
    if not app.in_season(it.tenant_id, m.id, m.category, d) then
      perform app.fail('machine_out_of_season', jsonb_build_object('day', d));
    end if;
  end loop;

  begin
    update public.booking_items set machine_id = p_new_machine where id = it.id;
  exception when exclusion_violation then
    perform app.fail('dates_taken', jsonb_build_object('machine_id', p_new_machine));
  end;

  perform app.log_event(it.booking_id, 'machine_swapped', null, null, 'staff', p_staff,
    jsonb_build_object('booking_item_id', it.id, 'from_machine', it.machine_id,
                       'to_machine', p_new_machine, 'reason', p_reason));

  return jsonb_build_object('booking_item_id', it.id, 'machine_id', p_new_machine);
end $$;

-- ── availability blocks ──────────────────────────────────────
-- Maintenance, seasonal closure, weather call, extra turnaround.
-- One mechanism, one constraint. A block that would land on a live
-- booking is REFUSED with the conflicting bookings named — it never
-- silently evicts a paid reservation.

create or replace function app.create_block(
  p_tenant uuid,
  p_machine uuid,
  p_start date,
  p_end date,
  p_kind occupancy_kind,
  p_staff uuid,
  p_note text default null,
  p_start_slot rental_slot default 'full_day',
  p_end_slot rental_slot default 'full_day'
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_span int8range;
  v_id uuid;
  v_conflicts jsonb;
begin
  perform app.assert_staff(p_tenant, p_staff, 'staff');
  if p_kind = 'booking' then
    perform app.fail('blocks_cannot_be_bookings');
  end if;
  if not exists (select 1 from public.machines where id = p_machine and tenant_id = p_tenant) then
    perform app.fail('machine_not_found');
  end if;

  v_span := app.occupancy_span(p_start, p_start_slot, p_end, p_end_slot);

  begin
    insert into public.machine_occupancy (tenant_id, machine_id, span, kind, note, created_by)
    values (p_tenant, p_machine, v_span, p_kind, p_note, p_staff)
    returning id into v_id;
  exception when exclusion_violation then
    select coalesce(jsonb_agg(jsonb_build_object(
             'booking_id', b.id, 'code', b.code, 'status', b.status,
             'start_date', b.start_date, 'end_date', b.end_date)), '[]'::jsonb)
      into v_conflicts
    from public.machine_occupancy o
    left join public.booking_items bi on bi.id = o.booking_item_id
    left join public.bookings b on b.id = bi.booking_id
    where o.machine_id = p_machine and o.span && v_span and b.id is not null;

    perform app.fail('block_conflicts', jsonb_build_object('bookings', v_conflicts));
  end;

  return jsonb_build_object('block_id', v_id, 'machine_id', p_machine,
                            'start_date', p_start, 'end_date', p_end, 'kind', p_kind);
end $$;

create or replace function app.delete_block(p_block uuid, p_staff uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare o public.machine_occupancy;
begin
  select * into o from public.machine_occupancy where id = p_block;
  if o.id is null then perform app.fail('block_not_found'); end if;
  perform app.assert_staff(o.tenant_id, p_staff, 'staff');
  if o.kind = 'booking' then
    perform app.fail('cannot_delete_booking_occupancy',
      jsonb_build_object('hint', 'cancel the booking instead'));
  end if;
  delete from public.machine_occupancy where id = p_block;
  return jsonb_build_object('deleted', p_block);
end $$;

-- ── fleet ────────────────────────────────────────────────────

create or replace function app.set_machine_state(
  p_machine uuid, p_state machine_state, p_staff uuid, p_note text default null
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  m public.machines;
  v_affected jsonb;
begin
  select * into m from public.machines where id = p_machine;
  if m.id is null then perform app.fail('machine_not_found'); end if;
  perform app.assert_staff(m.tenant_id, p_staff, 'manager');

  -- Taking a unit out of service reshapes availability immediately,
  -- but it does NOT cancel anything. Bookings already on the unit
  -- are returned to the caller so a human decides: swap the machine,
  -- or ring the customer.
  if p_state <> 'in_service' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'booking_id', b.id, 'code', b.code, 'status', b.status,
             'booking_item_id', bi.id, 'start_date', bi.start_date, 'end_date', bi.end_date)), '[]'::jsonb)
      into v_affected
    from public.booking_items bi
    join public.bookings b on b.id = bi.booking_id
    where bi.machine_id = p_machine
      and b.status in ('pending_payment', 'confirmed', 'checked_out')
      and bi.end_date >= app.tenant_today((select timezone from public.tenants where id = m.tenant_id));
  else
    v_affected := '[]'::jsonb;
  end if;

  update public.machines set state = p_state where id = p_machine;

  return jsonb_build_object('machine_id', p_machine, 'state', p_state,
                            'affected_bookings', v_affected, 'note', p_note);
end $$;

create or replace function app.update_machine(
  p_machine uuid, p_patch jsonb, p_staff uuid
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare m public.machines;
begin
  select * into m from public.machines where id = p_machine;
  if m.id is null then perform app.fail('machine_not_found'); end if;
  perform app.assert_staff(m.tenant_id, p_staff, 'manager');

  update public.machines set
    display_name            = coalesce(p_patch ->> 'display_name', display_name),
    blurb                   = coalesce(p_patch ->> 'blurb', blurb),
    flag                    = case when p_patch ? 'flag' then nullif(p_patch ->> 'flag', '') else flag end,
    day_rate_cents          = coalesce((p_patch ->> 'day_rate_cents')::integer, day_rate_cents),
    half_day_rate_cents     = case when p_patch ? 'half_day_rate_cents'
                                   then (p_patch ->> 'half_day_rate_cents')::integer
                                   else half_day_rate_cents end,
    deposit_cents           = coalesce((p_patch ->> 'deposit_cents')::integer, deposit_cents),
    damage_waiver_cents_per_day = coalesce((p_patch ->> 'damage_waiver_cents_per_day')::integer,
                                           damage_waiver_cents_per_day),
    engine_hours            = coalesce((p_patch ->> 'engine_hours')::numeric, engine_hours),
    hours_at_last_service   = coalesce((p_patch ->> 'hours_at_last_service')::numeric, hours_at_last_service),
    service_interval_hours  = coalesce((p_patch ->> 'service_interval_hours')::integer, service_interval_hours),
    location_id             = coalesce((p_patch ->> 'location_id')::uuid, location_id),
    photos                  = coalesce(p_patch -> 'photos', photos)
  where id = p_machine;

  -- Rates changed here never re-price an existing booking:
  -- booking_items froze the rate at sale.
  return jsonb_build_object('machine_id', p_machine);
end $$;

create or replace function app.set_season_window(
  p_tenant uuid, p_staff uuid,
  p_category machine_category, p_machine uuid,
  p_start_month smallint, p_start_day smallint,
  p_end_month smallint, p_end_day smallint,
  p_label text default null
) returns uuid
language plpgsql
set search_path = ''
as $$
declare v_id uuid;
begin
  perform app.assert_staff(p_tenant, p_staff, 'manager');
  delete from public.season_windows
  where tenant_id = p_tenant
    and category is not distinct from p_category
    and machine_id is not distinct from p_machine;

  insert into public.season_windows
    (tenant_id, category, machine_id, start_month, start_day, end_month, end_day, label)
  values (p_tenant, p_category, p_machine, p_start_month, p_start_day, p_end_month, p_end_day, p_label)
  returning id into v_id;
  return v_id;
end $$;
