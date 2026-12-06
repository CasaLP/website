import { createClient } from "@supabase/supabase-js";

// Prefer new key names if provided; fall back to anon for backwards compatibility
const PUBLIC_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

export const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  PUBLIC_KEY,
);
