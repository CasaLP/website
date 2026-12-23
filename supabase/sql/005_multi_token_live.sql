-- Production upgrade to multi-token on-chain daily valuations.
-- Non-destructive: keeps all existing rows in portfolio_accounts, cashflows,
-- and daily_valuations intact while adding tokens, token_prices, daily_holdings,
-- and the new record_daily_snapshot / recompute_valuations_from RPCs.

create table if not exists public.tokens (
  mint text primary key,
  symbol text not null unique,
  decimals integer not null check (decimals >= 0),
  price_source text not null check (
    price_source in ('onre_nav', 'hastra_auto_onchain', 'fixed_usd', 'jupiter')
  ),
  price_source_config jsonb not null default '{}'::jsonb,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.token_prices (
  as_of date not null,
  mint text not null references public.tokens (mint),
  price_usd numeric(20, 10) not null check (price_usd > 0),
  source text not null,
  fetched_at timestamptz not null default now(),
  primary key (as_of, mint)
);

create table if not exists public.daily_holdings (
  account_id bigint not null references public.portfolio_accounts (id),
  as_of date not null,
  mint text not null references public.tokens (mint),
  balance numeric(30, 12) not null check (balance >= 0),
  price_usd numeric(20, 10) not null check (price_usd > 0),
  value_usd numeric(20, 8) not null check (value_usd >= 0),
  primary key (account_id, as_of, mint)
);

create index if not exists daily_holdings_account_as_of_idx
  on public.daily_holdings (account_id, as_of);

-- Relax single-token columns on existing live tables (all existing data preserved)
alter table public.daily_valuations
  add column if not exists valued_at timestamptz,
  alter column nav drop not null,
  alter column units drop not null;

alter table public.cashflows
  add column if not exists occurred_at timestamptz,
  alter column nav drop not null,
  alter column units_delta drop not null;

-- RLS & explicit grants for new tables
alter table public.tokens enable row level security;
alter table public.token_prices enable row level security;
alter table public.daily_holdings enable row level security;

grant select on public.tokens to anon, authenticated;
grant select on public.token_prices to anon, authenticated;
grant select on public.daily_holdings to anon, authenticated;

grant select, insert, update, delete on public.tokens to service_role;
grant select, insert, update, delete on public.token_prices to service_role;
grant select, insert, update, delete on public.daily_holdings to service_role;

drop policy if exists "public read tokens" on public.tokens;
create policy "public read tokens"
  on public.tokens
  for select
  to anon, authenticated
  using (true);

drop policy if exists "public read token_prices" on public.token_prices;
create policy "public read token_prices"
  on public.token_prices
  for select
  to anon, authenticated
  using (true);

drop policy if exists "public read daily_holdings" on public.daily_holdings;
create policy "public read daily_holdings"
  on public.daily_holdings
  for select
  to anon, authenticated
  using (true);

-- Seed tracked tokens (ONyc + Hastra AUTO)
insert into public.tokens (mint, symbol, decimals, price_source, price_source_config, is_active)
values
  (
    '5Y8NV33Vv7WbnLfq3zBcKSdYPrk7g2KoiQoe7M2tcxp5',
    'ONyc',
    9,
    'onre_nav',
    '{"url": "https://core.api.onre.finance/data/live-nav"}'::jsonb,
    true
  ),
  (
    'GNE6oDS6jHrfaV3GQVVCCp37fDnT7PiPuewMKBj2bqNm',
    'AUTO',
    6,
    'hastra_auto_onchain',
    '{"program_id": "5uJgCDrQHfA58fPqLsuU14Srg9quxXNHz91cZ54cq4pK", "price_config_pda": "3wX1buHTojUP1CZuMsmEKhv1DhLZztWKp9igJTwP5Ako"}'::jsonb,
    true
  )
on conflict (mint) do update
set
  symbol = excluded.symbol,
  decimals = excluded.decimals,
  price_source = excluded.price_source,
  price_source_config = excluded.price_source_config,
  is_active = excluded.is_active;

-- Backfill historical ONyc prices and holdings from existing live tables
insert into public.token_prices (as_of, mint, price_usd, source, fetched_at)
select
  as_of,
  '5Y8NV33Vv7WbnLfq3zBcKSdYPrk7g2KoiQoe7M2tcxp5',
  nav,
  source,
  created_at
from public.nav_rates
on conflict (as_of, mint) do nothing;

insert into public.daily_holdings (
  account_id,
  as_of,
  mint,
  balance,
  price_usd,
  value_usd
)
select
  account_id,
  as_of,
  '5Y8NV33Vv7WbnLfq3zBcKSdYPrk7g2KoiQoe7M2tcxp5',
  units,
  nav,
  gross_value
from public.daily_valuations
where units is not null and nav is not null
on conflict (account_id, as_of, mint) do nothing;

-- Fix any opening valuation row that missed deposits dated on or before the first as_of
-- (e.g. Account 3's 2026-06-13 opening deposit before its 2026-06-14 first valuation)
with opening_rows as (
  select distinct on (account_id)
    account_id,
    as_of
  from public.daily_valuations
  order by account_id, as_of asc
),
opening_flows as (
  select
    o.account_id,
    o.as_of,
    coalesce(sum(c.amount_usd) filter (where c.kind = 'deposit'), 0)
      - coalesce(sum(c.amount_usd) filter (where c.kind = 'withdrawal'), 0) as opening_net_flow
  from opening_rows o
  left join public.cashflows c
    on c.account_id = o.account_id
   and c.occurred_on <= o.as_of
  group by o.account_id, o.as_of
)
update public.daily_valuations dv
set net_flow_usd = f.opening_net_flow
from opening_flows f
where dv.account_id = f.account_id
  and dv.as_of = f.as_of
  and dv.net_flow_usd <> f.opening_net_flow;

-- Recomputes net_flow_usd, gain_usd, fee_usd, and fee_unsettled from p_from_date
-- forward using each day's already-observed gross_value. 100% idempotent.
create or replace function public.recompute_valuations_from(
  p_account_id bigint,
  p_from_date date
)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_account public.portfolio_accounts%rowtype;
  v_row public.daily_valuations%rowtype;
  v_prev public.daily_valuations%rowtype;
  v_has_prev boolean;
  v_deposits numeric(20, 8);
  v_withdrawals numeric(20, 8);
  v_yield numeric(20, 8);
  v_net_flow numeric(20, 8);
  v_flow_for_gain numeric(20, 8);
  v_gain numeric(20, 8);
  v_fee numeric(20, 8);
  v_unsettled numeric(20, 8);
  v_latest_unsettled numeric(20, 8);
  v_count integer := 0;
begin
  select *
  into v_account
  from public.portfolio_accounts
  where id = p_account_id;

  if not found then
    raise exception 'No portfolio account with id %', p_account_id;
  end if;

  for v_row in
    select *
    from public.daily_valuations
    where account_id = p_account_id
      and as_of >= p_from_date
    order by as_of asc
  loop
    v_prev := null;
    select *
    into v_prev
    from public.daily_valuations
    where account_id = p_account_id
      and as_of < v_row.as_of
    order by as_of desc
    limit 1;
    v_has_prev := found;

    if not v_has_prev then
      select
        coalesce(sum(amount_usd) filter (where kind = 'deposit'), 0),
        coalesce(sum(amount_usd) filter (where kind = 'withdrawal'), 0)
      into v_deposits, v_withdrawals
      from public.cashflows
      where account_id = p_account_id
        and occurred_on <= v_row.as_of;

      v_net_flow := v_deposits - v_withdrawals;
      v_gain := 0;
      v_fee := 0;
      v_unsettled := v_row.fee_unsettled;
    else
      select
        coalesce(sum(amount_usd) filter (where kind = 'deposit'), 0),
        coalesce(sum(amount_usd) filter (where kind = 'withdrawal'), 0),
        coalesce(sum(amount_usd) filter (where kind = 'yield_withdrawal'), 0)
      into v_deposits, v_withdrawals, v_yield
      from public.cashflows
      where account_id = p_account_id
        and occurred_on > v_prev.as_of
        and occurred_on <= v_row.as_of;

      v_net_flow := v_deposits - v_withdrawals;
      v_flow_for_gain := v_deposits - v_withdrawals - v_yield;
      v_gain := v_row.gross_value - v_prev.gross_value - v_flow_for_gain;
      v_fee := round(greatest(v_gain, 0) * v_account.profit_share, 8);
      v_unsettled := v_prev.fee_unsettled - v_yield + v_fee;

      if v_unsettled < 0 then
        raise exception 'Unsettled profit share for account % on % would become negative (%)',
          p_account_id, v_row.as_of, v_unsettled;
      end if;
    end if;

    update public.daily_valuations
    set
      net_flow_usd = v_net_flow,
      gain_usd = v_gain,
      fee_usd = v_fee,
      fee_unsettled = v_unsettled
    where account_id = p_account_id
      and as_of = v_row.as_of;

    v_count := v_count + 1;
  end loop;

  select
    dv.fee_unsettled - coalesce((
      select sum(c.amount_usd)
      from public.cashflows c
      where c.account_id = p_account_id
        and c.kind = 'yield_withdrawal'
        and c.occurred_on > dv.as_of
    ), 0)
  into v_latest_unsettled
  from public.daily_valuations dv
  where dv.account_id = p_account_id
  order by dv.as_of desc
  limit 1;

  if v_latest_unsettled is not null then
    if v_latest_unsettled < 0 then
      raise exception 'Unsettled profit share for account % would become negative', p_account_id;
    end if;

    update public.portfolio_accounts
    set
      fee_unsettled = v_latest_unsettled,
      updated_at = now()
    where id = p_account_id;
  end if;

  return v_count;
end;
$$;

-- Atomically records a daily multi-token on-chain snapshot from the Edge Function.
create or replace function public.record_daily_snapshot(
  p_as_of date,
  p_valued_at timestamptz,
  p_prices jsonb,
  p_accounts jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_price jsonb;
  v_acct jsonb;
  v_holding jsonb;
  v_account_id bigint;
  v_gross numeric(20, 8);
  v_accounts_updated integer := 0;
  v_holdings_written integer := 0;
begin
  if p_as_of is null then
    raise exception 'p_as_of is required';
  end if;

  for v_price in
    select * from jsonb_array_elements(coalesce(p_prices, '[]'::jsonb))
  loop
    insert into public.token_prices (as_of, mint, price_usd, source, fetched_at)
    values (
      p_as_of,
      v_price->>'mint',
      (v_price->>'price_usd')::numeric(20, 10),
      coalesce(v_price->>'source', 'unknown'),
      coalesce(p_valued_at, now())
    )
    on conflict (as_of, mint) do update
    set
      price_usd = excluded.price_usd,
      source = excluded.source,
      fetched_at = excluded.fetched_at;
  end loop;

  for v_acct in
    select * from jsonb_array_elements(coalesce(p_accounts, '[]'::jsonb))
  loop
    v_account_id := (v_acct->>'account_id')::bigint;

    delete from public.daily_holdings
    where account_id = v_account_id
      and as_of = p_as_of;

    v_gross := 0;

    for v_holding in
      select * from jsonb_array_elements(coalesce(v_acct->'holdings', '[]'::jsonb))
    loop
      insert into public.daily_holdings (
        account_id,
        as_of,
        mint,
        balance,
        price_usd,
        value_usd
      )
      values (
        v_account_id,
        p_as_of,
        v_holding->>'mint',
        (v_holding->>'balance')::numeric(30, 12),
        (v_holding->>'price_usd')::numeric(20, 10),
        round((v_holding->>'value_usd')::numeric, 8)
      );

      v_gross := v_gross + round((v_holding->>'value_usd')::numeric, 8);
      v_holdings_written := v_holdings_written + 1;
    end loop;

    insert into public.daily_valuations (
      account_id,
      as_of,
      valued_at,
      nav,
      units,
      gross_value,
      net_flow_usd,
      gain_usd,
      fee_usd,
      fee_unsettled
    )
    values (
      v_account_id,
      p_as_of,
      coalesce(p_valued_at, now()),
      null,
      null,
      v_gross,
      0,
      0,
      0,
      0
    )
    on conflict (account_id, as_of) do update
    set
      valued_at = excluded.valued_at,
      nav = null,
      units = null,
      gross_value = excluded.gross_value;

    perform public.recompute_valuations_from(v_account_id, p_as_of);
    v_accounts_updated := v_accounts_updated + 1;
  end loop;

  return jsonb_build_object(
    'as_of', p_as_of,
    'accounts_updated', v_accounts_updated,
    'holdings_written', v_holdings_written
  );
end;
$$;

-- Updated record_cashflow: records USD-denominated cashflow without needing NAV
-- or mutating onyc_units, then recomputes accounting columns from p_occurred_on forward.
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
  v_row public.cashflows%rowtype;
begin
  if p_kind not in ('deposit', 'withdrawal', 'yield_withdrawal') then
    raise exception 'kind must be deposit, withdrawal, or yield_withdrawal';
  end if;
  if p_amount_usd is null or p_amount_usd <= 0 then
    raise exception 'amount must be positive';
  end if;

  select *
  into v_account
  from public.portfolio_accounts
  where legacy_account_id = p_legacy_account_id
    and status = 'active';
  if not found then
    raise exception 'No active portfolio account for legacy id %', p_legacy_account_id;
  end if;

  if p_kind = 'yield_withdrawal' and p_amount_usd > v_account.fee_unsettled then
    raise exception 'Yield withdrawal % exceeds unsettled profit share %', p_amount_usd, v_account.fee_unsettled;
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
    p_nav,
    null,
    p_method,
    p_note
  )
  returning * into v_row;

  perform public.recompute_valuations_from(v_account.id, p_occurred_on);

  return v_row;
end;
$$;

revoke all on function public.recompute_valuations_from(bigint, date) from public, anon, authenticated;
revoke all on function public.record_daily_snapshot(date, timestamptz, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.record_cashflow(bigint, text, numeric, date, text, text, numeric) from public, anon, authenticated;

grant execute on function public.recompute_valuations_from(bigint, date) to service_role;
grant execute on function public.record_daily_snapshot(date, timestamptz, jsonb, jsonb) to service_role;
grant execute on function public.record_cashflow(bigint, text, numeric, date, text, text, numeric) to service_role;

notify pgrst, 'reload schema';
