-- ============================================================
-- 0008 — THE BOOKING WRITE API
--
-- Every write to a booking in this system goes through one of these
-- functions. No client ever PATCHes a table: the prototype let a
-- customer PATCH bookings.status to 'cancelled' with the publishable
-- key, and that class of bug is made structurally impossible here by
-- granting no write privilege on any table to anyone.
--
-- These are granted to service_role only (see 0011). The Edge
-- Functions in supabase/functions/ hold the service key, verify the
-- caller's identity themselves, and call in.
--
-- Errors are raised with a stable machine-readable MESSAGE and a
-- jsonb DETAIL. The customer-facing copy for each lives in the
-- client, so the database never dictates prose.
-- ============================================================

create or replace function app.fail(p_code text, p_detail jsonb default '{}'::jsonb)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception '%', p_code
    using errcode = 'P0001', detail = p_detail::text;
end $$;

-- A booking code that is not already taken for this tenant.
create or replace function app.next_booking_code(p_tenant uuid, p_prefix text)
returns text
language plpgsql
set search_path = ''
as $$
declare v_code text;
begin
  for i in 1 .. 40 loop
    v_code := app.generate_code(p_prefix);
    if not exists (select 1 from public.bookings where tenant_id = p_tenant and code = v_code) then
      return v_code;
    end if;
  end loop;
  raise exception 'could not mint a unique booking code';
end $$;

-- ============================================================
-- create_booking
--
-- Creates the whole order in ONE transaction: customer, header,
-- items, add-ons, riders, waiver signature. Either the machines are
-- held and the waiver is on file, or nothing happened.
--
-- The booking is born pending_payment. It becomes confirmed only
-- when a payment intent succeeds (confirm_booking_payment), and if
-- the customer wanders off, the expiry job releases the machines.
--
-- The counter uses the same function. payload.actor = {"kind":
-- "staff","staff_id":…} lets an operator write a booking straight to
-- confirmed (paid at the till, invoiced, comped) and defer the
-- waiver to check-in. One implementation, so a manual booking can
-- never be priced or held differently from a web one.
-- ============================================================
create or replace function app.create_booking(p_payload jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  t             public.tenants;
  v_pricing     jsonb;
  v_customer    uuid;
  v_booking     uuid;
  v_code        text;
  v_item        jsonb;
  v_addon       jsonb;
  v_rider       jsonb;
  v_client_total integer := (p_payload ->> 'client_total_cents')::integer;
  v_idem        text := nullif(p_payload ->> 'idempotency_key', '');
  v_existing    public.bookings;
  v_email       text := lower(trim(p_payload -> 'customer' ->> 'email'));
  v_riders      integer := greatest(coalesce((p_payload ->> 'rider_count')::integer, 1), 1);
  v_doc         public.waiver_documents;
  v_min_age     integer;
  v_today       date;
  v_item_id     uuid;
  v_actor_kind  text := coalesce(p_payload -> 'actor' ->> 'kind', 'customer');
  v_staff       uuid := nullif(p_payload -> 'actor' ->> 'staff_id', '')::uuid;
  v_status      public.booking_status;
  v_has_waiver  boolean;
begin
  t := app.tenant_by_slug(p_payload ->> 'tenant_slug');
  if t.id is null then
    perform app.fail('unknown_tenant');
  end if;

  if v_actor_kind = 'staff' then
    perform app.assert_staff(t.id, v_staff, 'staff');
  end if;

  -- A booking taken at the counter may be born confirmed; one taken
  -- on the web never is.
  v_status := case
    when v_actor_kind = 'staff' and coalesce(p_payload ->> 'initial_status', '') = 'confirmed'
      then 'confirmed'::public.booking_status
    else 'pending_payment'::public.booking_status
  end;

  -- ── idempotency ────────────────────────────────────────────
  if v_idem is not null then
    select * into v_existing from public.bookings
    where tenant_id = t.id and idempotency_key = v_idem;
    if v_existing.id is not null then
      return jsonb_build_object(
        'booking_id', v_existing.id, 'code', v_existing.code,
        'status', v_existing.status, 'total_cents', v_existing.total_cents,
        'hold_expires_at', v_existing.hold_expires_at, 'replayed', true);
    end if;
  end if;

  if v_email is null or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]{2,}$' then
    perform app.fail('invalid_email');
  end if;

  -- ── re-price from the database ─────────────────────────────
  v_pricing := app.price_booking(
    t.id,
    p_payload -> 'lines',
    v_riders,
    coalesce(p_payload -> 'addons', '[]'::jsonb),
    coalesce((p_payload ->> 'damage_waiver')::boolean, false)
  );

  -- The client's arithmetic is checked, never trusted. A stale tab
  -- or a tampered payload fails here rather than undercharging.
  -- Staff at the counter are not quoting from a stale page, so they
  -- may omit it entirely; they cannot supply a WRONG one.
  if v_client_total is null then
    if v_actor_kind <> 'staff' then
      perform app.fail('price_changed', jsonb_build_object(
        'client_total_cents', null,
        'server_total_cents', (v_pricing ->> 'total_cents')::integer,
        'pricing', v_pricing));
    end if;
  elsif v_client_total <> (v_pricing ->> 'total_cents')::integer then
    perform app.fail('price_changed', jsonb_build_object(
      'client_total_cents', v_client_total,
      'server_total_cents', (v_pricing ->> 'total_cents')::integer,
      'pricing', v_pricing));
  end if;

  -- ── the waiver must exist BEFORE any money is asked for ────
  -- This is the server-side half of "waiver before payment". The
  -- browser's three gates are UX; this is the rule. A counter
  -- booking may defer it to check-in, and check_in_booking refuses
  -- to hand over a machine without it.
  v_has_waiver := coalesce(p_payload -> 'waiver' ->> 'signature_path', '') <> '';

  if v_has_waiver then
    select * into v_doc from public.waiver_documents
    where id = (p_payload -> 'waiver' ->> 'document_id')::uuid;
    if v_doc.id is null or v_doc.tenant_id <> t.id or v_doc.published_at is null then
      perform app.fail('waiver_document_invalid');
    end if;
  elsif v_actor_kind <> 'staff' then
    perform app.fail('waiver_signature_missing');
  end if;

  -- ── customer, scoped to this tenant ────────────────────────
  insert into public.customers (tenant_id, full_name, email, phone, auth_user_id)
  values (t.id,
          trim(p_payload -> 'customer' ->> 'full_name'),
          v_email,
          nullif(trim(coalesce(p_payload -> 'customer' ->> 'phone', '')), ''),
          nullif(p_payload -> 'customer' ->> 'auth_user_id', '')::uuid)
  on conflict (tenant_id, lower(email)) do update
    set full_name = excluded.full_name,
        phone     = coalesce(excluded.phone, public.customers.phone),
        auth_user_id = coalesce(excluded.auth_user_id, public.customers.auth_user_id)
  returning id into v_customer;

  -- ── header ─────────────────────────────────────────────────
  v_code := app.next_booking_code(t.id, coalesce(t.brand ->> 'code_prefix', upper(left(t.slug, 3))));

  insert into public.bookings (
    tenant_id, code, customer_id, status, source, rider_count, currency,
    rental_cents, addons_cents, damage_waiver_cents, discount_cents,
    tax_cents, total_cents, deposit_cents,
    hold_expires_at, idempotency_key, customer_note, created_by_staff, confirmed_at
  ) values (
    t.id, v_code, v_customer, v_status,
    coalesce(p_payload ->> 'source', case when v_actor_kind = 'staff' then 'operator' else 'web' end),
    v_riders, t.currency,
    (v_pricing ->> 'rental_cents')::integer,
    (v_pricing ->> 'addons_cents')::integer,
    (v_pricing ->> 'damage_waiver_cents')::integer,
    (v_pricing ->> 'discount_cents')::integer,
    (v_pricing ->> 'tax_cents')::integer,
    (v_pricing ->> 'total_cents')::integer,
    (v_pricing ->> 'deposit_cents')::integer,
    case when v_status = 'pending_payment'
         then now() + make_interval(mins => t.hold_minutes) end,
    v_idem,
    nullif(trim(coalesce(p_payload ->> 'customer_note', '')), ''),
    v_staff,
    case when v_status = 'confirmed' then now() end
  ) returning id into v_booking;

  -- ── items: this is where inventory is actually taken ───────
  v_today := app.tenant_today(t.timezone);
  begin
    for v_item in select * from jsonb_array_elements(v_pricing -> 'items') loop
      -- Customers cannot book yesterday. Staff can: the counter
      -- genuinely needs to write down the walk-in who left an hour
      -- ago, and refusing that just moves the record off-system.
      if (v_item ->> 'start_date')::date < v_today and v_actor_kind <> 'staff' then
        perform app.fail('dates_in_past');
      end if;

      insert into public.booking_items (
        tenant_id, booking_id, machine_id,
        start_date, start_slot, end_date, end_slot,
        day_rate_cents, rental_days, line_rental_cents,
        damage_waiver_cents, deposit_cents
      ) values (
        t.id, v_booking, (v_item ->> 'machine_id')::uuid,
        (v_item ->> 'start_date')::date, (v_item ->> 'start_slot')::public.rental_slot,
        (v_item ->> 'end_date')::date,   (v_item ->> 'end_slot')::public.rental_slot,
        (v_item ->> 'day_rate_cents')::integer,
        (v_item ->> 'rental_days')::integer,
        (v_item ->> 'line_rental_cents')::integer,
        (v_item ->> 'damage_waiver_cents')::integer,
        (v_item ->> 'deposit_cents')::integer
      ) returning id into v_item_id;

      -- Seasonal and out-of-service checks. The exclusion constraint
      -- has already ruled out overlaps by this point.
      if not exists (
        select 1 from public.machines m
        where m.id = (v_item ->> 'machine_id')::uuid and m.state = 'in_service'
      ) then
        perform app.fail('machine_unavailable',
          jsonb_build_object('machine_id', v_item ->> 'machine_id'));
      end if;
    end loop;
  exception
    -- Two customers pressed Confirm at the same instant, or a
    -- maintenance block landed first. Postgres decided; we translate.
    when exclusion_violation then
      perform app.fail('dates_taken', jsonb_build_object('booking_code', v_code));
  end;

  -- ── add-ons, priced by the server ──────────────────────────
  for v_addon in select * from jsonb_array_elements(v_pricing -> 'addons') loop
    insert into public.booking_addons
      (tenant_id, booking_id, addon_id, key, label, basis, unit_cents, quantity, amount_cents)
    values (t.id, v_booking, (v_addon ->> 'addon_id')::uuid, v_addon ->> 'key',
            v_addon ->> 'label', (v_addon ->> 'basis')::public.addon_basis,
            (v_addon ->> 'unit_cents')::integer, (v_addon ->> 'quantity')::integer,
            (v_addon ->> 'amount_cents')::integer);
  end loop;

  -- ── riders and age minimums ────────────────────────────────
  for v_rider in select * from jsonb_array_elements(coalesce(p_payload -> 'riders', '[]'::jsonb)) loop
    insert into public.riders (tenant_id, booking_id, full_name, date_of_birth, is_primary)
    values (t.id, v_booking, trim(v_rider ->> 'full_name'),
            (v_rider ->> 'date_of_birth')::date,
            coalesce((v_rider ->> 'is_primary')::boolean, false));
  end loop;

  -- The youngest rider must clear the strictest minimum among the
  -- categories booked. A human checks ID again at the counter; this
  -- stops the obvious case at the point of sale.
  select max((t.min_operator_age ->> m.category::text)::integer)
    into v_min_age
  from public.booking_items bi
  join public.machines m on m.id = bi.machine_id
  where bi.booking_id = v_booking
    and t.min_operator_age ? m.category::text;

  if v_min_age is not null and exists (
    select 1 from public.riders r
    where r.booking_id = v_booking
      and app.age_on(r.date_of_birth, (v_pricing -> 'items' -> 0 ->> 'start_date')::date) < v_min_age
  ) then
    perform app.fail('rider_too_young', jsonb_build_object('minimum_age', v_min_age));
  end if;

  -- ── waiver signature ───────────────────────────────────────
  if v_has_waiver then
    insert into public.waiver_signatures (
      tenant_id, booking_id, document_id, document_version, document_sha256,
      signer_name, signer_email, signature_path, ip_address, user_agent
    ) values (
      t.id, v_booking, v_doc.id, '', '',   -- overwritten by the guard trigger
      coalesce(nullif(trim(p_payload -> 'waiver' ->> 'signer_name'), ''),
               trim(p_payload -> 'customer' ->> 'full_name')),
      v_email,
      p_payload -> 'waiver' ->> 'signature_path',
      nullif(p_payload -> 'waiver' ->> 'ip_address', '')::inet,
      p_payload -> 'waiver' ->> 'user_agent'
    );
  end if;

  perform app.log_event(v_booking, 'created', null, v_status, v_actor_kind, v_staff,
    jsonb_build_object('source', coalesce(p_payload ->> 'source', 'web'),
                       'pricing', v_pricing,
                       'waiver_version', v_doc.version,
                       'waiver_deferred', not v_has_waiver));

  if v_status = 'confirmed' then
    perform app.enqueue_notification(v_booking, 'booking_confirmed',
      'Your reservation is confirmed — ' || v_code,
      jsonb_build_object('code', v_code));
  end if;

  return jsonb_build_object(
    'booking_id',      v_booking,
    'code',            v_code,
    'status',          v_status,
    'total_cents',     (v_pricing ->> 'total_cents')::integer,
    'deposit_cents',   (v_pricing ->> 'deposit_cents')::integer,
    'currency',        t.currency,
    'hold_expires_at', (select hold_expires_at from public.bookings where id = v_booking),
    'pricing',         v_pricing,
    'replayed',        false
  );
end $$;

-- ============================================================
-- confirm_booking_payment — called by the Stripe webhook
--
-- Idempotent by construction: the ledger's unique index rejects a
-- replayed processor_ref, and a booking already confirmed returns
-- quietly. Stripe retries webhooks; this must be boring.
-- ============================================================
create or replace function app.confirm_booking_payment(
  p_booking uuid,
  p_amount_cents integer,
  p_processor_ref text,
  p_processor_object jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare b public.bookings;
begin
  -- Serialise against the expiry job, which takes the same lock.
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then
    perform app.fail('booking_not_found');
  end if;

  if b.status = 'confirmed' or b.status in ('checked_out', 'returned', 'closed') then
    return jsonb_build_object('booking_id', b.id, 'status', b.status, 'already', true);
  end if;

  -- The hold expired and the machines were released before the card
  -- cleared. The caller must refund; we refuse to resurrect a
  -- booking whose inventory somebody else may now hold.
  if b.status <> 'pending_payment' then
    perform app.fail('booking_not_payable', jsonb_build_object('status', b.status));
  end if;

  insert into public.payment_events
    (tenant_id, booking_id, kind, purpose, amount_cents, currency, processor_ref, processor_object)
  values (b.tenant_id, b.id, 'capture', 'rental', p_amount_cents, b.currency,
          p_processor_ref, p_processor_object)
  on conflict do nothing;

  update public.bookings
  set status = 'confirmed', confirmed_at = now(), hold_expires_at = null,
      stripe_payment_intent_id = coalesce(stripe_payment_intent_id, p_processor_ref)
  where id = b.id;

  perform app.log_event(b.id, 'payment_captured', 'pending_payment', 'confirmed', 'system', null,
    jsonb_build_object('amount_cents', p_amount_cents, 'processor_ref', p_processor_ref));

  perform app.enqueue_notification(b.id, 'booking_confirmed',
    'Your reservation is confirmed — ' || b.code,
    jsonb_build_object('code', b.code));

  -- Pre-trip reminder, one day before pickup in the tenant's zone.
  perform app.enqueue_notification(b.id, 'pre_trip_reminder',
    'Your ride is tomorrow — ' || b.code,
    jsonb_build_object('code', b.code),
    app.booking_pickup_at(b.id) - interval '24 hours');

  return jsonb_build_object('booking_id', b.id, 'status', 'confirmed', 'already', false);
end $$;

-- ============================================================
-- cancel_booking
--
-- Frees inventory immediately and returns the refund the policy
-- says is owed. It does NOT talk to Stripe: the caller issues the
-- refund and then calls record_refund. A payment-processor outage
-- must not stop a customer cancelling, and it must not silently
-- leave a machine held.
-- ============================================================
create or replace function app.cancel_booking(
  p_booking uuid,
  p_actor_kind text default 'customer',
  p_staff uuid default null,
  p_reason text default null,
  p_override_refund_cents integer default null
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  b public.bookings;
  v_preview jsonb;
  v_refund integer;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then
    perform app.fail('booking_not_found');
  end if;
  if b.status in ('cancelled', 'no_show') then
    return jsonb_build_object('booking_id', b.id, 'status', b.status, 'refund_cents', 0, 'already', true);
  end if;
  if b.status in ('checked_out', 'returned', 'closed') then
    perform app.fail('cannot_cancel_after_checkout', jsonb_build_object('status', b.status));
  end if;

  v_preview := app.cancellation_preview(p_booking);
  v_refund  := coalesce(p_override_refund_cents, (v_preview ->> 'refund_cents')::integer);
  v_refund  := least(greatest(v_refund, 0), greatest(b.paid_cents - b.refunded_cents, 0));

  -- Overriding the policy is allowed but never invisible: only a
  -- manager may do it, and the event records both numbers.
  if p_override_refund_cents is not null
     and p_override_refund_cents <> (v_preview ->> 'refund_cents')::integer
     and (p_staff is null or not exists (
       select 1 from public.staff_memberships s
       where s.id = p_staff and s.role in ('owner', 'manager') and s.active)) then
    perform app.fail('refund_override_requires_manager');
  end if;

  update public.bookings
  set status = 'cancelled', cancelled_at = now(), cancellation_reason = p_reason
  where id = b.id;

  perform app.log_event(b.id, 'cancelled', b.status, 'cancelled', p_actor_kind, p_staff,
    jsonb_build_object('reason', p_reason, 'policy', v_preview,
                       'refund_cents', v_refund,
                       'overridden', p_override_refund_cents is not null));

  perform app.enqueue_notification(b.id, 'booking_cancelled',
    'Your reservation is cancelled — ' || b.code,
    jsonb_build_object('code', b.code, 'refund_cents', v_refund));

  -- Any reminder that has not gone out must not go out now.
  update public.notifications
  set state = 'cancelled'
  where booking_id = b.id and state = 'queued' and template = 'pre_trip_reminder';

  return jsonb_build_object(
    'booking_id',   b.id,
    'status',       'cancelled',
    'refund_cents', v_refund,
    'policy',       v_preview,
    'already',      false
  );
end $$;

-- Recorded after the processor confirms. Split from cancel so a
-- refund that fails leaves a visible, chaseable booking rather than
-- a rolled-back cancellation.
create or replace function app.record_refund(
  p_booking uuid,
  p_amount_cents integer,
  p_processor_ref text,
  p_purpose text default 'rental',
  p_staff uuid default null,
  p_processor_object jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then
    perform app.fail('booking_not_found');
  end if;
  if p_amount_cents > greatest(b.paid_cents - b.refunded_cents, 0) then
    perform app.fail('refund_exceeds_captured', jsonb_build_object(
      'requested', p_amount_cents, 'available', b.paid_cents - b.refunded_cents));
  end if;

  insert into public.payment_events
    (tenant_id, booking_id, kind, purpose, amount_cents, currency, processor_ref, processor_object, staff_id)
  values (b.tenant_id, b.id, 'refund', p_purpose, p_amount_cents, b.currency,
          p_processor_ref, p_processor_object, p_staff)
  on conflict do nothing;

  perform app.log_event(b.id, 'refunded', b.status, b.status,
    case when p_staff is null then 'system' else 'staff' end, p_staff,
    jsonb_build_object('amount_cents', p_amount_cents, 'processor_ref', p_processor_ref));

  return jsonb_build_object('booking_id', b.id, 'refunded_cents',
    (select refunded_cents from public.bookings where id = b.id));
end $$;

-- Refund could not be issued. Recorded so the operator sees it on
-- the booking rather than discovering it in a Stripe dashboard.
create or replace function app.record_refund_failure(
  p_booking uuid, p_amount_cents integer, p_error text
) returns void
language plpgsql
set search_path = ''
as $$
begin
  perform app.log_event(p_booking, 'refund_failed', null, null, 'system', null,
    jsonb_build_object('amount_cents', p_amount_cents, 'error', p_error));
end $$;

-- ============================================================
-- reschedule_booking
--
-- Moves the whole booking atomically. Never "cancel and hope they
-- rebook": if the new dates are not free, the exclusion constraint
-- rejects the update and the ORIGINAL dates are still held.
--
-- v1 moves dates only. The trip length and the price do not change;
-- a longer or shorter trip is a different rental and needs a payment
-- flow that is not a v1 decision.
-- ============================================================
create or replace function app.reschedule_booking(
  p_booking uuid,
  p_lines jsonb,                 -- [{"booking_item_id":…, "start_date":…, "end_date":…, "start_slot":…, "end_slot":…}]
  p_actor_kind text default 'customer',
  p_staff uuid default null
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  b public.bookings;
  t public.tenants;
  ln jsonb;
  it public.booking_items;
  v_old jsonb := '[]'::jsonb;
  v_new jsonb := '[]'::jsonb;
  v_span int8range;
  v_today date;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then
    perform app.fail('booking_not_found');
  end if;
  if b.status not in ('confirmed', 'pending_payment') then
    perform app.fail('cannot_reschedule', jsonb_build_object('status', b.status));
  end if;
  select * into t from public.tenants where id = b.tenant_id;
  v_today := app.tenant_today(t.timezone);

  -- Rescheduling is a policy action like cancelling: outside the
  -- free-cancellation window it is refused rather than quietly
  -- allowed, because otherwise it is a free cancellation.
  if app.refund_bps_for(t, app.booking_pickup_at(p_booking)) = 0 then
    perform app.fail('reschedule_window_closed',
      jsonb_build_object('policy', app.cancellation_preview(p_booking)));
  end if;

  begin
    for ln in select * from jsonb_array_elements(p_lines) loop
      select * into it from public.booking_items
      where id = (ln ->> 'booking_item_id')::uuid and booking_id = p_booking;
      if it.id is null then
        perform app.fail('item_not_found');
      end if;

      v_span := app.occupancy_span(
        (ln ->> 'start_date')::date,
        coalesce((ln ->> 'start_slot')::public.rental_slot, it.start_slot),
        (ln ->> 'end_date')::date,
        coalesce((ln ->> 'end_slot')::public.rental_slot, it.end_slot));

      if (upper(v_span) - lower(v_span)) <> (upper(it.span) - lower(it.span)) then
        perform app.fail('reschedule_changes_length', jsonb_build_object(
          'booking_item_id', it.id,
          'hint', 'v1 moves dates only; a different trip length is a new booking'));
      end if;
      if (ln ->> 'start_date')::date < v_today then
        perform app.fail('dates_in_past');
      end if;

      v_old := v_old || jsonb_build_object('booking_item_id', it.id,
                 'start_date', it.start_date, 'end_date', it.end_date);
      v_new := v_new || jsonb_build_object('booking_item_id', it.id,
                 'start_date', (ln ->> 'start_date')::date, 'end_date', (ln ->> 'end_date')::date);

      update public.booking_items
      set start_date = (ln ->> 'start_date')::date,
          start_slot = coalesce((ln ->> 'start_slot')::public.rental_slot, start_slot),
          end_date   = (ln ->> 'end_date')::date,
          end_slot   = coalesce((ln ->> 'end_slot')::public.rental_slot, end_slot)
      where id = it.id;
    end loop;
  exception
    when exclusion_violation then
      perform app.fail('dates_taken');
  end;

  perform app.log_event(p_booking, 'rescheduled', b.status, b.status, p_actor_kind, p_staff,
    jsonb_build_object('from', v_old, 'to', v_new));

  -- The old reminder is for the old date.
  update public.notifications
  set state = 'cancelled'
  where booking_id = p_booking and state = 'queued' and template = 'pre_trip_reminder';
  perform app.enqueue_notification(p_booking, 'pre_trip_reminder',
    'Your ride is tomorrow — ' || b.code, jsonb_build_object('code', b.code),
    app.booking_pickup_at(p_booking) - interval '24 hours',
    to_char(now(), 'YYYYMMDDHH24MISSMS'));

  return jsonb_build_object('booking_id', p_booking, 'from', v_old, 'to', v_new);
end $$;

-- ============================================================
-- expire_stale_pending — the scheduled job
--
-- An unpaid booking may not hold a machine over a weekend. This
-- takes the same row lock confirm_booking_payment does, so the
-- expiry-versus-payment race has exactly two outcomes: the payment
-- wins and the booking confirms, or expiry wins and the webhook
-- refunds. There is no third outcome where both believe they won.
-- ============================================================
create or replace function app.expire_stale_pending(p_now timestamptz default now())
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  b public.bookings;
  v_ids uuid[] := '{}';
begin
  for b in
    select * from public.bookings
    where status = 'pending_payment'
      and hold_expires_at is not null
      and hold_expires_at < p_now
    order by hold_expires_at
    for update skip locked
  loop
    -- Somebody's card cleared between the query and the lock.
    if b.paid_cents > 0 then
      continue;
    end if;

    update public.bookings
    set status = 'cancelled', cancelled_at = p_now,
        cancellation_reason = 'hold expired before payment'
    where id = b.id;

    perform app.log_event(b.id, 'hold_expired', 'pending_payment', 'cancelled', 'system', null,
      jsonb_build_object('hold_expires_at', b.hold_expires_at));

    v_ids := v_ids || b.id;
  end loop;

  return jsonb_build_object('expired', coalesce(array_length(v_ids, 1), 0), 'booking_ids', to_jsonb(v_ids));
end $$;

create or replace function public.run_expiry_job()
returns jsonb
language sql
security definer
set search_path = ''
as $$ select app.expire_stale_pending() $$;
