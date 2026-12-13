-- Fetches the ONyc live NAV once a day and writes that day's valuations.
-- Requires the pg_net and pg_cron extensions.

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

drop trigger if exists onyc_nav_response on net._http_response;

create trigger onyc_nav_response
  after insert on net._http_response
  for each row
  execute function public.apply_onyc_nav_response();

do $$
begin
  if exists (select 1 from cron.job where jobname = 'onyc-daily-valuation') then
    perform cron.unschedule('onyc-daily-valuation');
  end if;
end;
$$;

select cron.schedule(
  'onyc-daily-valuation',
  '15 13 * * *',
  $$
  insert into public.nav_fetch_requests (request_id, requested_on)
  select net.http_get(
    url := 'https://core.api.onre.finance/data/live-nav',
    timeout_milliseconds := 5000
  ), (timezone('utc', now()))::date;
  $$
);
