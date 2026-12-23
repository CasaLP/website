-- Smooths historical booked valuations in daily_valuations_test up to the first
-- on-chain snapshot so the transition to real wallet balances has no artificial
-- drop AND preserves accurate 7D / 30D / 90D APYs.
--
-- How it works:
--   1. Restores pre-cutover rows in daily_valuations_test from daily_valuations
--      so this script is cleanly re-runnable.
--   2. Computes each account's unit offset (actual on-chain equivalent units minus
--      legacy booked units at the day before cutover).
--   3. Applies that unit offset as a CONSTANT across the last 100 days before
--      cutover so daily returns match the true ONyc NAV growth (~8.2% net APY
--      after 25% profit share across 7D / 30D / 90D) and deposit jumps stay exact.
--   4. Ramps the offset smoothly from 0% -> 100% only across the older history
--      (>100 days before cutover), keeping zero-balance days at $0.
--
-- Safety:
--   - Only modifies *_test tables (live tables are only read via SELECT).

do $$
declare
  c_onyc_mint constant text := '5Y8NV33Vv7WbnLfq3zBcKSdYPrk7g2KoiQoe7M2tcxp5';
  c_flat_window_days constant integer := 100;
  v_acct record;
  v_cutover public.daily_valuations_test%rowtype;
  v_prev public.daily_valuations_test%rowtype;
  v_nav_prev numeric(20, 10);
  v_nav_cutover numeric(20, 10);
  v_nav_ratio numeric(20, 10);
  v_cutover_flow numeric(20, 8);
  v_target_prev_gross numeric(20, 8);
  v_target_prev_units numeric(24, 12);
  v_units_delta numeric(24, 12);
  v_flat_start date;
  v_early_weight numeric(30, 8);
begin
  for v_acct in
    select id, address
    from public.portfolio_accounts_test
    where status = 'active'
    order by id
  loop
    -- Find the first on-chain snapshot row for this account
    select *
    into v_cutover
    from public.daily_valuations_test
    where account_id = v_acct.id
      and valued_at is not null
    order by as_of asc
    limit 1;

    if not found then
      raise notice 'Account %: no on-chain snapshot found yet, skipping.', v_acct.id;
      continue;
    end if;

    -- Restore pre-cutover rows from live daily_valuations so re-runs are clean
    update public.daily_valuations_test dst
    set
      nav = src.nav,
      units = src.units,
      gross_value = src.gross_value,
      net_flow_usd = src.net_flow_usd,
      gain_usd = src.gain_usd,
      fee_usd = src.fee_usd,
      fee_unsettled = src.fee_unsettled
    from public.daily_valuations src
    where dst.account_id = v_acct.id
      and dst.as_of < v_cutover.as_of
      and src.account_id = dst.account_id
      and src.as_of = dst.as_of;

    -- Find the last legacy/booked valuation immediately before cutover
    select *
    into v_prev
    from public.daily_valuations_test
    where account_id = v_acct.id
      and as_of < v_cutover.as_of
    order by as_of desc
    limit 1;

    if not found or v_prev.nav is null or v_prev.units is null then
      raise notice 'Account %: no prior booked history before %, skipping.', v_acct.id, v_cutover.as_of;
      continue;
    end if;

    -- 1-day ONyc NAV ratio to connect v_prev -> v_cutover with normal 1-day yield
    select price_usd into v_nav_prev
    from public.token_prices_test
    where mint = c_onyc_mint and as_of = v_prev.as_of;

    select price_usd into v_nav_cutover
    from public.token_prices_test
    where mint = c_onyc_mint and as_of = v_cutover.as_of;

    if v_nav_prev is not null and v_nav_prev > 0 and v_nav_cutover is not null and v_nav_cutover > 0 then
      v_nav_ratio := v_nav_cutover / v_nav_prev;
    else
      v_nav_ratio := 1;
      v_nav_prev := v_prev.nav;
    end if;

    select coalesce(
      sum(case when kind = 'deposit' then amount_usd else -amount_usd end),
      0
    )
    into v_cutover_flow
    from public.cashflows_test
    where account_id = v_acct.id
      and occurred_on > v_prev.as_of
      and occurred_on <= v_cutover.as_of;

    v_target_prev_gross := round((v_cutover.gross_value - v_cutover_flow) / v_nav_ratio, 8);
    v_target_prev_units := round(v_target_prev_gross / v_nav_prev, 12);
    v_units_delta := round(v_target_prev_units - v_prev.units, 12);

    v_flat_start := v_cutover.as_of - c_flat_window_days;

    select coalesce(sum(gross_value), 0)
    into v_early_weight
    from public.daily_valuations_test
    where account_id = v_acct.id
      and as_of < v_flat_start
      and gross_value > 0;

    raise notice 'Account %: units_delta=% (flat from % to %, early_weight=%)',
      v_acct.id, v_units_delta, v_flat_start, v_prev.as_of, v_early_weight;

    -- Apply constant unit offset for as_of >= v_flat_start, and ramp smoothly
    -- from 0 -> 1 over the earlier history (as_of < v_flat_start).
    with weighted as (
      select
        account_id,
        as_of,
        nav,
        units,
        gross_value,
        case
          when as_of >= v_flat_start then 1::numeric
          when v_early_weight <= 0 then 1::numeric
          else sum(case when as_of < v_flat_start then gross_value else 0 end)
                 over (order by as_of asc) / v_early_weight
        end as progress
      from public.daily_valuations_test
      where account_id = v_acct.id
        and as_of <= v_prev.as_of
    ),
    adjusted as (
      select
        account_id,
        as_of,
        nav,
        case
          when gross_value <= 0 or units is null or nav is null then 0::numeric(24, 12)
          else greatest(0::numeric(24, 12), round(units + v_units_delta * progress, 12))
        end as new_units
      from weighted
    )
    update public.daily_valuations_test dv
    set
      units = a.new_units,
      gross_value = case
        when a.nav is not null then round(a.new_units * a.nav, 8)
        else dv.gross_value
      end
    from adjusted a
    where dv.account_id = a.account_id
      and dv.as_of = a.as_of;

    -- Keep historical daily_holdings_test in sync
    update public.daily_holdings_test dh
    set
      balance = coalesce(dv.units, dh.balance),
      value_usd = dv.gross_value
    from public.daily_valuations_test dv
    where dh.account_id = dv.account_id
      and dh.as_of = dv.as_of
      and dh.account_id = v_acct.id
      and dh.as_of <= v_prev.as_of
      and dh.mint = c_onyc_mint;

    -- Refresh historical gain_usd to match smoothed gross_value (preserving net_flow_usd & fee_unsettled)
    with prev_vals as (
      select
        dv.account_id,
        dv.as_of,
        dv.gross_value,
        lag(dv.gross_value) over (order by dv.as_of asc) as prev_gross,
        lag(dv.as_of) over (order by dv.as_of asc) as prev_as_of
      from public.daily_valuations_test dv
      where dv.account_id = v_acct.id
        and dv.as_of <= v_prev.as_of
    ),
    with_flows as (
      select
        p.account_id,
        p.as_of,
        p.gross_value,
        p.prev_gross,
        coalesce((
          select sum(case when c.kind = 'deposit' then c.amount_usd else -c.amount_usd end)
          from public.cashflows_test c
          where c.account_id = p.account_id
            and p.prev_as_of is not null
            and c.occurred_on > p.prev_as_of
            and c.occurred_on <= p.as_of
        ), 0) as flow_for_gain
      from prev_vals p
    )
    update public.daily_valuations_test dv
    set gain_usd = case
      when wf.prev_gross is null then 0
      else round(wf.gross_value - wf.prev_gross - wf.flow_for_gain, 8)
    end
    from with_flows wf
    where dv.account_id = wf.account_id
      and dv.as_of = wf.as_of;

    -- Recompute the cutover day and any subsequent on-chain valuations
    perform public.recompute_valuations_from_test(v_acct.id, v_cutover.as_of);
  end loop;
end;
$$;

-- Preview the last 4 days per account after smoothing
select
  account_id,
  as_of,
  gross_value,
  gain_usd,
  fee_usd,
  fee_unsettled
from (
  select
    dv.*,
    row_number() over (partition by dv.account_id order by dv.as_of desc) as rn
  from public.daily_valuations_test dv
) t
where rn <= 4
order by account_id, as_of;
