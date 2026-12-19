/**
 * Nabewerking na een Moneybird-sync: de copiloot-laag.
 *
 * 1. Reserves herberekenen (safe-to-spend snapshot) — ongewijzigde motor.
 * 2. Reserveringsadvies voor elke zojuist betaalde factuur.
 * 3. "Magic moment" na de eerste sync, en een melding bij mapping-twijfels.
 *
 * Elke stap faalt onafhankelijk: een fout in het advies blokkeert de
 * reserve-herberekening niet.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import * as Sentry from "@sentry/nextjs";
import { recalculateReserves } from "@/lib/services/reserve-recalculator";
import { runReserveAdviceAgent } from "@/features/dashboard/agents/reserveringsadvies-agent";
import type { SyncSummary } from "./sync";

export async function processMoneybirdSync(
  supabase: SupabaseClient,
  userId: string,
  summary: SyncSummary,
): Promise<{ adviceCreated: number }> {
  let adviceCreated = 0;

  try {
    await recalculateReserves(userId, "sync");
  } catch (err) {
    Sentry.captureException(err, { tags: { area: "moneybird.post_sync.reserves" } });
  }

  // Bij de allereerste sync geen advies voor de hele historie spammen: alleen
  // betalingen vanaf nu verdienen een melding.
  if (!summary.firstSync) {
    const result = await runReserveAdviceAgent(supabase, userId, summary.newlyPaidInvoiceIds);
    adviceCreated = result.created;
  }

  try {
    const total = Object.values(summary.upserted).reduce((a, b) => a + b, 0);
    if (summary.firstSync && !summary.partial && total > 0) {
      const invoices = summary.upserted["sales_invoices"] ?? 0;
      const costs = (summary.upserted["documents/purchase_invoices"] ?? 0) + (summary.upserted["documents/receipts"] ?? 0);
      await supabase.from("action_feed").insert({
        user_id: userId,
        type: "integration_alert",
        status: "pending",
        title: "Moneybird gekoppeld — je copiloot rekent mee",
        description: `${invoices} facturen en ${costs} kostendocumenten ingelezen. Je vrij besteedbare saldo, btw-prognose en IB-reservering zijn bijgewerkt.`,
        ai_confidence: 1,
      });
    }

    if (summary.warnings.length > 0) {
      const preview = summary.warnings.slice(0, 3).join(" ");
      const more = summary.warnings.length > 3 ? ` (+${summary.warnings.length - 3} meer)` : "";
      await supabase.from("action_feed").insert({
        user_id: userId,
        type: "integration_alert",
        status: "pending",
        title: "Controleer een paar Moneybird-facturen",
        description: `${preview}${more} We hebben het factuurtotaal aangehouden; check de btw-tarieven in Moneybird.`,
        ai_confidence: 0.8,
      });
    }
  } catch (err) {
    Sentry.captureException(err, { tags: { area: "moneybird.post_sync.feed" } });
  }

  return { adviceCreated };
}

/** Melding wanneer de toegang verlopen is (eenmalig zolang hij openstaat). */
export async function notifyMoneybirdReconnect(supabase: SupabaseClient, userId: string): Promise<void> {
  const { data: existing } = await supabase
    .from("action_feed")
    .select("id")
    .eq("user_id", userId)
    .eq("type", "integration_alert")
    .eq("status", "pending")
    .like("title", "Verbind Moneybird opnieuw%")
    .limit(1);
  if (existing && existing.length > 0) return;
  await supabase.from("action_feed").insert({
    user_id: userId,
    type: "integration_alert",
    status: "pending",
    title: "Verbind Moneybird opnieuw",
    description: "De toegang tot je Moneybird-administratie is verlopen of ingetrokken. Koppel opnieuw via Instellingen → Koppelingen; tot dan staan je cijfers stil.",
    ai_confidence: 1,
  });
}
