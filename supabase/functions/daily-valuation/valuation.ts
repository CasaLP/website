import { createClient } from "@supabase/supabase-js";

export const SPL_TOKEN_PROGRAM_ID =
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID =
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export interface TrackedToken {
  mint: string;
  symbol: string;
  decimals: number;
  price_source: "onre_nav" | "hastra_auto_onchain" | "fixed_usd" | "jupiter";
  price_source_config: Record<string, unknown>;
}

export interface PortfolioAccount {
  id: number;
  address: string;
  status: string;
}

export interface TokenPriceResult {
  mint: string;
  symbol: string;
  price_usd: number;
  source: string;
}

export interface HoldingSnapshot {
  mint: string;
  symbol: string;
  balance: string;
  price_usd: number;
  value_usd: number;
}

export interface AccountSnapshot {
  account_id: number;
  address: string;
  gross_value: number;
  holdings: HoldingSnapshot[];
  untracked_mints: Array<{ mint: string; balance: string }>;
}

export interface RunValuationOptions {
  supabaseUrl: string;
  supabaseServiceKey: string;
  solanaRpcUrl: string;
  asOf?: string;
  useTestTables?: boolean;
  dryRun?: boolean;
}

export interface RunValuationResult {
  as_of: string;
  valued_at: string;
  use_test_tables: boolean;
  dry_run: boolean;
  prices: TokenPriceResult[];
  accounts: AccountSnapshot[];
  errors: Array<{ scope: string; message: string }>;
  db_result: unknown;
}

async function solanaRpc<T>(
  rpcUrl: string,
  method: string,
  params: unknown[],
  attempts = 3,
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (!res.ok) {
        throw new Error(`RPC HTTP ${res.status}: ${await res.text()}`);
      }
      const json = await res.json();
      if (json.error) {
        throw new Error(`RPC error: ${JSON.stringify(json.error)}`);
      }
      return json.result as T;
    } catch (err) {
      lastError = err;
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 400 * (i + 1)));
      }
    }
  }
  throw lastError;
}

async function fetchOnreNav(url: string): Promise<number> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`OnRe NAV HTTP ${res.status}`);
  }
  const text = (await res.text()).trim();
  if (!/^[0-9]+(\.[0-9]+)?$/.test(text)) {
    throw new Error(`Unexpected OnRe NAV response: ${text}`);
  }
  const nav = Number(text);
  if (!Number.isFinite(nav) || nav <= 0) {
    throw new Error(`Invalid OnRe NAV value: ${text}`);
  }
  return nav;
}

/**
 * Decodes Hastra vault-stake-auto StakePriceConfig Anchor account on Solana.
 * Layout (177 bytes):
 *   0..8:    Anchor discriminator
 *   8..40:   chainlink_program (Pubkey)
 *   40..72:  chainlink_verifier_account (Pubkey)
 *   72..104: chainlink_access_controller (Pubkey)
 *   104..136: feed_id ([u8; 32])
 *   136..152: price (i128 LE)
 *   152..160: price_scale (u64 LE)
 *   160..168: price_timestamp (i64 LE)
 *   168..176: price_max_staleness (i64 LE)
 *   176:      bump (u8)
 */
async function fetchHastraAutoOnchainNav(
  rpcUrl: string,
  priceConfigPda: string,
): Promise<number> {
  const result = await solanaRpc<{
    value: { data: [string, string] } | null;
  }>(rpcUrl, "getAccountInfo", [priceConfigPda, { encoding: "base64" }]);

  const b64 = result?.value?.data?.[0];
  if (!b64) {
    throw new Error(`StakePriceConfig account not found: ${priceConfigPda}`);
  }

  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  if (bytes.length < 168) {
    throw new Error(
      `StakePriceConfig account too short: ${bytes.length} bytes`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lo = view.getBigUint64(136, true);
  const hi = view.getBigInt64(144, true);
  const price = (hi << 64n) | lo;
  const priceScale = view.getBigUint64(152, true);
  const priceTimestamp = view.getBigInt64(160, true);

  if (price <= 0n || priceScale <= 0n || priceTimestamp === 0n) {
    throw new Error(
      `Invalid Hastra AUTO on-chain price state: price=${price} scale=${priceScale} ts=${priceTimestamp}`,
    );
  }

  // Convert BigInt ratio with 10 decimal digits of precision before Number()
  const scaled = (price * 10_000_000_000n) / priceScale;
  const nav = Number(scaled) / 10_000_000_000;
  if (!Number.isFinite(nav) || nav <= 0) {
    throw new Error(`Invalid Hastra AUTO NAV: ${nav}`);
  }
  return nav;
}

async function fetchJupiterPrices(
  mints: string[],
): Promise<Record<string, number>> {
  if (mints.length === 0) return {};
  const url = `https://api.jup.ag/price/v3?ids=${encodeURIComponent(
    mints.join(","),
  )}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Jupiter Price API HTTP ${res.status}`);
  }
  const json = await res.json();
  const out: Record<string, number> = {};
  for (const mint of mints) {
    const price = Number(json?.[mint]?.usdPrice);
    if (Number.isFinite(price) && price > 0) {
      out[mint] = price;
    }
  }
  return out;
}

export async function fetchTokenPrices(
  tokens: TrackedToken[],
  rpcUrl: string,
): Promise<TokenPriceResult[]> {
  const results: TokenPriceResult[] = [];
  const jupiterTokens = tokens.filter((t) => t.price_source === "jupiter");
  const jupiterPrices = await fetchJupiterPrices(
    jupiterTokens.map((t) => t.mint),
  );

  for (const token of tokens) {
    let priceUsd: number;
    if (token.price_source === "onre_nav") {
      const url = String(
        token.price_source_config?.url ??
          "https://core.api.onre.finance/data/live-nav",
      );
      priceUsd = await fetchOnreNav(url);
    } else if (token.price_source === "hastra_auto_onchain") {
      const pda = String(token.price_source_config?.price_config_pda ?? "");
      if (!pda) {
        throw new Error(
          `Missing price_config_pda for token ${token.symbol} (${token.mint})`,
        );
      }
      priceUsd = await fetchHastraAutoOnchainNav(rpcUrl, pda);
    } else if (token.price_source === "fixed_usd") {
      priceUsd = Number(token.price_source_config?.price_usd ?? 1);
    } else if (token.price_source === "jupiter") {
      priceUsd = jupiterPrices[token.mint];
      if (!Number.isFinite(priceUsd) || priceUsd <= 0) {
        throw new Error(
          `Jupiter returned no price for ${token.symbol} (${token.mint})`,
        );
      }
    } else {
      throw new Error(`Unsupported price_source: ${token.price_source}`);
    }

    results.push({
      mint: token.mint,
      symbol: token.symbol,
      price_usd: priceUsd,
      source: token.price_source,
    });
  }

  return results;
}

interface ParsedTokenAccount {
  account: {
    data: {
      parsed?: {
        info?: {
          mint?: string;
          tokenAmount?: {
            amount?: string;
            decimals?: number;
            uiAmountString?: string;
          };
        };
      };
    };
  };
}

/**
 * Adds decimal strings accurately using integer scaling by `decimals`
 * so we never lose precision on large balances.
 */
function formatRawBalance(rawAmount: bigint, decimals: number): string {
  if (decimals === 0) return rawAmount.toString();
  const base = 10n ** BigInt(decimals);
  const whole = rawAmount / base;
  const frac = (rawAmount % base).toString().padStart(decimals, "0").replace(
    /0+$/,
    "",
  );
  return frac.length > 0 ? `${whole}.${frac}` : whole.toString();
}

export async function fetchWalletBalances(
  rpcUrl: string,
  ownerAddress: string,
): Promise<Map<string, { raw: bigint; decimals: number }>> {
  const balances = new Map<string, { raw: bigint; decimals: number }>();

  for (const programId of [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const res = await solanaRpc<{ value: ParsedTokenAccount[] }>(
      rpcUrl,
      "getTokenAccountsByOwner",
      [ownerAddress, { programId }, { encoding: "jsonParsed" }],
    );

    for (const item of res?.value ?? []) {
      const info = item.account?.data?.parsed?.info;
      const mint = info?.mint;
      const amountStr = info?.tokenAmount?.amount;
      const decimals = info?.tokenAmount?.decimals;
      if (!mint || !amountStr || typeof decimals !== "number") continue;

      const raw = BigInt(amountStr);
      if (raw <= 0n) continue;

      const prev = balances.get(mint);
      balances.set(mint, {
        raw: (prev?.raw ?? 0n) + raw,
        decimals,
      });
    }
  }

  return balances;
}

export async function runDailyValuation(
  opts: RunValuationOptions,
): Promise<RunValuationResult> {
  const suffix = opts.useTestTables ? "_test" : "";
  const valuedAt = new Date().toISOString();
  const asOf = opts.asOf ?? valuedAt.slice(0, 10);

  const supabase = createClient(opts.supabaseUrl, opts.supabaseServiceKey, {
    auth: { persistSession: false },
  });

  const [{ data: tokenRows, error: tokenErr }, { data: accountRows, error: acctErr }] =
    await Promise.all([
      supabase
        .from(`tokens${suffix}`)
        .select("mint, symbol, decimals, price_source, price_source_config")
        .eq("is_active", true),
      supabase
        .from(`portfolio_accounts${suffix}`)
        .select("id, address, status")
        .eq("status", "active")
        .order("id", { ascending: true }),
    ]);

  if (tokenErr) throw new Error(`Failed loading tokens${suffix}: ${tokenErr.message}`);
  if (acctErr) {
    throw new Error(
      `Failed loading portfolio_accounts${suffix}: ${acctErr.message}`,
    );
  }

  const tokens = (tokenRows ?? []) as TrackedToken[];
  const accounts = (accountRows ?? []) as PortfolioAccount[];
  if (tokens.length === 0) {
    throw new Error(`No active tokens configured in tokens${suffix}`);
  }

  // 1. Fetch all active token prices first (fail fast if any price source is down)
  const prices = await fetchTokenPrices(tokens, opts.solanaRpcUrl);
  const priceByMint = new Map(prices.map((p) => [p.mint, p]));
  const tokenByMint = new Map(tokens.map((t) => [t.mint, t]));

  // 2. Fetch on-chain balances per active account sequentially to stay gentle on free-tier RPCs
  const snapshots: AccountSnapshot[] = [];
  const errors: Array<{ scope: string; message: string }> = [];

  for (const acct of accounts) {
    try {
      const rawBalances = await fetchWalletBalances(
        opts.solanaRpcUrl,
        acct.address,
      );
      const holdings: HoldingSnapshot[] = [];
      const untracked: Array<{ mint: string; balance: string }> = [];
      let grossValue = 0;

      for (const [mint, { raw, decimals }] of rawBalances.entries()) {
        const balanceStr = formatRawBalance(raw, decimals);
        const token = tokenByMint.get(mint);
        if (!token) {
          untracked.push({ mint, balance: balanceStr });
          continue;
        }
        const priceInfo = priceByMint.get(mint)!;
        const balanceNum = Number(balanceStr);
        const valueUsd = Number((balanceNum * priceInfo.price_usd).toFixed(8));
        grossValue = Number((grossValue + valueUsd).toFixed(8));

        holdings.push({
          mint,
          symbol: token.symbol,
          balance: balanceStr,
          price_usd: priceInfo.price_usd,
          value_usd: valueUsd,
        });
      }

      snapshots.push({
        account_id: acct.id,
        address: acct.address,
        gross_value: grossValue,
        holdings,
        untracked_mints: untracked,
      });
    } catch (err) {
      errors.push({
        scope: `account:${acct.id}:${acct.address}`,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let dbResult: unknown = null;
  if (!opts.dryRun && snapshots.length > 0) {
    const { data, error } = await supabase.rpc(`record_daily_snapshot${suffix}`, {
      p_as_of: asOf,
      p_valued_at: valuedAt,
      p_prices: prices.map((p) => ({
        mint: p.mint,
        price_usd: p.price_usd,
        source: p.source,
      })),
      p_accounts: snapshots.map((s) => ({
        account_id: s.account_id,
        holdings: s.holdings.map((h) => ({
          mint: h.mint,
          balance: h.balance,
          price_usd: h.price_usd,
          value_usd: h.value_usd,
        })),
      })),
    });

    if (error) {
      throw new Error(
        `RPC record_daily_snapshot${suffix} failed: ${error.message}`,
      );
    }
    dbResult = data;
  }

  return {
    as_of: asOf,
    valued_at: valuedAt,
    use_test_tables: Boolean(opts.useTestTables),
    dry_run: Boolean(opts.dryRun),
    prices,
    accounts: snapshots,
    errors,
    db_result: dbResult,
  };
}
