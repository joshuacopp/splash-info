-- Security health check (2026-12-07). APPLIED.
--
-- 1. public.security_events -- failed sign-ins and failed authenticator codes,
--    written by splash-dashboard (apps/dashboard-worker/src/security-events.ts).
--    Supabase Auth records successful logins in auth.audit_log_entries but NOT
--    failed password attempts, so without this table there is nothing to count.
-- 2. public.security_health_state -- what the last check saw (the super admin
--    list), so a change between checks can be reported even when it was made
--    by hand in SQL rather than through sysadmin.
-- 3. public.security_health_snapshot(p_since) -- one read that gathers every
--    number the check reports. Read by splash-forms
--    (apps/forms-worker/src/security-health/), which emails the results.
-- 4. Routes the two email kinds to the Cloudflare drain, so a security email
--    does not depend on the Power Automate flow -- one of the things it checks.
--
-- RLS on with no policies (service role only), like every other table here.
-- The function reads auth.* and returns emails and IPs, so EXECUTE is revoked
-- from PUBLIC / anon / authenticated (Postgres grants new functions to PUBLIC).

create table if not exists public.security_events (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  kind       text not null check (kind in (
               'login_failed',      -- wrong email/password
               'login_throttled',   -- rate limiter refused the attempt
               'turnstile_failed',  -- bot check refused the attempt
               'mfa_failed',        -- wrong authenticator code
               'mfa_throttled'      -- too many codes for this account
             )),
  email      text,
  user_id    uuid,
  ip         text,
  detail     text
);
create index if not exists security_events_at_idx on public.security_events (at desc);
alter table public.security_events enable row level security;
revoke all on public.security_events from anon, authenticated;
comment on table public.security_events is
  'Failed sign-in and authenticator-code attempts, written by splash-dashboard. Read by the security health check (splash-forms). Rows older than 180 days are deleted by the daily check.';

create table if not exists public.security_health_state (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.security_health_state enable row level security;
revoke all on public.security_health_state from anon, authenticated;

create or replace function public.security_health_snapshot(p_since timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = public, auth, pg_temp
as $$
  select jsonb_build_object(
    'since', p_since,
    'until', now(),

    'logins_ok', (
      select count(*) from auth.audit_log_entries
      where created_at >= p_since and payload->>'action' = 'login'),

    'event_counts', coalesce((
      select jsonb_object_agg(kind, n) from (
        select kind, count(*) n from public.security_events
        where at >= p_since group by kind) s), '{}'::jsonb),

    'failed_by_email', coalesce((
      select jsonb_agg(jsonb_build_object('email', email, 'count', n, 'ips', ips) order by n desc)
      from (
        select lower(email) email, count(*) n, count(distinct ip) ips
        from public.security_events
        where at >= p_since and kind in ('login_failed', 'login_throttled') and email is not null
        group by lower(email) order by count(*) desc limit 10) s), '[]'::jsonb),

    'failed_by_ip', coalesce((
      select jsonb_agg(jsonb_build_object('ip', ip, 'count', n, 'accounts', accts) order by n desc)
      from (
        select ip, count(*) n, count(distinct lower(email)) accts
        from public.security_events
        where at >= p_since and kind in ('login_failed', 'login_throttled', 'turnstile_failed') and ip is not null
        group by ip order by count(*) desc limit 10) s), '[]'::jsonb),

    'mfa_failed_by_email', coalesce((
      select jsonb_agg(jsonb_build_object('email', email, 'count', n, 'throttled', thr) order by n desc)
      from (
        select lower(email) email, count(*) n, bool_or(kind = 'mfa_throttled') thr
        from public.security_events
        where at >= p_since and kind in ('mfa_failed', 'mfa_throttled')
        group by lower(email) order by count(*) desc limit 10) s), '[]'::jsonb),

    'account_events', coalesce((
      select jsonb_agg(jsonb_build_object(
               'at', created_at,
               'action', payload->>'action',
               'actor', payload->>'actor_username',
               'target', coalesce(payload->'traits'->>'user_email', payload->>'actor_username')
             ) order by created_at)
      from auth.audit_log_entries
      where created_at >= p_since
        and payload->>'action' in ('user_deleted', 'user_signedup', 'user_invited',
                                   'factor_unenrolled', 'factor_deleted')
        -- an abandoned half-finished enrollment is noise, not a removed factor
        and not (payload->>'action' = 'factor_unenrolled'
                 and payload->'traits'->>'factor_status' = 'unverified')), '[]'::jsonb),

    'new_users', coalesce((
      select jsonb_agg(jsonb_build_object('email', email, 'at', created_at) order by created_at)
      from auth.users where created_at >= p_since), '[]'::jsonb),

    -- Sysadmin changes to who can do what. Day-to-day pricing and shift edits
    -- also land in sysadmin_audit_log and are left out here.
    'access_changes', coalesce((
      select jsonb_agg(jsonb_build_object(
               'at', occurred_at, 'actor', actor_email, 'action', action,
               'target_type', target_type, 'target_id', target_id,
               'target_email', target_email, 'notes', notes, 'after', after
             ) order by occurred_at)
      from (
        select l.*, u.email as target_email
        from public.sysadmin_audit_log l
        left join auth.users u on u.id::text = l.target_id
        where occurred_at >= p_since
          and action not like 'shift\_%'
          and action not like 'pricing\_%'
          and action not in ('update_package', 'update_packages_bulk',
                             'create_location', 'update_location', 'grant_tool_noop')
        order by occurred_at limit 100) s), '[]'::jsonb),

    'impersonations', coalesce((
      select jsonb_agg(jsonb_build_object(
               'at', started_at, 'actor', actor_email, 'target', target_email,
               'mode', mode, 'reason', reason
             ) order by started_at)
      from public.auth_impersonation where started_at >= p_since), '[]'::jsonb),

    -- Everyone holding super_admin in any of the three permission domains.
    'super_admins', coalesce((
      select jsonb_agg(x order by x) from (
        select email || ' (site)' x from public.auth_unified where role = 'super_admin'
        union select email || ' (claims)' from public.auth_unified where dc_role = 'super_admin'
        union select email || ' (promotions)' from public.auth_unified where promo_role = 'super_admin'
      ) s where x is not null), '[]'::jsonb),

    -- Accounts that can sign in but have no authenticator. Sign-in is refused
    -- for them past their deadline, but whoever knows the password can still
    -- set one up -- which is why new enrollments are listed below.
    'mfa_not_enrolled', jsonb_build_object(
      'count', (
        select count(*) from auth.users u
        where u.deleted_at is null
          and (u.banned_until is null or u.banned_until < now())
          and not exists (select 1 from auth.mfa_factors f
                          where f.user_id = u.id and f.status = 'verified')),
      'signed_in_30d', coalesce((
        select jsonb_agg(u.email order by u.email) from auth.users u
        where u.deleted_at is null
          and (u.banned_until is null or u.banned_until < now())
          and u.last_sign_in_at > now() - interval '30 days'
          and not exists (select 1 from auth.mfa_factors f
                          where f.user_id = u.id and f.status = 'verified')), '[]'::jsonb)
    ),

    -- Authenticators set up in the window. An account that had none getting
    -- one is how a taken-over dormant account would look.
    'mfa_enrolled', coalesce((
      select jsonb_agg(jsonb_build_object(
               'email', u.email, 'at', f.created_at
             ) order by f.created_at)
      from auth.mfa_factors f join auth.users u on u.id = f.user_id
      where f.created_at >= p_since and f.status = 'verified'), '[]'::jsonb),

    'users_total', (
      select count(*) from auth.users
      where deleted_at is null and (banned_until is null or banned_until < now())),

    'email_queue', jsonb_build_object(
      'sent', (select count(*) from public.outbound_emails where sent_at >= p_since),
      'last_sent_at', (select max(sent_at) from public.outbound_emails),
      -- due over an hour ago and still unsent, not yet given up on
      'late', (select count(*) from public.outbound_emails
               where sent_at is null and send_attempts < 5
                 and scheduled_for < now() - interval '1 hour'),
      'oldest_late', (select min(scheduled_for) from public.outbound_emails
                      where sent_at is null and send_attempts < 5
                        and scheduled_for < now() - interval '1 hour'),
      -- gave up after 5 tries (99 = abandoned by an admin, left out)
      'stuck', (select count(*) from public.outbound_emails
                where sent_at is null and send_attempts between 5 and 98
                  and created_at >= p_since)
    ),

    'jobs', coalesce((
      select jsonb_object_agg(key, jsonb_build_object(
               'last_success_at', last_success_at, 'last_status', last_status))
      from public.mx_sync_state
      where key in ('work_orders_incremental', 'work_orders_reconcile')), '{}'::jsonb)
  );
$$;

revoke execute on function public.security_health_snapshot(timestamptz) from public, anon, authenticated;
grant execute on function public.security_health_snapshot(timestamptz) to service_role;

insert into public.outbound_email_routes (source_kind, transport, from_address, note)
values
  ('security-health', 'cloudflare', 'notifications@splashcarwashes.info',
   'Daily security summary. Off the PA drain so it can report on PA.'),
  ('security-alert', 'cloudflare', 'notifications@splashcarwashes.info',
   'Hourly security threshold alerts. Off the PA drain so it can report on PA.')
on conflict (source_kind) do nothing;
