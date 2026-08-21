-- ============================================================
-- LOCAL PLATFORM SHIM — never applied to Supabase.
--
-- Supabase hands you a database that already has an `auth` schema,
-- the `anon` / `authenticated` / `service_role` roles, and the
-- `auth.uid()` / `auth.jwt()` helpers. A vanilla Postgres does not.
--
-- This file creates just enough of that surface for the real
-- migrations in supabase/migrations/ to apply unchanged against a
-- throwaway cluster, so CI and `npm test` exercise the SAME sql the
-- hosted project runs — including every RLS policy.
--
-- If this file and Supabase ever disagree, this file is the bug.
-- ============================================================

create schema if not exists auth;
create schema if not exists extensions;
create schema if not exists storage;

-- ── roles ────────────────────────────────────────────────────
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then
    create role authenticator noinherit login;
  end if;
end $$;

grant anon, authenticated, service_role to authenticator;
grant usage on schema auth, extensions, storage to anon, authenticated, service_role;

-- ── default privileges ───────────────────────────────────────
-- THIS IS NOT COSMETIC. A real Supabase project ships with these,
-- granting anon and authenticated EVERY privilege on any table
-- created in `public` afterwards:
--
--   alter default privileges in schema public
--     grant all on tables to postgres, anon, authenticated, service_role;
--
-- Without them here, a migration that creates a table and forgets to
-- lock it down looks fine locally and is world-writable in
-- production — which is exactly what happened to the telemetry
-- tables in 0014. Replicating the footgun is the only way the
-- security tests can catch it.
alter default privileges in schema public
  grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public
  grant execute on functions to anon, authenticated, service_role;

-- ── auth.users ───────────────────────────────────────────────
-- The columns this codebase reads, plus the ones GoTrue needs to
-- authenticate somebody. encrypted_password is here so the seed can
-- create staff that can actually sign in locally — without it the
-- operator app cannot be run or demonstrated outside a real project.
create table if not exists auth.users (
  id                 uuid primary key default gen_random_uuid(),
  instance_id        uuid,
  aud                text default 'authenticated',
  role               text default 'authenticated',
  email              text unique,
  phone              text,
  encrypted_password text,
  email_confirmed_at timestamptz,
  last_sign_in_at    timestamptz,
  raw_app_meta_data  jsonb not null default '{}'::jsonb,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),

  -- GoTrue scans these into Go strings, which cannot hold NULL: a row
  -- inserted by hand with them unset makes every sign-in fail with a
  -- 500 and "Database error querying schema", which names nothing
  -- useful. They are here so the seed's real insert path runs locally
  -- and that failure cannot reach a project again.
  confirmation_token         text default '',
  recovery_token             text default '',
  email_change               text default '',
  email_change_token_new     text default '',
  email_change_token_current text default '',
  phone_change               text default '',
  phone_change_token         text default '',
  reauthentication_token     text default ''
);

-- ── request context ──────────────────────────────────────────
-- PostgREST sets request.jwt.claims per request; these helpers read
-- it. Tests set the same GUC, so a test "signs in" exactly the way a
-- real request does.
create or replace function auth.jwt() returns jsonb
language sql stable as $$
  select coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb,
    '{}'::jsonb
  )
$$;

create or replace function auth.uid() returns uuid
language sql stable as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid
$$;

create or replace function auth.role() returns text
language sql stable as $$
  select coalesce(auth.jwt() ->> 'role', current_setting('role', true))
$$;

create or replace function auth.email() returns text
language sql stable as $$
  select auth.jwt() ->> 'email'
$$;
