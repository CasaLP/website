-- Replaces the old ONyc-only pg_net trigger with a daily pg_cron call to the
-- `daily-valuation` Supabase Edge Function.
--
-- PREREQUISITE (run once in Supabase SQL Editor with your real values BEFORE scheduling):
--   select vault.create_secret('https://esragkfgixxnppfpsxvd.supabase.co', 'project_url');
--   select vault.create_secret('<your-CRON_SECRET-value>', 'cron_secret');

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

-- Unschedule the old ONyc-only cron job (once unscheduled, nothing inserts into
-- nav_fetch_requests, so the old apply_onyc_nav_response trigger is a no-op).
do $$
begin
  if exists (select 1 from cron.job where jobname = 'onyc-daily-valuation') then
    perform cron.unschedule('onyc-daily-valuation');
  end if;
  if exists (select 1 from cron.job where jobname = 'multi-token-daily-valuation') then
    perform cron.unschedule('multi-token-daily-valuation');
  end if;
end;
$$;

-- Schedule the Edge Function daily at 13:15 UTC (same time as before)
select cron.schedule(
  'multi-token-daily-valuation',
  '15 13 * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
           || '/functions/v1/daily-valuation',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $$
);
