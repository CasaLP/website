import { runDailyValuation } from "./valuation.ts";

function isAuthorized(req: Request): boolean {
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const secretKey = Deno.env.get("SUPABASE_SECRET_KEY") ?? "";
  const cronSecret = Deno.env.get("CRON_SECRET") ?? "";

  const allowed = [serviceKey, secretKey, cronSecret].filter((k) =>
    k.length > 0
  );
  if (allowed.length === 0) return false;

  const authHeader = req.headers.get("authorization") ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const apiKey = (req.headers.get("apikey") ?? "").trim();
  const cronHeader = (req.headers.get("x-cron-secret") ?? "").trim();

  return allowed.some(
    (secret) =>
      bearer === secret || apiKey === secret || cronHeader === secret,
  );
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  if (!isAuthorized(req)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const solanaRpcUrl = Deno.env.get("SOLANA_RPC_URL");

  if (!supabaseUrl || !supabaseServiceKey || !solanaRpcUrl) {
    return Response.json(
      {
        error:
          "Missing required env vars (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SOLANA_RPC_URL)",
      },
      { status: 500 },
    );
  }

  let body: { asOf?: string; useTestTables?: boolean; dryRun?: boolean } = {};
  try {
    const text = await req.text();
    if (text.trim().length > 0) {
      body = JSON.parse(text);
    }
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const useTestTables = body.useTestTables ??
    Deno.env.get("USE_TEST_TABLES") === "true";
  const dryRun = body.dryRun ?? false;

  try {
    const result = await runDailyValuation({
      supabaseUrl,
      supabaseServiceKey,
      solanaRpcUrl,
      asOf: body.asOf,
      useTestTables,
      dryRun,
    });

    const status = result.errors.length > 0 ? 207 : 200;
    return Response.json(result, { status });
  } catch (err) {
    console.error("daily-valuation failed:", err);
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
});
