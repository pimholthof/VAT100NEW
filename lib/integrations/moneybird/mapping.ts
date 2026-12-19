/**
 * Moneybird → VAT100 mapping.
 *
 * Pure functies (geen I/O): elke gesynchroniseerde Moneybird-entiteit wordt
 * vertaald naar een rij in de bestaande VAT100-tabellen, getagd met
 * source = 'moneybird' + external_id. Daardoor draait de complete fiscale
 * motor (dashboard-RPC, btw-rubrieken, IB-prognose) zonder wijziging mee.
 *
 * Conventies die we van de native boekhouding overnemen:
 * - Creditnota's: positieve bedragen + is_credit_note = true (het teken wordt
 *   in calculateBtwRubrieken toegepast).
 * - Btw-regime via vat_scheme (standard / eu_reverse_charge / export_outside_eu).
 * - Concepten en oninbare facturen tellen fiscaal niet mee → worden overgeslagen.
 */

import { roundMoney } from "@/lib/logic/invoice-calculations";
import { detectVatScheme } from "@/lib/tax/vat-scheme-detector";
import type { InvoiceStatus, VatScheme } from "@/lib/types";
import type {
  MoneybirdContact,
  MoneybirdFinancialMutation,
  MoneybirdInvoiceDetail,
  MoneybirdPurchaseDocument,
  MoneybirdSalesInvoice,
  MoneybirdSalesInvoiceState,
  MoneybirdTaxRate,
} from "./types";

export const MONEYBIRD_SOURCE = "moneybird" as const;

/** tax_rate_id → tarief + naam (voor herkenning van "verlegd"). */
export type TaxRateLookup = Map<string, { percentage: number; name: string }>;

export function buildTaxRateLookup(rates: MoneybirdTaxRate[]): TaxRateLookup {
  const map: TaxRateLookup = new Map();
  for (const rate of rates) {
    map.set(String(rate.id), {
      percentage: Number(rate.percentage ?? 0) || 0,
      name: rate.name ?? "",
    });
  }
  return map;
}

function money(value: string | number | null | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Normaliseer een tarief naar de NL-tarieven die VAT100 kent (0/9/21). */
export function normalizeVatRate(percentage: number): number {
  if (percentage >= 15) return 21;
  if (percentage >= 5) return 9;
  return 0;
}

// ─── Contacten ───

export function contactDisplayName(contact: Pick<MoneybirdContact, "company_name" | "firstname" | "lastname"> | null | undefined): string {
  if (!contact) return "Onbekende relatie";
  const company = contact.company_name?.trim();
  if (company) return company;
  const person = [contact.firstname, contact.lastname].filter(Boolean).join(" ").trim();
  return person || "Onbekende relatie";
}

export interface ClientRow {
  user_id: string;
  source: typeof MONEYBIRD_SOURCE;
  external_id: string;
  name: string;
  contact_name: string | null;
  email: string | null;
  address: string | null;
  city: string | null;
  postal_code: string | null;
  kvk_number: string | null;
  btw_number: string | null;
  country: string | null;
}

export function mapContactToClient(contact: MoneybirdContact, userId: string): ClientRow {
  const person = [contact.firstname, contact.lastname].filter(Boolean).join(" ").trim();
  return {
    user_id: userId,
    source: MONEYBIRD_SOURCE,
    external_id: String(contact.id),
    name: contactDisplayName(contact),
    contact_name: contact.company_name?.trim() && person ? person : null,
    email: contact.email || null,
    address: contact.address1 || null,
    city: contact.city || null,
    postal_code: contact.zipcode || null,
    kvk_number: contact.chamber_of_commerce || null,
    btw_number: contact.tax_number || null,
    country: contact.country ? contact.country.toUpperCase() : null,
  };
}

// ─── Verkoopfacturen ───

/** Moneybird-status → VAT100-status. null = fiscaal niet relevant, overslaan. */
export function mapSalesInvoiceState(state: MoneybirdSalesInvoiceState): InvoiceStatus | null {
  switch (state) {
    case "open":
    case "scheduled":
    case "pending_payment":
    case "reminded":
      return "sent";
    case "late":
      return "overdue";
    case "paid":
      return "paid";
    case "draft":
    case "uncollectible":
    default:
      return null;
  }
}

export interface InvoiceLineRow {
  description: string;
  quantity: number;
  unit: "stuks";
  rate: number;
  amount: number;
  vat_rate: number;
  sort_order: number;
}

export interface InvoiceRow {
  user_id: string;
  client_id: string;
  source: typeof MONEYBIRD_SOURCE;
  external_id: string;
  invoice_number: string;
  status: InvoiceStatus;
  issue_date: string;
  due_date: string | null;
  subtotal_ex_vat: number;
  vat_rate: number;
  vat_amount: number;
  total_inc_vat: number;
  vat_scheme: VatScheme;
  is_credit_note: boolean;
  notes: string | null;
  source_payload: Record<string, unknown>;
}

export interface MappedSalesInvoice {
  invoice: InvoiceRow;
  lines: InvoiceLineRow[];
  /** Waarschuwing voor de gebruiker als de mapping niet eenduidig was. */
  warning: string | null;
}

function lineRate(detail: MoneybirdInvoiceDetail, taxRates: TaxRateLookup): { rate: number; name: string } | null {
  if (!detail.tax_rate_id) return null;
  const found = taxRates.get(String(detail.tax_rate_id));
  return found ? { rate: normalizeVatRate(found.percentage), name: found.name } : null;
}

function parseQuantity(amount: string | null): number {
  if (!amount) return 1;
  const n = parseFloat(amount.replace(",", "."));
  return Number.isFinite(n) && n !== 0 ? Math.abs(n) : 1;
}

/**
 * Bepaal het btw-regime. Moneybird kent geen expliciet regime-veld; we
 * combineren (1) btw-bedrag nul, (2) de naam van het tarief ("verlegd") en
 * (3) land/btw-nummer van de relatie via de bestaande detectVatScheme.
 */
export function resolveVatScheme(params: {
  vatAmount: number;
  contact: Pick<MoneybirdContact, "tax_number" | "country"> | null | undefined;
  rateNames: string[];
}): VatScheme {
  if (Math.abs(params.vatAmount) >= 0.005) return "standard";
  const names = params.rateNames.join(" ").toLowerCase();
  const detection = detectVatScheme({
    btw_number: params.contact?.tax_number ?? null,
    country: params.contact?.country ?? null,
  });
  if (/verlegd|reverse/.test(names)) {
    return detection.scheme === "export_outside_eu" ? "export_outside_eu" : "eu_reverse_charge";
  }
  if (/export|buiten de eu|buiten eu/.test(names)) return "export_outside_eu";
  return detection.scheme;
}

export function mapSalesInvoice(
  invoice: MoneybirdSalesInvoice,
  ctx: { userId: string; clientId: string; taxRates: TaxRateLookup; today?: string },
): MappedSalesInvoice | null {
  const status = mapSalesInvoiceState(invoice.state);
  if (!status) return null;

  const rawExcl = money(invoice.total_price_excl_tax_with_discount ?? invoice.total_price_excl_tax);
  const rawIncl = money(invoice.total_price_incl_tax);
  const isCredit = rawIncl < 0 || rawExcl < 0 || Boolean(invoice.original_sales_invoice_id);

  const subtotal = roundMoney(Math.abs(rawExcl));
  const total = roundMoney(Math.abs(rawIncl));
  const vatAmount = roundMoney(total - subtotal);

  // Regels met hun eigen tarief → btw-rubrieken per tarief (1a/1b/1e).
  const rateNames: string[] = [];
  const amountsByRate = new Map<number, number>();
  const lines: InvoiceLineRow[] = (invoice.details ?? []).map((detail, index) => {
    const amount = roundMoney(Math.abs(money(detail.total_price_excl_tax_with_discount)));
    const resolved = lineRate(detail, ctx.taxRates);
    const rate = resolved?.rate ?? (subtotal > 0 ? normalizeVatRate((vatAmount / subtotal) * 100) : 21);
    if (resolved?.name) rateNames.push(resolved.name);
    amountsByRate.set(rate, (amountsByRate.get(rate) ?? 0) + amount);
    const quantity = parseQuantity(detail.amount);
    return {
      description: (detail.description ?? "").trim() || "Factuurregel",
      quantity,
      unit: "stuks",
      rate: roundMoney(Math.abs(money(detail.price))),
      amount,
      vat_rate: rate,
      sort_order: index,
    };
  });

  // Dominant tarief (grootste omzetaandeel) voor de factuurkop.
  let vatRate = subtotal > 0 ? normalizeVatRate((vatAmount / subtotal) * 100) : 21;
  let biggest = -1;
  for (const [rate, amount] of amountsByRate) {
    if (amount > biggest) {
      biggest = amount;
      vatRate = rate;
    }
  }

  const vatScheme = resolveVatScheme({ vatAmount, contact: invoice.contact, rateNames });

  // Controle: tellen de regels op tot het factuurtotaal? Zo niet → waarschuwen
  // in plaats van gokken (kortingen op factuurniveau, afrondingen).
  const linesTotal = roundMoney(lines.reduce((sum, l) => sum + l.amount, 0));
  const warning =
    lines.length > 0 && Math.abs(linesTotal - subtotal) > 0.05
      ? `Factuur ${invoice.invoice_id ?? invoice.id}: regels (${linesTotal.toFixed(2)}) wijken af van het totaal (${subtotal.toFixed(2)}).`
      : null;

  return {
    invoice: {
      user_id: ctx.userId,
      client_id: ctx.clientId,
      source: MONEYBIRD_SOURCE,
      external_id: String(invoice.id),
      invoice_number: invoice.invoice_id?.trim() || `MB-${invoice.id}`,
      status,
      issue_date: invoice.invoice_date ?? ctx.today ?? new Date().toISOString().slice(0, 10),
      due_date: invoice.due_date ?? null,
      subtotal_ex_vat: subtotal,
      vat_rate: vatScheme === "standard" ? vatRate : 0,
      vat_amount: vatAmount,
      total_inc_vat: total,
      vat_scheme: vatScheme,
      is_credit_note: isCredit,
      notes: null,
      source_payload: {
        state: invoice.state,
        paid_at: invoice.paid_at,
        contact_id: invoice.contact_id,
        prices_are_incl_tax: invoice.prices_are_incl_tax,
        version: invoice.version ?? null,
      },
    },
    // Bij mismatch de factuurkop laten gelden: regels weglaten voorkomt dat
    // calculateBtwRubrieken een afwijkend regeltotaal aangeeft.
    lines: warning ? [] : lines,
    warning,
  };
}

// ─── Inkoopfacturen & bonnetjes ───

export interface ReceiptRow {
  user_id: string;
  source: typeof MONEYBIRD_SOURCE;
  external_id: string;
  vendor_name: string | null;
  amount_ex_vat: number;
  vat_amount: number;
  amount_inc_vat: number;
  vat_rate: number | null;
  receipt_date: string | null;
  business_percentage: number;
  ai_processed: boolean;
  source_payload: Record<string, unknown>;
}

/** Concepten (nog niet geboekt) tellen niet mee voor de voorbelasting. */
const SKIPPED_DOCUMENT_STATES = new Set(["new", "draft"]);

export function mapPurchaseDocument(
  doc: MoneybirdPurchaseDocument,
  ctx: { userId: string; taxRates: TaxRateLookup; kind: "purchase_invoice" | "receipt" },
): ReceiptRow | null {
  if (SKIPPED_DOCUMENT_STATES.has(doc.state)) return null;

  const excl = roundMoney(money(doc.total_price_excl_tax));
  const incl = roundMoney(money(doc.total_price_incl_tax));
  const vat = roundMoney(incl - excl);

  const rates = (doc.details ?? [])
    .map((d) => lineRate(d, ctx.taxRates)?.rate)
    .filter((r): r is number => typeof r === "number");
  const vatRate = rates.length > 0 ? Math.max(...rates) : excl !== 0 ? normalizeVatRate((vat / excl) * 100) : null;

  return {
    user_id: ctx.userId,
    source: MONEYBIRD_SOURCE,
    external_id: `${ctx.kind}:${doc.id}`,
    vendor_name: doc.contact ? contactDisplayName(doc.contact) : doc.reference,
    amount_ex_vat: excl,
    vat_amount: vat,
    amount_inc_vat: incl,
    vat_rate: vatRate,
    receipt_date: doc.date,
    business_percentage: 100,
    ai_processed: false,
    source_payload: {
      kind: ctx.kind,
      state: doc.state,
      reference: doc.reference,
      version: doc.version ?? null,
    },
  };
}

// ─── Bankmutaties ───

export interface BankTransactionRow {
  user_id: string;
  bank_connection_id: string;
  source: typeof MONEYBIRD_SOURCE;
  external_id: string;
  booking_date: string;
  amount: number;
  currency: string;
  description: string | null;
  counterpart_name: string | null;
  is_income: boolean;
}

export function mapFinancialMutation(
  mutation: MoneybirdFinancialMutation,
  ctx: { userId: string; bankConnectionId: string },
): BankTransactionRow {
  const amount = roundMoney(money(mutation.amount));
  return {
    user_id: ctx.userId,
    bank_connection_id: ctx.bankConnectionId,
    source: MONEYBIRD_SOURCE,
    external_id: `mb:${mutation.id}`,
    booking_date: mutation.date,
    amount,
    currency: "EUR",
    description: mutation.message?.trim() || null,
    counterpart_name: mutation.contra_account_name?.trim() || null,
    is_income: amount > 0,
  };
}
