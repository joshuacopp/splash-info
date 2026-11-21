-- site-link-sends-01.sql
--
-- APPLIED 2026-11-21 (Supabase migration site_link_sends_01).
--
-- "Email site links" (2026-11-21): one row per site per send, so the sender
-- sees which sites already have the link and which don't -- nobody has to keep
-- a list. Written by splash-forms src/site-links/.
--
--   source_type   'giveaway' | 'form'
--   source_id     giveaways.id / forms.id (no FK: two parent tables)
--   link_version  what the link was built from (giveaway token / form link key
--                 or slug). When it no longer matches the current one, the
--                 site shows "sent an old link" and "Not sent yet" picks it.
--   recipients    the addresses that site's email went to.
--
-- Test sends are not recorded. RLS on, zero policies, no grants: service key only.

create table if not exists public.site_link_sends (
  id             uuid primary key default gen_random_uuid(),
  source_type    text not null check (source_type in ('giveaway', 'form')),
  source_id      uuid not null,
  site_number    integer not null,
  site_name      text,
  link_version   text not null,
  recipients     text[] not null default '{}',
  sent_by_email  text,
  sent_at        timestamptz not null default now()
);

create index if not exists site_link_sends_source
  on public.site_link_sends (source_type, source_id, sent_at desc);

comment on table public.site_link_sends is
  'Email site links (2026-11-21): one row per site per send. Written by splash-forms src/site-links/.';

alter table public.site_link_sends enable row level security;
revoke all on public.site_link_sends from anon, authenticated;
