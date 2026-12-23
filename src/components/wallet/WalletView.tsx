"use client";
import { useEffect, useMemo, useState } from "react";
import {
  LineChartSkeleton,
  ModernPerformanceChart,
} from "@/components/ui/chart";
import { supabase } from "@/lib/supabase";

const TABLE_SUFFIX = process.env.NEXT_PUBLIC_TABLE_SUFFIX ?? "";
const TABLES = {
  accounts: `portfolio_accounts${TABLE_SUFFIX}`,
  cashflows: `cashflows${TABLE_SUFFIX}`,
  valuations: `daily_valuations${TABLE_SUFFIX}`,
} as const;

export function WalletView({ address }: { address: string }) {
  const [period, setPeriod] = useState<"30D" | "90D" | "365D" | "All">("365D");
  const [tab, setTab] = useState<"overview" | "history" | "details">(
    "overview",
  );
  const [history, setHistory] = useState<
    Array<{
      date: string;
      event: string;
      amount: number;
      exchange?: string | null;
    }>
  >([]);
  const [historyPage, setHistoryPage] = useState(1);
  const [sortConfig, setSortConfig] = useState<{
    key: "timestamp" | "type" | "amount" | "method";
    direction: "asc" | "desc";
  }>({ key: "timestamp", direction: "desc" });
  const pageSize = 25;

  const handleSort = (key: typeof sortConfig.key) => {
    setSortConfig((prev) => ({
      key,
      direction: prev.key === key && prev.direction === "desc" ? "asc" : "desc",
    }));
    setHistoryPage(1); // Reset to first page on sort
  };
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [profitShare, setProfitShare] = useState<number | null>(null);
  const [accountState, setAccountState] = useState<
    "loading" | "ready" | "missing"
  >("loading");
  const [seriesLoaded, setSeriesLoaded] = useState(false);
  // Overview aggregates
  const [totalDeposits, setTotalDeposits] = useState<number | null>(null);
  const [pendingDeposits, setPendingDeposits] = useState<number | null>(null);
  const [apy7d, setApy7d] = useState<number | null>(null);
  const [apy30d, setApy30d] = useState<number | null>(null);
  const [apy90d, setApy90d] = useState<number | null>(null);

  const [accountId, setAccountId] = useState<number | null>(null);

  // Fetch account ID first
  useEffect(() => {
    let cancelled = false;
    async function fetchAccountId() {
      if (!address || !address.trim()) {
        setAccountId(null);
        setAccountState("missing");
        return;
      }
      setAccountState("loading");
      try {
        const { data, error } = await supabase
          .from(TABLES.accounts)
          .select("id, profit_share")
          .eq("status", "active")
          .ilike("address", address)
          .maybeSingle();

        if (!cancelled) {
          if (!error && data) {
            setAccountId(data.id);
            setProfitShare(Number(data.profit_share));
            setAccountState("ready");
          } else {
            console.warn("Account not found for address:", address, error);
            setAccountId(null);
            setProfitShare(null);
            setAccountState("missing");
          }
        }
      } catch (e) {
        console.error("Error fetching account ID", e);
        if (!cancelled) setAccountState("missing");
      }
    }
    fetchAccountId();
    return () => {
      cancelled = true;
    };
  }, [address]);

  // Prefetch overview aggregates (sum deposits - withdrawals) from transactions
  useEffect(() => {
    let cancelled = false;
    async function loadAggregates() {
      try {
        if (!accountId) return;
        const [{ data, error }, latestValuation] = await Promise.all([
          supabase
            .from(TABLES.cashflows)
            .select("kind, amount_usd, occurred_on")
            .eq("account_id", accountId),
          supabase
            .from(TABLES.valuations)
            .select("as_of")
            .eq("account_id", accountId)
            .order("as_of", { ascending: false })
            .limit(1)
            .maybeSingle(),
        ]);

        if (!cancelled) {
          if (!error && Array.isArray(data)) {
            const bookedThrough = latestValuation.data?.as_of ?? "9999-12-31";

            let deposits = 0;
            let withdrawals = 0;
            let pDeposits = 0;
            let pWithdrawals = 0;

            for (const r of data) {
              const kind = String(r.kind ?? "");
              const amt = Number(r.amount_usd) || 0;
              const date = String(r.occurred_on ?? "");
              const pending = date > bookedThrough;
              if (kind === "deposit") {
                if (pending) pDeposits += amt;
                else deposits += amt;
              } else if (kind === "withdrawal") {
                if (pending) pWithdrawals += amt;
                else withdrawals += amt;
              }
            }
            setTotalDeposits(deposits - withdrawals);
            setPendingDeposits(pDeposits - pWithdrawals);
          } else {
            setTotalDeposits(0);
            setPendingDeposits(0);
          }
        }
      } catch {
        if (!cancelled) {
          setTotalDeposits(0);
          setPendingDeposits(0);
        }
      }
    }
    loadAggregates();
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  // History fetch from transactions
  useEffect(() => {
    if (tab !== "history") return;
    let cancelled = false;
    async function loadHistory() {
      if (!accountId) return;
      const from = (historyPage - 1) * pageSize;
      const to = from + pageSize - 1;
      const column = {
        timestamp: "occurred_on",
        type: "kind",
        amount: "amount_usd",
        method: "method",
      }[sortConfig.key];
      const { data, error } = await supabase
        .from(TABLES.cashflows)
        .select("occurred_on, kind, amount_usd, method")
        .eq("account_id", accountId)
        .order(column, { ascending: sortConfig.direction === "asc" })
        .range(from, to);
      if (!cancelled) {
        if (!error && data) {
          setHistoryError(null);
          setHistory(
            data.map((r) => ({
              date: r.occurred_on,
              event: String(r.kind ?? "").replaceAll("_", " "),
              amount: Number(r.amount_usd),
              exchange: r.method ?? null,
            })),
          );
        } else {
          setHistory([]);
          setHistoryError(error?.message ?? "No entries");
          if (error) console.error("Supabase history error", error);
        }
      }
    }
    loadHistory();
    return () => {
      cancelled = true;
    };
  }, [tab, accountId, historyPage, sortConfig]);

  // Value series from daily valuations. Client value is gross minus unsettled profit share.
  const [valueSeries, setValueSeries] = useState<Array<[number, number]>>([]);
  const [depositSeries, setDepositSeries] = useState<Array<[number, number]>>(
    [],
  );
  const currentValue = useMemo(() => {
    if (valueSeries.length === 0) return undefined;
    return valueSeries[valueSeries.length - 1][1];
  }, [valueSeries]);

  const chartData = useMemo(() => {
    return valueSeries.map(([ts, val], i) => ({
      timestamp: ts,
      value: val,
      deposits: depositSeries[i]?.[1] ?? 0,
    }));
  }, [valueSeries, depositSeries]);

  useEffect(() => {
    let cancelled = false;
    async function loadData() {
      setSeriesLoaded(false);
      try {
        if (!accountId) {
          setValueSeries([]);
          setDepositSeries([]);
          setApy7d(null);
          setApy30d(null);
          setApy90d(null);
          return;
        }
        const now = new Date();
        const cutoff = new Date(now);
        if (period === "30D") cutoff.setUTCDate(now.getUTCDate() - 30);
        else if (period === "90D") cutoff.setUTCDate(now.getUTCDate() - 90);
        else if (period === "365D") cutoff.setUTCDate(now.getUTCDate() - 365);
        else cutoff.setUTCFullYear(2000);
        const cutoffStr = cutoff.toISOString().slice(0, 10);

        const [snapsRes, flowsRes, apyRes] = await Promise.all([
          supabase
            .from(TABLES.valuations)
            .select("as_of, gross_value, fee_unsettled, net_flow_usd")
            .eq("account_id", accountId)
            .gte("as_of", cutoffStr)
            .order("as_of", { ascending: true }),
          supabase
            .from(TABLES.cashflows)
            .select("occurred_on, kind, amount_usd")
            .eq("account_id", accountId)
            .in("kind", ["deposit", "withdrawal"])
            .order("occurred_on", { ascending: true }),
          supabase
            .from(TABLES.valuations)
            .select(
              "as_of, gross_value, fee_unsettled, net_flow_usd, gain_usd, fee_usd",
            )
            .eq("account_id", accountId)
            .gte("as_of", daysAgo(100))
            .order("as_of", { ascending: true }),
        ]);

        if (cancelled) return;

        let seriesVals: Array<[number, number]> = [];
        let seriesDeps: Array<[number, number]> = [];
        const sortedFlows =
          !flowsRes.error && Array.isArray(flowsRes.data) ? flowsRes.data : [];
        let flowIdx = 0;
        let cumNetFlow = 0;

        if (!snapsRes.error && Array.isArray(snapsRes.data)) {
          for (const r of snapsRes.data) {
            while (
              flowIdx < sortedFlows.length &&
              String(sortedFlows[flowIdx].occurred_on ?? "") <= r.as_of
            ) {
              const f = sortedFlows[flowIdx];
              const amt = Number(f.amount_usd) || 0;
              cumNetFlow += f.kind === "deposit" ? amt : -amt;
              flowIdx++;
            }
            const ts = Math.floor(
              new Date(`${r.as_of}T00:00:00Z`).getTime() / 1000,
            );
            seriesVals.push([
              ts,
              (Number(r.gross_value) || 0) - (Number(r.fee_unsettled) || 0),
            ]);
            seriesDeps.push([ts, cumNetFlow]);
          }
          setValueSeries(seriesVals);
          setDepositSeries(seriesDeps);
        } else {
          setValueSeries([]);
          setDepositSeries([]);
        }

        if (!apyRes.error && Array.isArray(apyRes.data)) {
          setApy7d(trailingApy(apyRes.data, 7));
          setApy30d(trailingApy(apyRes.data, 30));
          setApy90d(trailingApy(apyRes.data, 90));
        } else {
          setApy7d(null);
          setApy30d(null);
          setApy90d(null);
        }
      } catch {
        if (!cancelled) {
          setValueSeries([]);
          setDepositSeries([]);
          setApy7d(null);
          setApy30d(null);
          setApy90d(null);
        }
      } finally {
        if (!cancelled) setSeriesLoaded(true);
      }
    }
    loadData();
    return () => {
      cancelled = true;
    };
  }, [accountId, period]);

  return (
    <div className="space-y-6">
      <header className="flex items-start justify-between gap-4">
        <h1 className="text-xl font-semibold break-all">{address}</h1>
      </header>

      <section className="rounded-lg border border-border bg-card p-4">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            Performance
          </h2>
          <PeriodToggle value={period} onChange={setPeriod} />
        </div>
        {chartData.length > 0 ? (
          <ModernPerformanceChart data={chartData} />
        ) : accountState === "missing" ? (
          <div className="h-64 flex items-center justify-center text-sm text-muted-foreground">
            No portfolio account for this address.
          </div>
        ) : accountState !== "ready" || !seriesLoaded ? (
          <LineChartSkeleton />
        ) : (
          <div className="h-64 flex items-center justify-center text-sm text-muted-foreground">
            No valuations in this period.
          </div>
        )}
      </section>

      <section className="space-y-4">
        <Tabs value={tab} onChange={setTab} />
        {tab === "overview" ? (
          <OverviewCards
            currentValue={currentValue}
            totalDeposits={totalDeposits}
            pendingDeposits={pendingDeposits}
            apy7d={apy7d}
            apy30d={apy30d}
            apy90d={apy90d}
          />
        ) : tab === "history" ? (
          <HistoryTable
            rows={history}
            page={historyPage}
            pageSize={pageSize}
            sortConfig={sortConfig}
            onSort={handleSort}
            onPrev={() => setHistoryPage((p) => Math.max(1, p - 1))}
            onNext={() => setHistoryPage((p) => p + 1)}
            error={historyError}
          />
        ) : (
          <DetailsPanel address={address} profitShare={profitShare} />
        )}
      </section>
    </div>
  );
}

function PeriodToggle({
  value,
  onChange,
}: {
  value: "30D" | "90D" | "365D" | "All";
  onChange: (v: "30D" | "90D" | "365D" | "All") => void;
}) {
  const options: Array<"30D" | "90D" | "365D" | "All"> = [
    "30D",
    "90D",
    "365D",
    "All",
  ];
  return (
    <div className="inline-flex items-center gap-1 rounded-md border border-border bg-card p-1">
      {options.map((label) => (
        <button
          key={label}
          onClick={() => onChange(label)}
          className={
            "px-3 py-1.5 rounded-sm text-sm transition-colors " +
            (value === label
              ? "bg-primary text-primary-foreground"
              : "hover:bg-accent hover:text-accent-foreground")
          }
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function Tabs({
  value,
  onChange,
}: {
  value: "overview" | "history" | "details";
  onChange: (v: "overview" | "history" | "details") => void;
}) {
  return (
    <div className="flex gap-2 border-b border-border">
      <button
        onClick={() => onChange("overview")}
        className={
          "px-3 py-2 text-sm -mb-px border-b-2 " +
          (value === "overview"
            ? "border-primary text-primary"
            : "border-transparent text-muted-foreground hover:text-foreground")
        }
      >
        Overview
      </button>
      <button
        onClick={() => onChange("history")}
        className={
          "px-3 py-2 text-sm -mb-px border-b-2 " +
          (value === "history"
            ? "border-primary text-primary"
            : "border-transparent text-muted-foreground hover:text-foreground")
        }
      >
        History
      </button>
      <button
        onClick={() => onChange("details")}
        className={
          "px-3 py-2 text-sm -mb-px border-b-2 " +
          (value === "details"
            ? "border-primary text-primary"
            : "border-transparent text-muted-foreground hover:text-foreground")
        }
      >
        Details
      </button>
    </div>
  );
}

function OverviewCards({
  currentValue,
  totalDeposits,
  pendingDeposits,
  apy7d,
  apy30d,
  apy90d,
}: {
  currentValue?: number;
  totalDeposits: number | null;
  pendingDeposits: number | null;
  apy7d: number | null;
  apy30d: number | null;
  apy90d: number | null;
}) {
  // Calculate total return in USD
  const totalReturn =
    currentValue !== undefined &&
    totalDeposits !== null &&
    Number.isFinite(currentValue) &&
    Number.isFinite(totalDeposits)
      ? currentValue - totalDeposits
      : null;

  return (
    <div className="flex flex-wrap gap-4">
      <StatCard
        label="Total Deposits"
        value={formatUsd(totalDeposits ?? 0)}
        subValue={
          pendingDeposits && pendingDeposits !== 0
            ? `(${pendingDeposits > 0 ? "+" : ""}${formatUsd(
                pendingDeposits,
              )} pending)`
            : undefined
        }
        className="flex-1 min-w-[calc(50%-8px)] md:min-w-[calc(33.33%-11px)]"
      />
      <StatCard
        label="Current Value"
        value={formatUsd(currentValue)}
        className="flex-1 min-w-[calc(50%-8px)] md:min-w-[calc(33.33%-11px)]"
      />
      <StatCard
        label="Total Return"
        value={formatUsd(totalReturn ?? undefined)}
        className="flex-1 min-w-[calc(50%-8px)] md:min-w-[calc(33.33%-11px)]"
      />
      <StatCard
        label="Avg APY last 7D"
        value={formatPctOrDash(apy7d)}
        className="flex-1 min-w-[calc(50%-8px)] md:min-w-[calc(33.33%-11px)]"
      />
      <StatCard
        label="Avg APY last 30D"
        value={formatPctOrDash(apy30d)}
        className="flex-1 min-w-[calc(50%-8px)] md:min-w-[calc(33.33%-11px)]"
      />
      <StatCard
        label="Avg APY last 90D"
        value={formatPctOrDash(apy90d)}
        className="flex-1 min-w-[calc(50%-8px)] md:min-w-[calc(33.33%-11px)]"
      />
    </div>
  );
}

function StatCard({
  label,
  value,
  subValue,
  className = "",
}: {
  label: string;
  value: string;
  subValue?: string;
  className?: string;
}) {
  return (
    <div
      className={`rounded-lg border border-border bg-card p-4 shadow-sm ${className}`}
    >
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="mt-1 flex flex-wrap items-baseline gap-2">
        <span className="text-xl font-semibold break-all">{value}</span>
        {subValue && (
          <span className="text-sm text-muted-foreground">{subValue}</span>
        )}
      </div>
    </div>
  );
}

function DetailsPanel({
  address,
  profitShare,
}: {
  address: string;
  profitShare: number | null;
}) {
  const profitShareString: string =
    profitShare != null && Number.isFinite(profitShare)
      ? `${(profitShare * 100).toFixed(0)}%`
      : "—";
  return (
    <>
      <div className="flex flex-wrap gap-4">
        <StatCard
          label="Account"
          value={address}
          className="flex-1 min-w-[calc(100%-8px)] md:min-w-[calc(75%-11px)]"
        />
        <StatCard
          label="Profit Share"
          value={profitShareString}
          className="flex-1 min-w-[calc(100%-8px)] md:min-w-[calc(25%-11px)]"
        />
      </div>
    </>
  );
}

function formatPct(v: number) {
  const sign = v >= 0 ? "" : "-";
  return `${sign}${(v * 100).toFixed(2)}%`;
}

function formatUsd(v?: number) {
  if (v === undefined || !Number.isFinite(v)) return "$—";
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: "USD",
      currencyDisplay: "narrowSymbol",
      maximumFractionDigits: 2,
    }).format(v);
  } catch {
    return `$${v.toFixed(2)}`;
  }
}

function formatPctOrDash(v: number | null) {
  if (v === null || !Number.isFinite(v)) return "—%";
  return formatPct(v);
}

function HistoryTable({
  rows,
  page,
  pageSize,
  sortConfig,
  onSort,
  onPrev,
  onNext,
  error,
}: {
  rows: Array<{
    date: string;
    event: string;
    amount: number;
    exchange?: string | null;
  }>;
  page: number;
  pageSize: number;
  sortConfig: {
    key: "timestamp" | "type" | "amount" | "method";
    direction: "asc" | "desc";
  };
  onSort: (key: "timestamp" | "type" | "amount" | "method") => void;
  onPrev: () => void;
  onNext: () => void;
  error?: string | null;
}) {
  const getSortIcon = (key: typeof sortConfig.key) => {
    if (sortConfig.key !== key)
      return <ArrowUpDownIcon className="ml-1 h-3 w-3 opacity-50" />;
    return sortConfig.direction === "asc" ? (
      <ArrowUpIcon className="ml-1 h-3 w-3" />
    ) : (
      <ArrowDownIcon className="ml-1 h-3 w-3" />
    );
  };

  return (
    <div className="rounded-lg border border-border bg-card shadow-sm">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th
                onClick={() => onSort("timestamp")}
                className="px-3 py-2 cursor-pointer hover:bg-accent/50 select-none"
              >
                <div className="flex items-center">
                  Date {getSortIcon("timestamp")}
                </div>
              </th>
              <th
                onClick={() => onSort("type")}
                className="px-3 py-2 cursor-pointer hover:bg-accent/50 select-none"
              >
                <div className="flex items-center">
                  Action {getSortIcon("type")}
                </div>
              </th>
              <th
                onClick={() => onSort("amount")}
                className="px-3 py-2 cursor-pointer hover:bg-accent/50 select-none"
              >
                <div className="flex items-center">
                  Amount {getSortIcon("amount")}
                </div>
              </th>
              <th
                onClick={() => onSort("method")}
                className="px-3 py-2 cursor-pointer hover:bg-accent/50 select-none"
              >
                <div className="flex items-center">
                  Method {getSortIcon("method")}
                </div>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td
                  className="px-3 py-6 text-center text-muted-foreground"
                  colSpan={4}
                >
                  {error ?? "No entries"}
                </td>
              </tr>
            ) : (
              rows.map((r, idx) => (
                <tr key={idx} className="border-t border-border/40">
                  <td className="px-3 py-2">{formatDate(r.date)}</td>
                  <td className="px-3 py-2 capitalize">{r.event}</td>
                  <td className="px-3 py-2">{formatUsd(r.amount)}</td>
                  <td className="px-3 py-2">{r.exchange ?? "—"}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <div className="flex items-center justify-between border-t border-border px-3 py-2 text-xs text-muted-foreground">
        <span>Page {page}</span>
        <div className="flex gap-2">
          <button
            onClick={onPrev}
            className="px-2 py-1 rounded border border-border hover:bg-accent"
          >
            Prev
          </button>
          <button
            onClick={onNext}
            className="px-2 py-1 rounded border border-border hover:bg-accent"
          >
            Next
          </button>
        </div>
      </div>
    </div>
  );
}

function formatDate(d: string) {
  try {
    const iso = d.length === 10 ? `${d}T12:00:00Z` : d;
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "2-digit",
      timeZone: "UTC",
    }).format(new Date(iso));
  } catch {
    return d;
  }
}

function daysAgo(days: number) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function trailingApy(
  rows: Array<{
    as_of: string;
    gross_value: number;
    fee_unsettled: number;
    net_flow_usd: number;
  }>,
  days: number,
) {
  if (rows.length < 2) return null;
  const end = rows[rows.length - 1];
  const endDate = new Date(`${end.as_of}T00:00:00Z`);
  const startCutoff = new Date(endDate);
  startCutoff.setUTCDate(startCutoff.getUTCDate() - days);
  const start = [...rows]
    .reverse()
    .find((r) => new Date(`${r.as_of}T00:00:00Z`) <= startCutoff);
  if (!start || start.as_of === end.as_of) return null;

  const startValue =
    (Number(start.gross_value) || 0) - (Number(start.fee_unsettled) || 0);
  const endValue =
    (Number(end.gross_value) || 0) - (Number(end.fee_unsettled) || 0);
  const netFlow = rows
    .filter((r) => r.as_of > start.as_of && r.as_of <= end.as_of)
    .reduce((sum, r) => sum + (Number(r.net_flow_usd) || 0), 0);
  if (!Number.isFinite(startValue) || Math.abs(startValue) < 1e-9) return null;
  const periodReturn = (endValue - startValue - netFlow) / startValue;
  const elapsed =
    (endDate.getTime() - new Date(`${start.as_of}T00:00:00Z`).getTime()) /
    86400000;
  if (elapsed <= 0 || !Number.isFinite(periodReturn) || periodReturn <= -1) {
    return null;
  }
  return Math.pow(1 + periodReturn, 365 / elapsed) - 1;
}

function ArrowUpIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m5 12 7-7 7 7" />
      <path d="M12 19V5" />
    </svg>
  );
}

function ArrowDownIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12 5v14" />
      <path d="m19 12-7 7-7-7" />
    </svg>
  );
}

function ArrowUpDownIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m21 16-4 4-4-4" />
      <path d="M17 20V4" />
      <path d="m3 8 4-4 4 4" />
      <path d="M7 4v16" />
    </svg>
  );
}
