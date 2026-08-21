-- ============================================================
-- SEED — one operator, dense enough to review the product with.
--
-- Two locations, 34 machines across four categories with real
-- season windows, staff in all three roles, and bookings sitting in
-- every status the state machine allows, dated relative to today so
-- the Today board is never empty.
--
-- Everything goes through the same write functions the application
-- uses. A seed that INSERTs its way past the state machine proves
-- nothing about the state machine.
--
-- Idempotent: safe to run repeatedly against a dev database.
-- ============================================================

set client_min_messages = warning;

-- ── auth users ───────────────────────────────────────────────
-- Supabase's auth.users has more columns than the local test shim.
-- Fill what exists, so the same file seeds both.
--
-- DEMO CREDENTIALS. All four sign in with the password
-- `seed-password`. The addresses are on the reserved .test TLD, so
-- no mail can ever be delivered to them and no real inbox can be
-- surprised — which also means the emailed-code sign-in will not
-- work for these accounts. Use the password.
--
--   owner@adventourage.test    owner    — everything
--   manager@adventourage.test  manager  — rates, fleet state, damage captures
--   counter@adventourage.test  staff    — the counter: check in, return, block
--   rider@example.test         customer — no staff membership; sees nothing
--
-- NEVER run this file against a production project.
do $$
declare
  v_users jsonb := '[
    {"id":"11111111-1111-4111-8111-111111111111","email":"owner@adventourage.test"},
    {"id":"22222222-2222-4222-8222-222222222222","email":"manager@adventourage.test"},
    {"id":"33333333-3333-4333-8333-333333333333","email":"counter@adventourage.test"},
    {"id":"44444444-4444-4444-8444-444444444444","email":"rider@example.test"}
  ]'::jsonb;
  u jsonb;
  v_full boolean := exists (
    select 1 from information_schema.columns
    where table_schema = 'auth' and table_name = 'users' and column_name = 'encrypted_password');
begin
  for u in select * from jsonb_array_elements(v_users) loop
    if v_full then
      execute $q$
        insert into auth.users
          (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
           raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
           -- GoTrue scans these into Go strings, which cannot hold
           -- NULL. Left unset, every sign-in fails with a 500 and
           -- "Database error querying schema" — which says nothing
           -- about the actual cause. The Admin API would set them;
           -- inserting by hand means doing it ourselves.
           confirmation_token, recovery_token, email_change,
           email_change_token_new, email_change_token_current,
           phone_change, phone_change_token, reauthentication_token)
        values
          ('00000000-0000-0000-0000-000000000000', $1, 'authenticated', 'authenticated', $2,
           extensions.crypt('seed-password', extensions.gen_salt('bf')), now(),
           '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now(),
           '', '', '', '', '', '', '', '')
        on conflict (id) do nothing
      $q$ using (u ->> 'id')::uuid, u ->> 'email';
    else
      insert into auth.users (id, email)
      values ((u ->> 'id')::uuid, u ->> 'email')
      on conflict (id) do nothing;
    end if;
  end loop;
end $$;

-- ── tenant ───────────────────────────────────────────────────
insert into tenants (
  id, slug, name, timezone, currency, brand, contact, allowed_origins,
  tax_rate_bps, multiday_threshold_days, multiday_discount_bps,
  hold_minutes, turnaround_slots, availability_window_days,
  sells_half_days, damage_waiver_enabled, min_operator_age
) values (
  'a0000000-0000-4000-8000-000000000001',
  'adventourage',
  'Adventourage Rentals',
  'America/Denver',
  'USD',
  jsonb_build_object(
    'wordmark',    'ADVENTOURAGE',
    'code_prefix', 'ADV',
    'primary',     '#3F5F58',
    'accent',      '#FFB033',
    'ink',         '#33373D',
    'paper',       '#FBF8EF',
    'surface',     '#FFFFFF',
    'line',        '#E3DFD2',
    'fontDisplay', 'Bebas Neue',
    'fontUi',      'Oswald',
    'fontBody',    'Asap Condensed',
    'tagline',     'Midway, UT · Homestead Resort'),
  jsonb_build_object(
    'phone',   '+14353152234',
    'email',   'info@adventourage.test',
    'address', '700 N Homestead Dr, Midway, UT 84049',
    'hours',   'Open daily 7:00a – 8:00p'),
  array['http://localhost:8080', 'http://127.0.0.1:8080'],
  725,       -- 7.25%. Basis points: 1 bp = 0.01%, so 7.25% is 725, not 7250.
  3, 1000,   -- 10% off from 3 days
  20,        -- 20-minute hold on an unpaid booking
  2,         -- one full day of turnaround between rentals
  120,
  false,     -- v1 sells whole days; the schema already supports halves
  true,      -- TODO(decision:damage-waiver-legality) on for the demo tenant only
  '{"utv": 18, "atv": 16, "snowmobile": 18, "jetski": 18}'::jsonb
) on conflict (id) do nothing;

-- ── locations ────────────────────────────────────────────────
insert into locations (id, tenant_id, code, name, address, lat, lon) values
  ('b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001',
   'HOMESTEAD', 'Homestead Yard',
   '{"line1":"700 N Homestead Dr","city":"Midway","state":"UT","zip":"84049"}'::jsonb,
   40.5122, -111.4743),
  ('b0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001',
   'DEERCREEK', 'Deer Creek Marina',
   '{"line1":"6100 US-189","city":"Heber City","state":"UT","zip":"84032"}'::jsonb,
   40.4055, -111.5211)
on conflict (id) do nothing;

-- ── staff ────────────────────────────────────────────────────
insert into staff_memberships (id, tenant_id, user_id, role, display_name) values
  ('c0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001',
   '11111111-1111-4111-8111-111111111111', 'owner',   'Dana Whitlock'),
  ('c0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001',
   '22222222-2222-4222-8222-222222222222', 'manager', 'Reese Alvarado'),
  ('c0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001',
   '33333333-3333-4333-8333-333333333333', 'staff',   'Corey Nakamura')
on conflict (id) do nothing;

-- ── fleet ────────────────────────────────────────────────────
-- 34 units. Rates and deposits vary by category the way a real yard's
-- do, so the pricing screens are not all the same number.
insert into machines (
  tenant_id, location_id, code, display_name, make, model, model_year,
  category, seats, day_rate_cents, half_day_rate_cents, deposit_cents,
  damage_waiver_cents_per_day, engine_hours, hours_at_last_service, blurb, flag, sort, specs
)
select
  'a0000000-0000-4000-8000-000000000001'::uuid,
  (case when v.category = 'jetski' then 'b0000000-0000-4000-8000-000000000002'
        else 'b0000000-0000-4000-8000-000000000001' end)::uuid,
  v.code, v.display_name, v.make, v.model, v.model_year,
  v.category::machine_category, v.seats,
  v.day_rate_cents, (v.day_rate_cents * 6 / 10), v.deposit_cents,
  v.damage_cents,
  v.hours, greatest(v.hours - (v.idx * 7 % 90), 0),
  v.blurb, v.flag, v.idx,
  jsonb_build_object('engine', v.engine, 'drive', v.drive)
from (values
  -- UTVs — the money makers
  (1,'UTV-01','Polaris RZR Pro XP 4','Polaris','RZR Pro XP 4',2025,'utv',4,54900,150000,3900,412.5,'Four seats, 181 hp, and enough travel to make American Fork Canyon feel flat.','Most booked','925cc turbo','4WD'),
  (2,'UTV-02','Polaris RZR Pro XP 4','Polaris','RZR Pro XP 4',2025,'utv',4,54900,150000,3900,388.0,'Four seats, 181 hp, and enough travel to make American Fork Canyon feel flat.',null,'925cc turbo','4WD'),
  (3,'UTV-03','Polaris RZR Pro XP 4','Polaris','RZR Pro XP 4',2024,'utv',4,49900,150000,3900,701.5,'Last year''s Pro XP. Same engine, softer price.',null,'925cc turbo','4WD'),
  (4,'UTV-04','Can-Am Maverick X3 Max','Can-Am','Maverick X3 Max',2025,'utv',4,57900,175000,4200,340.0,'The one that gets asked for by name. Turbo RR, 200 hp.','New for 2026','900cc turbo RR','4WD'),
  (5,'UTV-05','Can-Am Maverick X3 Max','Can-Am','Maverick X3 Max',2025,'utv',4,57900,175000,4200,296.5,'The one that gets asked for by name. Turbo RR, 200 hp.',null,'900cc turbo RR','4WD'),
  (6,'UTV-06','Can-Am Defender Limited','Can-Am','Defender Limited',2024,'utv',6,46900,140000,3400,880.0,'Six seats, air conditioning, and a bed. The family wagon.',null,'976cc','4WD'),
  (7,'UTV-07','Can-Am Defender Limited','Can-Am','Defender Limited',2024,'utv',6,46900,140000,3400,812.0,'Six seats, air conditioning, and a bed. The family wagon.',null,'976cc','4WD'),
  (8,'UTV-08','Polaris General XP 4','Polaris','General XP 4 1000',2024,'utv',4,44900,130000,3200,1042.0,'Trail-legal, dump bed, and it will still climb anything you point it at.',null,'999cc','4WD'),
  (9,'UTV-09','Polaris General XP 4','Polaris','General XP 4 1000',2023,'utv',4,42900,130000,3200,1310.5,'Trail-legal, dump bed, and it will still climb anything you point it at.',null,'999cc','4WD'),
  (10,'UTV-10','Honda Pioneer 1000-6','Honda','Pioneer 1000-6',2024,'utv',6,44900,135000,3300,655.0,'Honda reliability, six belts, and the quietest cab in the yard.',null,'999cc','4WD'),
  (11,'UTV-11','Kawasaki Teryx KRX4','Kawasaki','Teryx KRX4 1000',2025,'utv',4,51900,150000,3700,214.0,'Long wheelbase. Eats whoops that unsettle everything else.',null,'999cc','4WD'),
  (12,'UTV-12','Yamaha Wolverine RMAX4','Yamaha','Wolverine RMAX4 1000',2024,'utv',4,47900,140000,3400,733.5,'The comfortable one. Four riders, all day, no complaints.',null,'999cc','4WD'),
  -- ATVs
  (13,'ATV-01','Can-Am Outlander MAX 850','Can-Am','Outlander MAX 850',2025,'atv',2,26900,80000,1900,188.0,'Two-up seating and enough torque to tow a stuck friend home.','Most booked','854cc','4WD'),
  (14,'ATV-02','Can-Am Outlander MAX 850','Can-Am','Outlander MAX 850',2025,'atv',2,26900,80000,1900,203.5,'Two-up seating and enough torque to tow a stuck friend home.',null,'854cc','4WD'),
  (15,'ATV-03','Polaris Sportsman 850','Polaris','Sportsman 850',2024,'atv',2,24900,75000,1800,466.0,'The default. Comfortable, forgiving, hard to break.',null,'850cc','4WD'),
  (16,'ATV-04','Polaris Sportsman 850','Polaris','Sportsman 850',2024,'atv',2,24900,75000,1800,502.5,'The default. Comfortable, forgiving, hard to break.',null,'850cc','4WD'),
  (17,'ATV-05','Polaris Sportsman 570','Polaris','Sportsman 570',2023,'atv',1,19900,60000,1500,918.0,'Single seat, lighter, and the easiest first ride on the lot.',null,'567cc','4WD'),
  (18,'ATV-06','Polaris Sportsman 570','Polaris','Sportsman 570',2023,'atv',1,19900,60000,1500,874.5,'Single seat, lighter, and the easiest first ride on the lot.',null,'567cc','4WD'),
  (19,'ATV-07','Honda FourTrax Rancher','Honda','FourTrax Rancher 420',2024,'atv',1,18900,57000,1400,390.0,'Utility bones, ranch pedigree, will outlive all of us.',null,'420cc','4WD'),
  (20,'ATV-08','Honda FourTrax Rancher','Honda','FourTrax Rancher 420',2024,'atv',1,18900,57000,1400,411.5,'Utility bones, ranch pedigree, will outlive all of us.',null,'420cc','4WD'),
  (21,'ATV-09','Yamaha Grizzly 700','Yamaha','Grizzly EPS 700',2025,'atv',1,22900,68000,1700,132.0,'Independent rear suspension. The one the guides ride.',null,'686cc','4WD'),
  (22,'ATV-10','Yamaha Grizzly 700','Yamaha','Grizzly EPS 700',2025,'atv',1,22900,68000,1700,149.5,'Independent rear suspension. The one the guides ride.',null,'686cc','4WD'),
  -- Snowmobiles — December through March only
  (23,'SNO-01','Ski-Doo Summit X 165','Ski-Doo','Summit X Expert 165',2025,'snowmobile',1,34900,105000,2500,96.0,'Deep-snow specialist. 165-inch track, and it wants to be vertical.','Winter only','850 E-TEC','2WD'),
  (24,'SNO-02','Ski-Doo Summit X 165','Ski-Doo','Summit X Expert 165',2025,'snowmobile',1,34900,105000,2500,88.5,'Deep-snow specialist. 165-inch track, and it wants to be vertical.',null,'850 E-TEC','2WD'),
  (25,'SNO-03','Polaris RMK Khaos 155','Polaris','RMK Khaos Slash 155',2024,'snowmobile',1,32900,99000,2400,221.0,'Playful in the trees, forgiving on the sidehill.',null,'850 Patriot','2WD'),
  (26,'SNO-04','Polaris RMK Khaos 155','Polaris','RMK Khaos Slash 155',2024,'snowmobile',1,32900,99000,2400,204.5,'Playful in the trees, forgiving on the sidehill.',null,'850 Patriot','2WD'),
  (27,'SNO-05','Ski-Doo Grand Touring','Ski-Doo','Grand Touring Sport 600',2023,'snowmobile',2,29900,90000,2200,418.0,'Two-up trail sled with heated everything. Groomer miles, not powder.',null,'600 ACE','2WD'),
  (28,'SNO-06','Ski-Doo Grand Touring','Ski-Doo','Grand Touring Sport 600',2023,'snowmobile',2,29900,90000,2200,395.5,'Two-up trail sled with heated everything. Groomer miles, not powder.',null,'600 ACE','2WD'),
  (29,'SNO-07','Arctic Cat Riot 8000','Arctic Cat','Riot 8000 146',2024,'snowmobile',1,31900,96000,2300,266.0,'Crossover: does the trail out and the bowl back.',null,'794cc','2WD'),
  (30,'SNO-08','Arctic Cat Riot 8000','Arctic Cat','Riot 8000 146',2024,'snowmobile',1,31900,96000,2300,251.5,'Crossover: does the trail out and the bowl back.',null,'794cc','2WD'),
  -- Jet skis — Deer Creek, May through October
  (31,'PWC-01','Sea-Doo GTX 230','Sea-Doo','GTX 230',2025,'jetski',3,39900,120000,2900,74.0,'Three up, cruise control, and a step to get back on when you don''t.','Summer only','1630 ACE','jet'),
  (32,'PWC-02','Sea-Doo GTX 230','Sea-Doo','GTX 230',2025,'jetski',3,39900,120000,2900,81.5,'Three up, cruise control, and a step to get back on when you don''t.',null,'1630 ACE','jet'),
  (33,'PWC-03','Yamaha VX Cruiser HO','Yamaha','VX Cruiser HO',2024,'jetski',3,36900,111000,2700,196.0,'The rental standard. Stable, thrifty, forgiving of beginners.',null,'1812cc','jet'),
  (34,'PWC-04','Yamaha VX Cruiser HO','Yamaha','VX Cruiser HO',2024,'jetski',3,36900,111000,2700,188.5,'The rental standard. Stable, thrifty, forgiving of beginners.',null,'1812cc','jet')
) as v(idx, code, display_name, make, model, model_year, category, seats,
       day_rate_cents, deposit_cents, damage_cents, hours, blurb, flag, engine, drive)
on conflict (tenant_id, code) do nothing;

-- ── season windows ───────────────────────────────────────────
-- Snowmobiles must not be bookable in July, and nobody wants a jet
-- ski on Deer Creek in January.
insert into season_windows (tenant_id, category, start_month, start_day, end_month, end_day, label) values
  ('a0000000-0000-4000-8000-000000000001', 'snowmobile', 12, 1, 3, 31, 'Winter season'),
  ('a0000000-0000-4000-8000-000000000001', 'jetski',      5, 1, 10, 15, 'Reservoir season')
on conflict do nothing;

-- ── add-ons ──────────────────────────────────────────────────
insert into addons (tenant_id, key, label, note, basis, unit_cents, max_quantity, sort) values
  ('a0000000-0000-4000-8000-000000000001', 'delivery', 'Trailhead delivery',
   'We tow it out and meet you. Within 30 miles.', 'per_trip', 12500, 1, 1),
  ('a0000000-0000-4000-8000-000000000001', 'helmets', 'Helmets & goggles',
   'Sized on arrival. One set per rider.', 'per_rider_day', 1500, 12, 2),
  ('a0000000-0000-4000-8000-000000000001', 'fuel', 'Prepaid fuel',
   'Return it however you like.', 'per_day', 6500, 1, 3),
  ('a0000000-0000-4000-8000-000000000001', 'guide', 'Lead guide (2 hrs)',
   'Rides ahead, picks the route.', 'per_trip', 18000, 1, 4)
on conflict (tenant_id, key) do nothing;

-- ── waiver document ──────────────────────────────────────────
-- Representative text, not lawyer-reviewed.
-- TODO(decision:waiver-legal-review) before any real signature.
insert into waiver_documents (id, tenant_id, version, title, body, body_sha256, published_at)
values (
  'd0000000-0000-4000-8000-000000000001',
  'a0000000-0000-4000-8000-000000000001',
  'v1-2026-08',
  'Rental agreement, release and assumption of risk',
  '[
    {"heading":"Assumption of risk",
     "body":"Operating an off-highway vehicle or personal watercraft is a hazardous activity. Risks include collision, rollover, ejection, drowning, terrain and weather hazards, mechanical failure, and the conduct of other participants. I understand these risks cannot be eliminated and I accept them knowingly and voluntarily."},
    {"heading":"Release of liability",
     "body":"I release the operator, its owners, employees, and agents from all claims arising out of my use of the equipment, including claims based on ordinary negligence. This release binds my heirs and personal representatives."},
    {"heading":"Operator requirements",
     "body":"I certify that every operator holds a valid driver license, meets the posted minimum age for the machine reserved, and is not under the influence of alcohol, cannabis, or any impairing substance during the rental period. Helmets are required on all ATVs, UTVs, and snowmobiles."},
    {"heading":"Damage responsibility",
     "body":"I am responsible for damage to the equipment during my rental period up to the full replacement value, less any amount covered by the optional damage waiver purchased at checkout. A refundable deposit hold is placed on my card and released after an undamaged return."},
    {"heading":"Route and conduct",
     "body":"I will stay on designated routes, respect all closures and private property, pack out what I pack in, and return the equipment by the agreed time. Late returns are billed at the daily rate."},
    {"heading":"Electronic signature",
     "body":"By signing below I confirm I have read this agreement in full, that I am at least 18 years old, and that I am signing on behalf of every rider in my party. My electronic signature has the same legal effect as ink."}
  ]'::jsonb,
  '', now()
) on conflict (tenant_id, version) do nothing;

-- ── bookings, one in every status ────────────────────────────
do $$
declare
  v_tenant   uuid := 'a0000000-0000-4000-8000-000000000001';
  v_doc      uuid := 'd0000000-0000-4000-8000-000000000001';
  v_owner    uuid := 'c0000000-0000-4000-8000-000000000001';
  v_manager  uuid := 'c0000000-0000-4000-8000-000000000002';
  v_counter  uuid := 'c0000000-0000-4000-8000-000000000003';
  v_today    date;
  v_res      jsonb;
  v_booking  uuid;
  v_item     record;
  v_customer uuid;
  v_offset   integer;

begin
  if exists (select 1 from bookings where tenant_id = v_tenant) then
    raise notice 'bookings already seeded; skipping';
    return;
  end if;

  v_today := app.tenant_today('America/Denver');

  -- helper: build a payload for one machine over a date range
  create temporary table if not exists _seed_plan (
    label text, machine_code text, d_start int, d_end int, riders int,
    name text, email text, phone text, target text
  ) on commit drop;

  insert into _seed_plan values
    ('pending',   'UTV-01',  5,  6, 2, 'Priya Raman',    'priya@example.test',  '+14355550142', 'pending_payment'),
    ('confirmed', 'UTV-02',  3,  5, 4, 'Marcus Bell',    'marcus@example.test', '+14355550178', 'confirmed'),
    ('confirmed2','UTV-04', 10, 12, 4, 'Tessa Nguyen',   'tessa@example.test',  '+14355550119', 'confirmed'),
    ('today_out', 'UTV-06',  0,  1, 6, 'Alan Whitfield', 'alan@example.test',   '+14355550163', 'checked_out'),
    ('returning', 'ATV-01', -1,  0, 2, 'Sofia Delgado',  'sofia@example.test',  '+14355550187', 'checked_out'),
    ('returned',  'ATV-03', -3, -2, 2, 'Jonah Pratt',    'jonah@example.test',  '+14355550154', 'returned'),
    ('closed',    'ATV-05', -8, -6, 1, 'Ivy Castellano', 'ivy@example.test',    '+14355550131', 'closed'),
    ('cancelled', 'UTV-08', 14, 16, 4, 'Devon Cole',     'devon@example.test',  '+14355550196', 'cancelled'),
    ('no_show',   'ATV-07', -2, -2, 1, 'Rhea Lindqvist', 'rhea@example.test',   '+14355550125', 'no_show');

  for v_item in select * from _seed_plan loop
    v_res := app.create_booking(jsonb_build_object(
      'tenant_slug', 'adventourage',
      'source', case when v_item.label in ('confirmed2') then 'widget' else 'web' end,
      'client_total_cents', null,
      'actor', jsonb_build_object('kind', 'staff', 'staff_id', v_counter),
      'initial_status', 'pending_payment',
      'rider_count', v_item.riders,
      'customer', jsonb_build_object(
        'full_name', v_item.name, 'email', v_item.email, 'phone', v_item.phone),
      'lines', jsonb_build_array(jsonb_build_object(
        'machine_id', (select id from machines where tenant_id = v_tenant and code = v_item.machine_code),
        'start_date', v_today + v_item.d_start,
        'end_date',   v_today + v_item.d_end)),
      'addons', case when v_item.riders > 2
                     then jsonb_build_array(jsonb_build_object('key', 'helmets', 'quantity', v_item.riders))
                     else '[]'::jsonb end,
      'damage_waiver', v_item.riders > 1,
      'riders', jsonb_build_array(jsonb_build_object(
        'full_name', v_item.name, 'date_of_birth', '1988-04-11', 'is_primary', true)),
      'waiver', jsonb_build_object(
        'document_id', v_doc,
        'signature_path', 'waiver-signatures/seed/' || v_item.label || '.png',
        'signer_name', v_item.name,
        'user_agent', 'seed')
    ));
    v_booking := (v_res ->> 'booking_id')::uuid;

    -- Walk each booking forward through the real transitions.
    if v_item.target <> 'pending_payment' then
      perform app.confirm_booking_payment(
        v_booking,
        (select total_cents from bookings where id = v_booking),
        'pi_seed_' || v_item.label);
    end if;

    if v_item.target = 'cancelled' then
      perform app.cancel_booking(v_booking, 'customer', null, 'plans changed');
      perform app.record_refund(v_booking,
        ((app.cancellation_preview(v_booking)) ->> 'refund_cents')::integer,
        're_seed_' || v_item.label);

    elsif v_item.target = 'no_show' then
      perform app.mark_no_show(v_booking, v_counter, 'never arrived, phone went to voicemail');

    elsif v_item.target in ('checked_out', 'returned', 'closed') then
      perform app.record_inspection(
        (select id from booking_items where booking_id = v_booking limit 1),
        'checkout',
        '["inspection-photos/seed/front.jpg","inspection-photos/seed/rear.jpg",
          "inspection-photos/seed/left.jpg","inspection-photos/seed/right.jpg"]'::jsonb,
        v_counter, null, null, 100::smallint);

      perform app.record_deposit_authorization(
        v_booking,
        (select deposit_cents from bookings where id = v_booking),
        'pi_dep_seed_' || v_item.label, v_counter);

      perform app.check_in_booking(v_booking, v_counter);

      if v_item.target in ('returned', 'closed') then
        perform app.record_inspection(
          (select id from booking_items where booking_id = v_booking limit 1),
          'return',
          '["inspection-photos/seed/return-front.jpg","inspection-photos/seed/return-rear.jpg"]'::jsonb,
          v_counter,
          case when v_item.label = 'returned' then 'Scuff on the driver-side rocker panel, photographed.' end,
          null, 45::smallint);
        perform app.return_booking(v_booking, v_counter, v_item.label = 'returned');
      end if;

      if v_item.target = 'closed' then
        perform app.settle_deposit(v_booking, 'release',
          (select deposit_held_cents from bookings where id = v_booking),
          'pi_dep_seed_' || v_item.label, v_manager, 'clean return');
        perform app.close_booking(v_booking, v_counter);
      end if;
    end if;
  end loop;

  -- ── the case the prototype could not represent ─────────────
  -- A family takes three machines. ONE booking, one code, one
  -- payment, one waiver, one confirmation email — three items.
  v_res := app.create_booking(jsonb_build_object(
    'tenant_slug', 'adventourage',
    'source', 'web',
    'client_total_cents', null,
    'actor', jsonb_build_object('kind', 'staff', 'staff_id', v_counter),
    'rider_count', 6,
    'customer', jsonb_build_object(
      'full_name', 'Harriet Okonkwo', 'email', 'harriet@example.test', 'phone', '+14355550171'),
    'lines', (
      select jsonb_agg(jsonb_build_object(
               'machine_id', id, 'start_date', v_today + 7, 'end_date', v_today + 9))
      from machines
      where tenant_id = v_tenant and code in ('UTV-05', 'ATV-02', 'ATV-04')),
    'addons', jsonb_build_array(
      jsonb_build_object('key', 'helmets', 'quantity', 6),
      jsonb_build_object('key', 'delivery', 'quantity', 1)),
    'damage_waiver', true,
    'riders', jsonb_build_array(
      jsonb_build_object('full_name', 'Harriet Okonkwo', 'date_of_birth', '1979-02-03', 'is_primary', true),
      jsonb_build_object('full_name', 'Tom Okonkwo',     'date_of_birth', '1977-11-20'),
      jsonb_build_object('full_name', 'Ada Okonkwo',     'date_of_birth', '2004-06-14')),
    'waiver', jsonb_build_object(
      'document_id', v_doc,
      'signature_path', 'waiver-signatures/seed/family.png',
      'signer_name', 'Harriet Okonkwo',
      'user_agent', 'seed')
  ));
  v_booking := (v_res ->> 'booking_id')::uuid;
  perform app.confirm_booking_payment(
    v_booking, (select total_cents from bookings where id = v_booking), 'pi_seed_family');

  -- ── history ────────────────────────────────────────────────
  -- Without a trailing season of completed rentals the utilisation
  -- report reads 0% and tells an owner nothing. This walks each
  -- machine through a handful of past rentals using the real
  -- functions — created, paid, inspected, checked out, returned,
  -- deposit released, closed — so the numbers on the reports screen
  -- are the product of the same lifecycle everything else uses.
  --
  -- Season windows are respected, so snowmobiles contribute nothing
  -- to a summer window and the report shows that honestly.
  declare
  begin
    for v_item in
      select m.id, m.code, m.category, m.deposit_cents
      from machines m
      where m.tenant_id = v_tenant and m.state = 'in_service'
      order by m.code
    loop
      for v_offset in select unnest(array[-88, -74, -60, -46, -32, -18]) loop
        continue when not app.in_season(
          v_tenant, v_item.id, v_item.category, v_today + v_offset);
        continue when not app.in_season(
          v_tenant, v_item.id, v_item.category, v_today + v_offset + 2);

        begin
          v_res := app.create_booking(jsonb_build_object(
            'tenant_slug', 'adventourage',
            'source', case when v_offset % 4 = 0 then 'widget' else 'web' end,
            'client_total_cents', null,
            'actor', jsonb_build_object('kind', 'staff', 'staff_id', v_counter),
            'initial_status', 'pending_payment',
            'rider_count', 1 + (abs(v_offset) % 3),
            'customer', jsonb_build_object(
              'full_name', 'Past Guest ' || v_item.code || abs(v_offset),
              'email', lower(v_item.code) || abs(v_offset) || '@example.test'),
            'lines', jsonb_build_array(jsonb_build_object(
              'machine_id', v_item.id,
              'start_date', v_today + v_offset,
              'end_date',   v_today + v_offset + 2)),
            'addons', '[]'::jsonb,
            'damage_waiver', false,
            'riders', jsonb_build_array(jsonb_build_object(
              'full_name', 'Past Guest', 'date_of_birth', '1985-07-19', 'is_primary', true)),
            'waiver', jsonb_build_object(
              'document_id', v_doc,
              'signature_path', 'waiver-signatures/seed/history.png',
              'signer_name', 'Past Guest')
          ));
          v_booking := (v_res ->> 'booking_id')::uuid;

          perform app.confirm_booking_payment(
            v_booking,
            (select total_cents from bookings where id = v_booking),
            'pi_hist_' || v_item.code || abs(v_offset));

          perform app.record_inspection(
            (select id from booking_items where booking_id = v_booking limit 1),
            'checkout', '["inspection-photos/seed/h1.jpg"]'::jsonb, v_counter,
            null, null, 100::smallint);
          perform app.record_deposit_authorization(
            v_booking, v_item.deposit_cents,
            'pi_dep_hist_' || v_item.code || abs(v_offset), v_counter);
          perform app.check_in_booking(v_booking, v_counter);

          perform app.record_inspection(
            (select id from booking_items where booking_id = v_booking limit 1),
            'return', '["inspection-photos/seed/h2.jpg"]'::jsonb, v_counter,
            null, null, 40::smallint);
          perform app.return_booking(v_booking, v_counter, false);

          perform app.settle_deposit(v_booking, 'release',
            (select deposit_held_cents from bookings where id = v_booking),
            'pi_dep_hist_' || v_item.code || abs(v_offset), v_manager, 'clean return');
          perform app.close_booking(v_booking, v_counter);
        exception
          -- A machine already busy on those dates just gets skipped;
          -- the constraint is doing its job and the seed is not the
          -- place to argue with it.
          when others then null;
        end;
      end loop;
    end loop;
  end;

  -- A draft, assembled at the counter and not yet taken.
  insert into customers (tenant_id, full_name, email, phone)
  values (v_tenant, 'Walk-in quote', 'walkin@example.test', '+14355550100')
  on conflict (tenant_id, lower(email)) do update set full_name = excluded.full_name
  returning id into v_customer;

  insert into bookings (tenant_id, code, customer_id, status, source, rider_count,
                        currency, created_by_staff, staff_note)
  values (v_tenant, app.next_booking_code(v_tenant, 'ADV'), v_customer, 'draft', 'operator', 2,
          'USD', v_counter, 'Quoted at the counter, customer is checking with their group.');

  -- ── blocks ─────────────────────────────────────────────────
  perform app.create_block(
    v_tenant,
    (select id from machines where tenant_id = v_tenant and code = 'UTV-09'),
    v_today + 2, v_today + 9, 'maintenance', v_manager, 'Rear differential, waiting on parts');

  perform app.create_block(
    v_tenant,
    (select id from machines where tenant_id = v_tenant and code = 'ATV-09'),
    v_today + 1, v_today + 2, 'weather', v_counter, 'Trail closed — spring runoff');

  -- One unit physically out of the fleet.
  perform app.set_machine_state(
    (select id from machines where tenant_id = v_tenant and code = 'UTV-12'),
    'maintenance', v_manager, 'Clutch');

  raise notice 'seeded % bookings', (select count(*) from bookings where tenant_id = v_tenant);
end $$;

-- ============================================================
-- TELEMETRY — trackers, fences, and a starting position each
--
-- The demo tenant has telemetry switched on. A tenant without it
-- gets no map at all rather than an empty one.
--
-- Nothing here pretends hardware exists: every device below is
-- marked as un-installed until a real serial replaces it, and every
-- position written by scripts/simulate-telemetry.mjs carries
-- source='simulator' from insert to screen.
-- ============================================================

update tenants
set telemetry_enabled = true,
    telemetry_stale_after_seconds = 600
where slug = 'adventourage';

-- Geofences around Midway and Deer Creek. Per category, on purpose:
-- one ring for the whole fleet would flag every jet ski on the
-- reservoir as out of bounds forever, and a dispatcher who sees that
-- once stops reading geofence alerts.
insert into geofences (tenant_id, label, kind, applies_to, ring, colour)
select 'a0000000-0000-4000-8000-000000000001'::uuid, v.label, v.kind::geofence_kind,
       v.applies_to::machine_category[], v.ring::jsonb, v.colour
from (values
  ('Trail permit area', 'allowed', '{utv,atv,snowmobile}',
   '[[-111.5450,40.4700],[-111.4050,40.4700],[-111.4050,40.5750],[-111.5450,40.5750]]',
   '#5C847C'),
  ('Deer Creek reservoir', 'allowed', '{jetski}',
   '[[-111.5450,40.3850],[-111.4750,40.3850],[-111.4750,40.4400],[-111.5450,40.4400]]',
   '#3F5F58'),
  ('Marina no-wake', 'no_wake', '{jetski}',
   '[[-111.5290,40.4010],[-111.5150,40.4010],[-111.5150,40.4110],[-111.5290,40.4110]]',
   '#FFB033'),
  ('Wilson ranch — private', 'exclusion', '{}',
   '[[-111.4900,40.5300],[-111.4650,40.5300],[-111.4650,40.5480],[-111.4900,40.5480]]',
   '#C0553C')
) as v(label, kind, applies_to, ring, colour)
where not exists (
  select 1 from geofences g
  where g.tenant_id = 'a0000000-0000-4000-8000-000000000001' and g.label = v.label);

-- One tracker per in-service machine. installed_at is NULL and the
-- serials are obviously placeholders: these are the rows a real
-- fitting session would update, not a claim that anything is fitted.
insert into devices (tenant_id, machine_id, serial, label, active, installed_at)
select m.tenant_id, m.id, 'PENDING-' || m.code, 'Not yet fitted', true, null
from machines m
where m.tenant_id = 'a0000000-0000-4000-8000-000000000001'
  and m.state = 'in_service'
on conflict (tenant_id, serial) do nothing;

-- A starting fix for whatever is out on a rental right now, so the
-- Today map has something on it the moment the seed finishes.
do $$
declare
  v_tenant uuid := 'a0000000-0000-4000-8000-000000000001';
  it record;
  v_frames jsonb := '[]'::jsonb;
  v_i integer := 0;
begin
  for it in
    select distinct bi.machine_id, m.category
    from booking_items bi
    join bookings b on b.id = bi.booking_id
    join machines m on m.id = bi.machine_id
    where b.status = 'checked_out' and b.tenant_id = v_tenant
  loop
    v_i := v_i + 1;
    v_frames := v_frames || jsonb_build_object(
      'machine_id', it.machine_id,
      -- Scattered inside the permit area / on the reservoir, so the
      -- board opens clean rather than with invented alerts.
      'lat', case when it.category = 'jetski' then 40.4100 else 40.5050 end
             + (v_i % 5) * 0.006,
      'lon', case when it.category = 'jetski' then -111.5100 else -111.4800 end
             + (v_i % 4) * 0.008,
      'heading_deg', (v_i * 47) % 360,
      'speed_mph', 8 + (v_i * 3) % 22);
  end loop;

  if jsonb_array_length(v_frames) > 0 then
    perform app.ingest_telemetry(v_tenant, 'simulator', v_frames);
  end if;
end $$;
