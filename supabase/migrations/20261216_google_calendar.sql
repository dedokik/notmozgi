-- Supabase → SQL Editor → Run. Existing rows are preserved.
alter table public.events add column if not exists start_time time;
alter table public.events add column if not exists duration_minutes integer not null default 60;
alter table public.events add column if not exists reminder_options text[] not null default array['day_before']::text[];
alter table public.events add column if not exists google_event_id text;

-- DELETE webhooks also need user_id; default replica identity only sends the PK.
alter table public.events replica identity full;
