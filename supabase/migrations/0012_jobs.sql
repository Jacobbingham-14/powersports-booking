-- ============================================================
-- 0012 — SCHEDULED WORK
--
-- Two jobs: release expired holds, and drain the notification
-- outbox. Both are plain SQL functions so they can be tested
-- directly and invoked from anywhere — pg_cron on Supabase, a
-- Vercel cron hitting an Edge Function, or a developer at a psql
-- prompt. Nothing about the correctness of the system depends on
-- which scheduler is used.
-- ============================================================

-- ── outbox worker ────────────────────────────────────────────
--
-- Claim-then-send, not send-then-mark. SKIP LOCKED means two workers
-- can run at once without either sending the same mail twice, and a
-- worker that dies mid-flight leaves rows in 'sending' that the
-- requeue below picks up rather than losing them.

create or replace function app.claim_notifications(p_limit integer default 25)
returns setof notifications
language plpgsql
set search_path = ''
as $$
begin
  return query
  with due as (
    select n.id
    from public.notifications n
    where n.state in ('queued', 'failed')
      and n.scheduled_for <= now()
      and n.attempts < 5
    order by n.scheduled_for
    limit p_limit
    for update skip locked
  )
  update public.notifications n
  set state = 'sending', attempts = n.attempts + 1
  from due
  where n.id = due.id
  returning n.*;
end $$;

create or replace function app.mark_notification_sent(
  p_id uuid, p_provider text, p_provider_ref text
) returns void
language sql
set search_path = ''
as $$
  update public.notifications
  set state = 'sent', sent_at = now(), provider = p_provider,
      provider_ref = p_provider_ref, last_error = null
  where id = p_id
$$;

create or replace function app.mark_notification_failed(p_id uuid, p_error text)
returns void
language sql
set search_path = ''
as $$
  update public.notifications
  set state = (case when attempts >= 5 then 'failed' else 'queued' end)::public.notification_state,
      last_error = p_error,
      -- Back off: 2, 4, 8, 16, 32 minutes.
      scheduled_for = now() + make_interval(mins => power(2, least(attempts, 5))::int)
  where id = p_id
$$;

-- A worker that was killed between claiming and sending leaves rows
-- stuck in 'sending'. Nothing was sent, so they go back on the queue.
create or replace function app.requeue_stalled_notifications(p_older_than interval default '10 minutes')
returns integer
language sql
set search_path = ''
as $$
  with fixed as (
    update public.notifications
    set state = 'queued'
    where state = 'sending' and updated_at < now() - p_older_than
    returning 1
  )
  select count(*)::int from fixed
$$;

-- ── the public entry points the schedulers call ──────────────
-- service_role only; granted in the loop at the bottom of 0011 for
-- everything already created, and explicitly here for these.

create or replace function public.run_notification_maintenance()
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select jsonb_build_object('requeued', app.requeue_stalled_notifications())
$$;

revoke execute on function public.run_expiry_job(),
                          public.run_notification_maintenance()
  from public, anon, authenticated;
grant execute on function public.run_expiry_job(),
                         public.run_notification_maintenance()
  to service_role;

-- This migration added volatile helpers to schema app AFTER 0011
-- locked it down, so the lockdown is re-applied. Any future
-- migration that creates an app function must end the same way.
select app.enforce_privileges();

-- ── pg_cron, when the platform has it ────────────────────────
--
-- Guarded so the same migration applies to a bare Postgres in CI.
-- If pg_cron is absent the jobs simply are not scheduled, and the
-- Edge Function endpoints remain the way to run them.
-- Scheduling is an optimisation, not a correctness requirement: both
-- jobs are idempotent SQL functions that any scheduler can drive. So
-- a database that cannot install or schedule pg_cron must not fail
-- the migration — it must say so and carry on, with the Edge Function
-- endpoints as the fallback.
do $$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    raise notice 'pg_cron unavailable — drive run_expiry_job() externally (docs/OPERATIONS.md)';
    return;
  end if;

  begin
    execute 'create extension if not exists pg_cron';

    perform cron.unschedule(jobname)
    from cron.job
    where jobname in ('release-expired-holds', 'notification-maintenance');

    perform cron.schedule(
      'release-expired-holds',
      '* * * * *',
      $cron$ select public.run_expiry_job() $cron$);

    perform cron.schedule(
      'notification-maintenance',
      '*/5 * * * *',
      $cron$ select public.run_notification_maintenance() $cron$);

    raise notice 'pg_cron: expiry and outbox maintenance scheduled';
  exception when others then
    raise notice 'pg_cron present but could not be scheduled (%). Drive the jobs externally — see docs/OPERATIONS.md', sqlerrm;
  end;
end $$;
