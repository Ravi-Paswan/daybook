-- Daybook phone notifications (budget reminders) — run ONCE in Supabase: SQL Editor → New query → paste → Run.
-- Safe to run again. Before running, replace <CRON_SECRET> below with the CRON_SECRET secret of the
-- budget-push Edge Function (a filled-in copy is made locally in supabase/local/, which is never committed).
--
-- push_subscriptions: one row per device that turned notifications on (only the server reads it).
-- push_log: which reminders were already sent, so each goes out once.
-- A cron job calls the budget-push function every 15 minutes; the function decides what's due.

create table if not exists public.push_subscriptions (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  endpoint   text        not null check (char_length(endpoint) between 10 and 1000),
  p256dh     text        not null check (char_length(p256dh) <= 200),
  auth       text        not null check (char_length(auth) <= 100),
  device     text        check (char_length(device) <= 40),
  tz         text        check (char_length(tz) <= 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, endpoint)
);
create index if not exists push_subscriptions_endpoint_idx on public.push_subscriptions (endpoint);

create table if not exists public.push_log (
  user_id uuid        not null references auth.users (id) on delete cascade,
  key     text        not null check (char_length(key) <= 80),
  sent_at timestamptz not null default now(),
  primary key (user_id, key)
);

-- Row Level Security on and no policies: the app's users can't read or change these tables; only the
-- Edge Function (with the service key) can.
alter table public.push_subscriptions enable row level security;
alter table public.push_log enable row level security;
revoke all on public.push_subscriptions from anon, authenticated;
revoke all on public.push_log from anon, authenticated;

-- The scheduler and the HTTP client.
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- Every 15 minutes: ask budget-push to send what's due.
select cron.unschedule('daybook-budget-push') where exists (select 1 from cron.job where jobname = 'daybook-budget-push');
select cron.schedule(
  'daybook-budget-push',
  '*/15 * * * *',
  $job$
  select net.http_post(
    url := 'https://rvqjurcnzvdqfqtqphrf.supabase.co/functions/v1/budget-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', '<CRON_SECRET>'),
    body := '{"action":"run"}'::jsonb,
    timeout_milliseconds := 20000
  );
  $job$
);
