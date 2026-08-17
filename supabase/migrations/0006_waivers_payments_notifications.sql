-- ============================================================
-- 0006 — SIGNATURES, THE MONEY LEDGER, INSPECTIONS, OUTBOX
--
-- Three append-only records, because all three are things you will
-- one day have to prove to somebody who is angry:
--
--   waiver_signatures — what text, signed by whom, when, from where
--   payment_events    — every movement of money and who caused it
--   booking_events    — every state change (0004)
--
-- Plus the notifications outbox, which exists so the UI can only
-- claim a message was sent when a row says it was.
-- ============================================================

create table waiver_signatures (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants (id) on delete cascade,
  booking_id     uuid not null references bookings (id) on delete cascade,

  -- The document by IDENTITY, not by a version string somebody
  -- retyped. The hash is copied here and checked against the
  -- document on insert, so "which words did they actually agree to"
  -- is answerable from this row alone.
  document_id    uuid not null references waiver_documents (id) on delete restrict,
  document_version text not null,
  document_sha256  text not null,

  -- Null when the tenant signs per party rather than per rider.
  rider_id       uuid references riders (id) on delete set null,
  signer_name    text not null,
  signer_email   text,

  -- Object-storage path, not the image. A 60 kB data URL per
  -- signature in a row you will read on every booking screen is a
  -- bad trade.
  signature_path text not null,

  signed_at      timestamptz not null default now(),
  ip_address     inet,
  user_agent     text,

  created_at     timestamptz not null default now()
);

create index on waiver_signatures (booking_id);
create index on waiver_signatures (tenant_id, signed_at desc);

comment on table waiver_signatures is
  'Append-only. Never updated, never deleted while the booking exists.';

create or replace function app.waiver_signature_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare d public.waiver_documents;
begin
  select * into d from public.waiver_documents where id = new.document_id;
  if d.id is null then
    raise exception 'waiver document % not found', new.document_id;
  end if;
  if d.tenant_id <> new.tenant_id then
    raise exception 'waiver document belongs to another tenant';
  end if;
  if d.published_at is null then
    raise exception 'cannot sign an unpublished waiver (version %)', d.version;
  end if;
  -- Copy rather than trust: the caller does not get to say which
  -- text this signature covers.
  new.document_version := d.version;
  new.document_sha256  := d.body_sha256;
  return new;
end $$;

create trigger waiver_signatures_guard
  before insert on waiver_signatures
  for each row execute function app.waiver_signature_guard();

create or replace function app.append_only_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is append-only (attempted %)', tg_table_name, tg_op
    using errcode = 'restrict_violation';
end $$;

create trigger waiver_signatures_append_only
  before update or delete on waiver_signatures
  for each row execute function app.append_only_guard();

-- ============================================================
-- MONEY
--
-- One append-only ledger. Balances on the booking row are a
-- materialisation maintained here, never written by callers; a test
-- replays the ledger and asserts they agree.
--
-- Stripe Connect: each operator connects their own account, so
-- charges are created on their behalf and settle to them. The
-- platform fee is tenant config defaulting to ZERO — the business
-- model is undecided and nothing here assumes one.
-- ============================================================

create table payment_events (
  id            bigint primary key generated always as identity,
  tenant_id     uuid not null references tenants (id) on delete cascade,
  booking_id    uuid not null references bookings (id) on delete restrict,

  kind          payment_event_kind not null,
  -- What this money is FOR. The deposit is authorised and released
  -- separately from the rental, and conflating them is how a
  -- customer ends up "paid" for a hold that was never captured.
  purpose       text not null check (purpose in ('rental', 'deposit', 'fee')),

  amount_cents  integer not null check (amount_cents >= 0),
  currency      char(3) not null default 'USD',

  processor     text not null default 'stripe',
  processor_ref text,                       -- pi_…, re_…, ch_…
  processor_object jsonb,

  -- Who caused it. Null actor = the system (a webhook, the expiry
  -- job); a staff id means a person pressed a button.
  staff_id      uuid references staff_memberships (id) on delete set null,
  note          text,
  occurred_at   timestamptz not null default now()
);

create index on payment_events (booking_id, occurred_at);
create index on payment_events (tenant_id, occurred_at desc);

-- Webhooks retry. Replaying the same Stripe event must not double
-- the money.
create unique index payment_events_idempotent
  on payment_events (processor, processor_ref, kind, purpose)
  where processor_ref is not null;

comment on table payment_events is
  'Append-only ledger, in integer cents. bookings.paid_cents / refunded_cents / deposit_held_cents are derived from it by trigger.';

create trigger payment_events_append_only
  before update or delete on payment_events
  for each row execute function app.append_only_guard();

-- The one definition of how an event moves a balance. Used by the
-- trigger AND by the test that replays the ledger from scratch.
create or replace function app.ledger_delta(p_kind payment_event_kind, p_purpose text, p_amount integer)
returns table (d_paid integer, d_refunded integer, d_deposit integer)
language sql immutable strict parallel safe
set search_path = ''
as $$
  select
    case
      when p_purpose in ('rental', 'fee') and p_kind in ('capture', 'charge') then p_amount
      when p_purpose = 'deposit' and p_kind = 'capture' then p_amount   -- damage actually charged
      else 0
    end,
    case when p_kind = 'refund' then p_amount else 0 end,
    case
      when p_purpose = 'deposit' and p_kind = 'authorize' then p_amount
      when p_purpose = 'deposit' and p_kind in ('void', 'capture') then -p_amount
      else 0
    end
$$;

create or replace function app.payment_events_apply()
returns trigger
language plpgsql
set search_path = ''
as $$
declare d record;
begin
  select * into d from app.ledger_delta(new.kind, new.purpose, new.amount_cents);
  update public.bookings
  set paid_cents         = paid_cents + d.d_paid,
      refunded_cents     = refunded_cents + d.d_refunded,
      deposit_held_cents = greatest(0, deposit_held_cents + d.d_deposit)
  where id = new.booking_id;
  return new;
end $$;

create trigger payment_events_apply
  after insert on payment_events
  for each row execute function app.payment_events_apply();

-- ============================================================
-- INSPECTIONS — the photo walkaround
-- ============================================================

create table inspections (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants (id) on delete cascade,
  booking_id      uuid not null references bookings (id) on delete cascade,
  booking_item_id uuid not null references booking_items (id) on delete cascade,
  phase           inspection_phase not null,

  -- Object-storage paths. Four at checkout by convention (front,
  -- rear, both sides); the count is not enforced in the database
  -- because a genuinely damaged machine deserves more.
  photos          jsonb not null default '[]'::jsonb,
  damage_note     text,
  engine_hours    numeric(10,1),
  fuel_level      smallint check (fuel_level between 0 and 100),

  staff_id        uuid references staff_memberships (id) on delete set null,
  created_at      timestamptz not null default now(),

  unique (booking_item_id, phase)
);

create index on inspections (booking_id);

comment on column inspections.damage_note is
  'Free text plus photos in v1. Structured damage taxonomy is deliberately not built until real returns show what the categories are.';

-- ============================================================
-- NOTIFICATIONS OUTBOX
--
-- Every email is a row before it is a message. The UI reads the row.
-- If a screen says "confirmation sent", a row said so first —
-- transactional email only in v1, and no SMS anywhere.
-- ============================================================

create table notifications (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants (id) on delete cascade,
  booking_id    uuid references bookings (id) on delete cascade,

  channel       text not null default 'email' check (channel in ('email')),
  template      text not null,              -- booking_confirmed | booking_cancelled | pre_trip_reminder
  to_email      text not null,
  to_name       text,
  subject       text not null,
  payload       jsonb not null default '{}'::jsonb,

  state         notification_state not null default 'queued',
  scheduled_for timestamptz not null default now(),
  attempts      smallint not null default 0,
  last_error    text,
  provider      text,
  provider_ref  text,
  sent_at       timestamptz,

  -- Stops a retried transition from mailing the customer twice.
  dedupe_key    text not null,

  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (tenant_id, dedupe_key)
);

create index on notifications (state, scheduled_for)
  where state in ('queued', 'failed');
create index on notifications (booking_id);

create trigger notifications_touch before update on notifications
  for each row execute function app.touch_updated_at();

comment on table notifications is
  'Outbox. A worker drains it; nothing sends mail inline with a booking transaction, so a mail outage cannot fail a payment.';

create or replace function app.enqueue_notification(
  p_booking uuid,
  p_template text,
  p_subject text,
  p_payload jsonb default '{}'::jsonb,
  p_scheduled_for timestamptz default now(),
  p_dedupe_suffix text default ''
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
  b public.bookings;
  c public.customers;
begin
  select * into b from public.bookings where id = p_booking;
  select * into c from public.customers where id = b.customer_id;

  insert into public.notifications
    (tenant_id, booking_id, template, to_email, to_name, subject, payload, scheduled_for, dedupe_key)
  values
    (b.tenant_id, b.id, p_template, c.email, c.full_name, p_subject, p_payload, p_scheduled_for,
     b.id::text || ':' || p_template || case when p_dedupe_suffix = '' then '' else ':' || p_dedupe_suffix end)
  on conflict (tenant_id, dedupe_key) do nothing
  returning id into v_id;

  return v_id;
end $$;
