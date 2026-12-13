-- Daily portfolio books, kept separate from accounts_migration,
-- transactions_migration, and weekly_snapshots_migration.
--
-- Manual entries are deposits, withdrawals, and yield withdrawals.
-- Everything else is derived from ONyc units and the published NAV.

create table public.nav_rates (
  as_of date primary key,
  nav numeric(20, 10) not null check (nav > 0),
  source text not null default 'onre',
  created_at timestamptz not null default now()
);

create table public.portfolio_accounts (
  id bigint generated always as identity primary key,
  legacy_account_id bigint unique,
  address text not null unique,
  status text not null default 'active' check (status in ('active', 'inactive')),
  onyc_units numeric(24, 12) not null default 0 check (onyc_units >= 0),
  profit_share numeric(8, 6) not null default 0.25 check (profit_share >= 0 and profit_share <= 1),
  fee_unsettled numeric(20, 8) not null default 0 check (fee_unsettled >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.cashflows (
  id bigint generated always as identity primary key,
  account_id bigint not null references public.portfolio_accounts (id),
  occurred_on date not null,
  kind text not null check (kind in ('deposit', 'withdrawal', 'yield_withdrawal')),
  amount_usd numeric(20, 8) not null check (amount_usd > 0),
  nav numeric(20, 10) not null check (nav > 0),
  units_delta numeric(24, 12) not null,
  method text,
  note text,
  created_at timestamptz not null default now()
);

create index cashflows_account_occurred_on_idx
  on public.cashflows (account_id, occurred_on);

create table public.daily_valuations (
  account_id bigint not null references public.portfolio_accounts (id),
  as_of date not null,
  nav numeric(20, 10) not null check (nav > 0),
  units numeric(24, 12) not null check (units >= 0),
  gross_value numeric(20, 8) not null,
  net_flow_usd numeric(20, 8) not null default 0,
  gain_usd numeric(20, 8) not null default 0,
  fee_usd numeric(20, 8) not null default 0,
  fee_unsettled numeric(20, 8) not null default 0 check (fee_unsettled >= 0),
  primary key (account_id, as_of)
);

-- Internal queue so the NAV response handler ignores unrelated HTTP calls.
create table public.nav_fetch_requests (
  request_id bigint primary key,
  requested_on date not null,
  created_at timestamptz not null default now()
);

alter table public.nav_rates enable row level security;
alter table public.portfolio_accounts enable row level security;
alter table public.cashflows enable row level security;
alter table public.daily_valuations enable row level security;
alter table public.nav_fetch_requests enable row level security;

grant select on public.nav_rates to anon, authenticated;
grant select on public.portfolio_accounts to anon, authenticated;
grant select on public.cashflows to anon, authenticated;
grant select on public.daily_valuations to anon, authenticated;

grant select, insert, update, delete on public.nav_rates to service_role;
grant select, insert, update, delete on public.portfolio_accounts to service_role;
grant select, insert, update, delete on public.cashflows to service_role;
grant select, insert, update, delete on public.daily_valuations to service_role;
grant select, insert, update, delete on public.nav_fetch_requests to service_role;

grant usage, select on sequence public.portfolio_accounts_id_seq to service_role;
grant usage, select on sequence public.cashflows_id_seq to service_role;

create policy "public read nav rates"
  on public.nav_rates
  for select
  to anon, authenticated
  using (true);

create policy "public read portfolio accounts"
  on public.portfolio_accounts
  for select
  to anon, authenticated
  using (true);

create policy "public read cashflows"
  on public.cashflows
  for select
  to anon, authenticated
  using (true);

create policy "public read daily valuations"
  on public.daily_valuations
  for select
  to anon, authenticated
  using (true);

-- Opening NAVs for the latest snapshot of each active account.
insert into public.nav_rates (as_of, nav, source)
values
  (date '2026-12-06', 1.173182286, 'onre'),
  (date '2026-03-08', 1.082836745976820849, 'onre');

insert into public.portfolio_accounts (
  legacy_account_id,
  address,
  status,
  onyc_units,
  profit_share,
  fee_unsettled
)
select
  a.id,
  a.address,
  'active',
  s.total_value / n.nav,
  0.25,
  coalesce(s.fee_accrued_unsettled, 0)
from public.accounts_migration a
join lateral (
  select total_value, fee_accrued_unsettled, week_ending
  from public.weekly_snapshots_migration
  where account_id = a.id
  order by week_ending desc
  limit 1
) s on true
join public.nav_rates n on n.as_of = s.week_ending
where a.status = 'active';

insert into public.daily_valuations (
  account_id,
  as_of,
  nav,
  units,
  gross_value,
  net_flow_usd,
  gain_usd,
  fee_usd,
  fee_unsettled
)
select
  p.id,
  s.week_ending,
  n.nav,
  p.onyc_units,
  s.total_value,
  0,
  0,
  0,
  p.fee_unsettled
from public.portfolio_accounts p
join lateral (
  select total_value, week_ending
  from public.weekly_snapshots_migration
  where account_id = p.legacy_account_id
  order by week_ending desc
  limit 1
) s on true
join public.nav_rates n on n.as_of = s.week_ending;

create or replace function public.record_daily_valuations(p_as_of date, p_nav numeric)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  r public.portfolio_accounts%rowtype;
  v_prev public.daily_valuations%rowtype;
  v_existing_fee numeric(20, 8);
  v_deposits numeric(20, 8);
  v_withdrawals numeric(20, 8);
  v_yield numeric(20, 8);
  v_net_flow numeric(20, 8);
  v_flow_for_gain numeric(20, 8);
  v_gross numeric(20, 8);
  v_gain numeric(20, 8);
  v_fee numeric(20, 8);
  v_unsettled numeric(20, 8);
  v_has_prev boolean;
  v_count integer := 0;
begin
  if p_nav is null or p_nav <= 0 then
    raise exception 'NAV must be positive';
  end if;

  insert into public.nav_rates (as_of, nav)
  values (p_as_of, p_nav)
  on conflict (as_of) do update set nav = excluded.nav;

  for r in
    select *
    from public.portfolio_accounts
    where status = 'active'
    order by id
  loop
    v_prev := null;
    select *
    into v_prev
    from public.daily_valuations
    where account_id = r.id
      and as_of < p_as_of
    order by as_of desc
    limit 1;
    v_has_prev := found;

    v_existing_fee := 0;
    select fee_usd
    into v_existing_fee
    from public.daily_valuations
    where account_id = r.id
      and as_of = p_as_of;
    if not found then
      v_existing_fee := 0;
    end if;

    if not v_has_prev then
      v_deposits := 0;
      v_withdrawals := 0;
      v_yield := 0;
      v_net_flow := 0;
      v_gain := 0;
      v_fee := 0;
      v_gross := round(r.onyc_units * p_nav, 8);
      v_unsettled := r.fee_unsettled - v_existing_fee;
    else
      select
        coalesce(sum(amount_usd) filter (where kind = 'deposit'), 0),
        coalesce(sum(amount_usd) filter (where kind = 'withdrawal'), 0),
        coalesce(sum(amount_usd) filter (where kind = 'yield_withdrawal'), 0)
      into v_deposits, v_withdrawals, v_yield
      from public.cashflows
      where account_id = r.id
        and occurred_on > v_prev.as_of
        and occurred_on <= p_as_of;

      v_net_flow := v_deposits - v_withdrawals;
      v_flow_for_gain := v_deposits - v_withdrawals - v_yield;
      v_gross := round(r.onyc_units * p_nav, 8);
      v_gain := v_gross - v_prev.gross_value - v_flow_for_gain;
      v_fee := round(greatest(v_gain, 0) * r.profit_share, 8);
      v_unsettled := r.fee_unsettled - v_existing_fee + v_fee;
    end if;

    if v_unsettled < 0 then
      raise exception 'Unsettled profit share for account % would become negative', r.id;
    end if;

    insert into public.daily_valuations (
      account_id,
      as_of,
      nav,
      units,
      gross_value,
      net_flow_usd,
      gain_usd,
      fee_usd,
      fee_unsettled
    )
    values (
      r.id,
      p_as_of,
      p_nav,
      r.onyc_units,
      v_gross,
      v_net_flow,
      v_gain,
      v_fee,
      v_unsettled
    )
    on conflict (account_id, as_of) do update
    set
      nav = excluded.nav,
      units = excluded.units,
      gross_value = excluded.gross_value,
      net_flow_usd = excluded.net_flow_usd,
      gain_usd = excluded.gain_usd,
      fee_usd = excluded.fee_usd,
      fee_unsettled = excluded.fee_unsettled;

    update public.portfolio_accounts
    set
      fee_unsettled = v_unsettled,
      updated_at = now()
    where id = r.id;

    r.fee_unsettled := v_unsettled;
    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$$;

create or replace function public.record_cashflow(
  p_legacy_account_id bigint,
  p_kind text,
  p_amount_usd numeric,
  p_occurred_on date,
  p_method text default null,
  p_note text default null,
  p_nav numeric default null
)
returns public.cashflows
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_account public.portfolio_accounts%rowtype;
  v_nav numeric(20, 10);
  v_units_delta numeric(24, 12);
  v_row public.cashflows%rowtype;
  v_day record;
begin
  if p_kind not in ('deposit', 'withdrawal', 'yield_withdrawal') then
    raise exception 'kind must be deposit, withdrawal, or yield_withdrawal';
  end if;
  if p_amount_usd is null or p_amount_usd <= 0 then
    raise exception 'amount must be positive';
  end if;

  v_account := null;
  select *
  into v_account
  from public.portfolio_accounts
  where legacy_account_id = p_legacy_account_id
    and status = 'active';
  if not found then
    raise exception 'No active portfolio account for legacy id %', p_legacy_account_id;
  end if;

  if p_nav is not null then
    v_nav := p_nav;
  else
    select nav
    into v_nav
    from public.nav_rates
    where as_of <= p_occurred_on
    order by as_of desc
    limit 1;
  end if;
  if v_nav is null or v_nav <= 0 then
    raise exception 'No NAV on or before %', p_occurred_on;
  end if;

  if p_kind = 'deposit' then
    v_units_delta := p_amount_usd / v_nav;
  else
    v_units_delta := - (p_amount_usd / v_nav);
  end if;

  if p_kind = 'yield_withdrawal' and p_amount_usd > v_account.fee_unsettled then
    raise exception 'Yield withdrawal % exceeds unsettled profit share %', p_amount_usd, v_account.fee_unsettled;
  end if;
  if v_account.onyc_units + v_units_delta < 0 then
    raise exception 'Cashflow would make ONyc units negative';
  end if;

  insert into public.cashflows (
    account_id,
    occurred_on,
    kind,
    amount_usd,
    nav,
    units_delta,
    method,
    note
  )
  values (
    v_account.id,
    p_occurred_on,
    p_kind,
    p_amount_usd,
    v_nav,
    v_units_delta,
    p_method,
    p_note
  )
  returning * into v_row;

  update public.portfolio_accounts
  set
    onyc_units = onyc_units + v_units_delta,
    fee_unsettled = case
      when p_kind = 'yield_withdrawal' then fee_unsettled - p_amount_usd
      else fee_unsettled
    end,
    updated_at = now()
  where id = v_account.id;

  for v_day in
    select as_of, nav
    from public.nav_rates
    where as_of >= p_occurred_on
    order by as_of
  loop
    perform public.record_daily_valuations(v_day.as_of, v_day.nav);
  end loop;

  return v_row;
end;
$$;

revoke all on function public.record_daily_valuations(date, numeric) from public, anon, authenticated;
revoke all on function public.record_cashflow(bigint, text, numeric, date, text, text, numeric) from public, anon, authenticated;
grant execute on function public.record_daily_valuations(date, numeric) to service_role;
grant execute on function public.record_cashflow(bigint, text, numeric, date, text, text, numeric) to service_role;

create or replace function public.apply_onyc_nav_response()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_nav numeric;
  v_requested_on date;
begin
  select requested_on
  into v_requested_on
  from public.nav_fetch_requests
  where request_id = new.id;

  if v_requested_on is null then
    return new;
  end if;

  if new.status_code = 200 and new.content ~ '^[0-9]+(\.[0-9]+)?$' then
    v_nav := new.content::numeric;
    perform public.record_daily_valuations(v_requested_on, v_nav);
  else
    raise warning 'ONyc NAV fetch % failed: status % error %', new.id, new.status_code, new.error_msg;
  end if;

  delete from public.nav_fetch_requests where request_id = new.id;
  return new;
end;
$$;

revoke all on function public.apply_onyc_nav_response() from public, anon, authenticated;
