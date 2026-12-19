import type { SupabaseClient } from "@supabase/supabase-js";
import * as Sentry from "@sentry/nextjs";
import { calculateInvoiceTruth, type FiscalProfileInput } from "@/lib/logic/fiscal-truth";
import { formatCurrency } from "@/lib/format";
import type { VatRate } from "@/lib/types";

/**
 * Agent: Reserveringsadvies per binnengekomen betaling (Copiloot).
 *
 * Zodra een factuur op 'betaald' springt — in Moneybird of in VAT100 — vertelt
 * de copiloot precies wat er opzij moet: btw, inkomstenbelasting + Zvw, en wat
 * er écht van jou is. Hergebruikt calculateInvoiceTruth ongewijzigd.
 */

export interface PaidInvoiceForAdvice {
  id: string;
  invoice_number: string;
  subtotal_ex_vat: number;
  vat_amount: number;
  vat_rate: number;
  clientName: string | null;
}

export interface ReserveAdvice {
  title: string;
  description: string;
  /** Totaal opzij te zetten (btw + IB/Zvw). */
  amount: number;
}

function toVatRate(rate: number): VatRate {
  return rate === 9 ? 9 : rate === 0 ? 0 : 21;
}

/** Puur: bouw de adviestekst voor één betaalde factuur. */
export function buildReserveAdvice(invoice: PaidInvoiceForAdvice, profile: FiscalProfileInput): ReserveAdvice {
  const truth = calculateInvoiceTruth({
    subtotalExVat: Number(invoice.subtotal_ex_vat) || 0,
    vatRate: toVatRate(Number(invoice.vat_rate)),
    vatAmount: profile.usesKor ? 0 : Number(invoice.vat_amount) || 0,
    profile,
  });

  const reserve = Math.round((truth.btw + truth.incomeTaxReserve) * 100) / 100;
  const from = invoice.clientName ? ` van ${invoice.clientName}` : "";
  const parts = [
    truth.btw > 0 ? `${formatCurrency(truth.btw)} btw` : null,
    truth.incomeTaxReserve > 0 ? `${formatCurrency(truth.incomeTaxReserve)} inkomstenbelasting + Zvw` : null,
  ].filter(Boolean);

  const description =
    parts.length > 0
      ? `Zet ${parts.join(" en ")} apart. ${formatCurrency(truth.yours)} is van jou.` +
        (truth.personalised ? "" : " Vul je verwachte jaaromzet in voor een persoonlijke schatting.")
      : `Hier hoeft niets opzij: ${formatCurrency(truth.yours)} is van jou.`;

  return {
    title: `${formatCurrency(truth.clientPays)} binnen${from} — factuur ${invoice.invoice_number}`,
    description,
    amount: reserve,
  };
}

/**
 * Plaats een reserveringsadvies in de action feed voor elke zojuist betaalde
 * factuur. Idempotent: per factuur hooguit één advies.
 */
export async function runReserveAdviceAgent(
  supabase: SupabaseClient,
  userId: string,
  invoiceIds: string[],
): Promise<{ created: number }> {
  if (invoiceIds.length === 0) return { created: 0 };
  try {
    const [{ data: profile }, { data: invoices }, { data: existing }] = await Promise.all([
      supabase
        .from("profiles")
        .select("estimated_annual_income, meets_urencriterium, uses_kor")
        .eq("id", userId)
        .single(),
      supabase
        .from("invoices")
        .select("id, invoice_number, subtotal_ex_vat, vat_amount, vat_rate, clients(name)")
        .eq("user_id", userId)
        .in("id", invoiceIds),
      supabase
        .from("action_feed")
        .select("related_invoice_id")
        .eq("user_id", userId)
        .eq("type", "reserve_advice")
        .in("related_invoice_id", invoiceIds),
    ]);

    const done = new Set((existing ?? []).map((r: { related_invoice_id: string | null }) => r.related_invoice_id));
    const fiscalProfile: FiscalProfileInput = {
      estimatedAnnualIncome: profile?.estimated_annual_income ?? null,
      meetsUrencriterium: profile?.meets_urencriterium ?? true,
      usesKor: profile?.uses_kor ?? false,
    };

    const rows = (invoices ?? [])
      .filter((inv: { id: string }) => !done.has(inv.id))
      .map((inv: Record<string, unknown>) => {
        const client = inv.clients as { name?: string } | Array<{ name?: string }> | null;
        const clientName = Array.isArray(client) ? client[0]?.name ?? null : client?.name ?? null;
        const advice = buildReserveAdvice(
          {
            id: inv.id as string,
            invoice_number: inv.invoice_number as string,
            subtotal_ex_vat: Number(inv.subtotal_ex_vat),
            vat_amount: Number(inv.vat_amount),
            vat_rate: Number(inv.vat_rate),
            clientName,
          },
          fiscalProfile,
        );
        return {
          user_id: userId,
          type: "reserve_advice",
          status: "pending",
          title: advice.title,
          description: advice.description,
          amount: advice.amount,
          related_invoice_id: inv.id as string,
          ai_confidence: 1,
        };
      });

    if (rows.length === 0) return { created: 0 };
    const { error } = await supabase.from("action_feed").insert(rows);
    if (error) throw error;
    return { created: rows.length };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: "reserve-advice-agent" } });
    return { created: 0 };
  }
}
