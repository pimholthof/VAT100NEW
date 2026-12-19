/**
 * Modushandhaving voor de Copiloot.
 *
 * Twee regels:
 * 1. In copilot-modus maak je geen nieuwe facturen, bonnen of offertes in
 *    VAT100 — dat gebeurt in het gekoppelde pakket (Moneybird).
 * 2. Rijen die uit een pakket komen (source ≠ 'native') zijn altijd
 *    alleen-lezen in VAT100, ook als de gebruiker teruggaat naar 'native'.
 *    Anders overschrijft de volgende sync de wijziging stilletjes.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { BookkeepingMode } from "@/lib/types";

export const COPILOT_CREATE_ERROR =
  "In Copiloot-modus maak je facturen, kosten en offertes aan in Moneybird. VAT100 neemt ze automatisch over.";
export const EXTERNAL_RECORD_ERROR =
  "Dit stuk komt uit Moneybird. Wijzig het daar; VAT100 neemt de wijziging automatisch over.";

export async function getBookkeepingMode(supabase: SupabaseClient, userId: string): Promise<BookkeepingMode> {
  const { data } = await supabase.from("profiles").select("bookkeeping_mode").eq("id", userId).maybeSingle();
  return data?.bookkeeping_mode === "copilot" ? "copilot" : "native";
}

/** null = toegestaan, anders de foutmelding voor de gebruiker. */
export async function assertCanCreateRecords(supabase: SupabaseClient, userId: string): Promise<string | null> {
  return (await getBookkeepingMode(supabase, userId)) === "copilot" ? COPILOT_CREATE_ERROR : null;
}

/** null = eigen (native) rij of niet gevonden (de actie zelf meldt dat), anders de fout. */
export async function assertNativeRecords(
  supabase: SupabaseClient,
  table: "invoices" | "receipts",
  ids: string[],
  userId: string,
): Promise<string | null> {
  if (ids.length === 0) return null;
  const { data } = await supabase
    .from(table)
    .select("id")
    .eq("user_id", userId)
    .in("id", ids)
    .neq("source", "native")
    .limit(1);
  return data && data.length > 0 ? EXTERNAL_RECORD_ERROR : null;
}
