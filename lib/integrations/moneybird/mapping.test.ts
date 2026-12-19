import { describe, it, expect } from "vitest";
import {
  buildTaxRateLookup,
  contactDisplayName,
  mapContactToClient,
  mapFinancialMutation,
  mapPurchaseDocument,
  mapSalesInvoice,
  mapSalesInvoiceState,
  normalizeVatRate,
  resolveVatScheme,
} from "./mapping";
import { calculateBtwRubrieken } from "@/lib/tax/btw-rubrieken";
import type { MoneybirdContact, MoneybirdPurchaseDocument, MoneybirdSalesInvoice } from "./types";

// Fixtures in de vorm van Moneybird API v2-responses (bedragen als strings).
const taxRates = buildTaxRateLookup([
  { id: "t21", name: "21% btw", percentage: "21.0", tax_rate_type: "sales_invoice" },
  { id: "t9", name: "9% btw", percentage: "9.0", tax_rate_type: "sales_invoice" },
  { id: "t0v", name: "Btw verlegd", percentage: "0.0", tax_rate_type: "sales_invoice" },
  { id: "t0", name: "0% btw", percentage: "0.0", tax_rate_type: "sales_invoice" },
  { id: "p21", name: "21% btw inkoop", percentage: "21.0", tax_rate_type: "purchase_invoice" },
]);

const nlContact: MoneybirdContact = {
  id: "c1",
  company_name: "Studio Noord",
  firstname: "Anna",
  lastname: "de Vries",
  email: "anna@studionoord.nl",
  address1: "Kade 1",
  city: "Amsterdam",
  zipcode: "1011AA",
  country: "NL",
  chamber_of_commerce: "12345678",
  tax_number: "NL123456789B01",
};

const deContact: MoneybirdContact = {
  ...nlContact,
  id: "c2",
  company_name: "Agentur Berlin GmbH",
  country: "DE",
  tax_number: "DE123456789",
};

function invoice(overrides: Partial<MoneybirdSalesInvoice> = {}): MoneybirdSalesInvoice {
  return {
    id: "inv1",
    contact_id: "c1",
    contact: nlContact,
    invoice_id: "2026-0042",
    state: "open",
    invoice_date: "2026-11-03",
    due_date: "2026-12-03",
    paid_at: null,
    prices_are_incl_tax: false,
    total_price_excl_tax: "1500.0",
    total_price_excl_tax_with_discount: "1500.0",
    total_price_incl_tax: "1815.0",
    details: [
      {
        id: "d1",
        description: "Ontwerp huisstijl",
        amount: "1",
        price: "1500.0",
        tax_rate_id: "t21",
        total_price_excl_tax_with_discount: "1500.0",
      },
    ],
    ...overrides,
  };
}

const ctx = { userId: "u1", clientId: "client-uuid", taxRates };

describe("mapSalesInvoiceState", () => {
  it("maps open-like states to sent, late to overdue, paid to paid", () => {
    expect(mapSalesInvoiceState("open")).toBe("sent");
    expect(mapSalesInvoiceState("scheduled")).toBe("sent");
    expect(mapSalesInvoiceState("pending_payment")).toBe("sent");
    expect(mapSalesInvoiceState("reminded")).toBe("sent");
    expect(mapSalesInvoiceState("late")).toBe("overdue");
    expect(mapSalesInvoiceState("paid")).toBe("paid");
  });

  it("skips drafts and uncollectible invoices (fiscally irrelevant)", () => {
    expect(mapSalesInvoiceState("draft")).toBeNull();
    expect(mapSalesInvoiceState("uncollectible")).toBeNull();
    expect(mapSalesInvoice(invoice({ state: "draft" }), ctx)).toBeNull();
  });
});

describe("mapSalesInvoice", () => {
  it("maps a standard 21% invoice with totals, lines and source tagging", () => {
    const m = mapSalesInvoice(invoice(), ctx)!;
    expect(m.warning).toBeNull();
    expect(m.invoice).toMatchObject({
      user_id: "u1",
      client_id: "client-uuid",
      source: "moneybird",
      external_id: "inv1",
      invoice_number: "2026-0042",
      status: "sent",
      issue_date: "2026-11-03",
      subtotal_ex_vat: 1500,
      vat_amount: 315,
      total_inc_vat: 1815,
      vat_rate: 21,
      vat_scheme: "standard",
      is_credit_note: false,
    });
    expect(m.lines).toEqual([
      { description: "Ontwerp huisstijl", quantity: 1, unit: "stuks", rate: 1500, amount: 1500, vat_rate: 21, sort_order: 0 },
    ]);
  });

  it("keeps per-line rates for mixed 21%/9% invoices so rubrieken 1a/1b are correct", () => {
    const m = mapSalesInvoice(
      invoice({
        total_price_excl_tax: "1100.0",
        total_price_excl_tax_with_discount: "1100.0",
        total_price_incl_tax: "1300.0",
        details: [
          { id: "d1", description: "Ontwerp", amount: "1", price: "1000.0", tax_rate_id: "t21", total_price_excl_tax_with_discount: "1000.0" },
          { id: "d2", description: "Boek", amount: "2", price: "50.0", tax_rate_id: "t9", total_price_excl_tax_with_discount: "100.0" },
        ],
      }),
      ctx,
    )!;
    expect(m.invoice.vat_rate).toBe(21); // dominant tarief
    expect(m.lines.map((l) => l.vat_rate)).toEqual([21, 9]);

    const rubrieken = calculateBtwRubrieken([{ ...m.invoice, invoice_lines: m.lines }], []);
    expect(rubrieken["1a"]).toEqual({ omzet: 1000, btw: 210 });
    expect(rubrieken["1b"]).toEqual({ omzet: 100, btw: 9 });
  });

  it("detects EU reverse charge (verlegd) → rubriek 3b", () => {
    const m = mapSalesInvoice(
      invoice({
        contact: deContact,
        contact_id: "c2",
        total_price_incl_tax: "1500.0",
        details: [
          { id: "d1", description: "Campagne", amount: "1", price: "1500.0", tax_rate_id: "t0v", total_price_excl_tax_with_discount: "1500.0" },
        ],
      }),
      ctx,
    )!;
    expect(m.invoice.vat_scheme).toBe("eu_reverse_charge");
    expect(m.invoice.vat_amount).toBe(0);
    const rubrieken = calculateBtwRubrieken([{ ...m.invoice, invoice_lines: m.lines }], []);
    expect(rubrieken["3b"].omzet).toBe(1500);
    expect(rubrieken["1a"].omzet).toBe(0);
  });

  it("maps credit invoices to positive amounts with is_credit_note (native convention)", () => {
    const m = mapSalesInvoice(
      invoice({
        id: "cr1",
        invoice_id: "2026-0043",
        state: "paid",
        original_sales_invoice_id: "inv1",
        total_price_excl_tax: "-500.0",
        total_price_excl_tax_with_discount: "-500.0",
        total_price_incl_tax: "-605.0",
        details: [
          { id: "d1", description: "Correctie", amount: "1", price: "-500.0", tax_rate_id: "t21", total_price_excl_tax_with_discount: "-500.0" },
        ],
      }),
      ctx,
    )!;
    expect(m.invoice.is_credit_note).toBe(true);
    expect(m.invoice.subtotal_ex_vat).toBe(500);
    expect(m.invoice.vat_amount).toBe(105);
    const rubrieken = calculateBtwRubrieken([{ ...m.invoice, invoice_lines: m.lines }], []);
    expect(rubrieken["1a"]).toEqual({ omzet: -500, btw: -105 });
  });

  it("falls back to the invoice total and warns when lines do not add up (invoice-level discount)", () => {
    const m = mapSalesInvoice(
      invoice({
        total_price_excl_tax: "1500.0",
        total_price_excl_tax_with_discount: "1350.0",
        total_price_incl_tax: "1633.5",
      }),
      ctx,
    )!;
    expect(m.warning).toMatch(/wijken af/);
    expect(m.lines).toEqual([]);
    expect(m.invoice.subtotal_ex_vat).toBe(1350);
    expect(m.invoice.vat_amount).toBe(283.5);
  });

  it("uses a fallback invoice number for invoices without a number", () => {
    const m = mapSalesInvoice(invoice({ invoice_id: null }), ctx)!;
    expect(m.invoice.invoice_number).toBe("MB-inv1");
  });
});

describe("resolveVatScheme", () => {
  it("is standard whenever VAT is charged", () => {
    expect(resolveVatScheme({ vatAmount: 210, contact: deContact, rateNames: [] })).toBe("standard");
  });
  it("detects export outside the EU for zero-VAT invoices to non-EU clients", () => {
    expect(
      resolveVatScheme({ vatAmount: 0, contact: { tax_number: null, country: "US" }, rateNames: ["0% btw"] }),
    ).toBe("export_outside_eu");
  });
});

describe("normalizeVatRate", () => {
  it("snaps percentages to 0/9/21", () => {
    expect(normalizeVatRate(21)).toBe(21);
    expect(normalizeVatRate(20.99)).toBe(21);
    expect(normalizeVatRate(9)).toBe(9);
    expect(normalizeVatRate(0)).toBe(0);
  });
});

describe("contacts", () => {
  it("prefers company name, falls back to person name", () => {
    expect(contactDisplayName(nlContact)).toBe("Studio Noord");
    expect(contactDisplayName({ company_name: null, firstname: "Jan", lastname: "Jansen" })).toBe("Jan Jansen");
    expect(contactDisplayName(null)).toBe("Onbekende relatie");
  });

  it("maps a contact to a source-tagged client row", () => {
    expect(mapContactToClient(nlContact, "u1")).toMatchObject({
      source: "moneybird",
      external_id: "c1",
      name: "Studio Noord",
      contact_name: "Anna de Vries",
      kvk_number: "12345678",
      btw_number: "NL123456789B01",
      country: "NL",
    });
  });
});

describe("mapPurchaseDocument", () => {
  const doc: MoneybirdPurchaseDocument = {
    id: "p1",
    contact_id: "c9",
    contact: { ...nlContact, id: "c9", company_name: "Adobe" },
    reference: "INV-77",
    date: "2026-10-12",
    state: "open",
    prices_are_incl_tax: true,
    total_price_excl_tax: "100.0",
    total_price_incl_tax: "121.0",
    details: [{ id: "d", description: "Licentie", amount: "1", price: "121.0", tax_rate_id: "p21", total_price_excl_tax_with_discount: "100.0" }],
  };

  it("maps a purchase invoice to a receipt with input VAT", () => {
    expect(mapPurchaseDocument(doc, { userId: "u1", taxRates, kind: "purchase_invoice" })).toMatchObject({
      source: "moneybird",
      external_id: "purchase_invoice:p1",
      vendor_name: "Adobe",
      amount_ex_vat: 100,
      vat_amount: 21,
      amount_inc_vat: 121,
      vat_rate: 21,
      receipt_date: "2026-10-12",
      business_percentage: 100,
    });
  });

  it("skips unbooked documents", () => {
    expect(mapPurchaseDocument({ ...doc, state: "new" }, { userId: "u1", taxRates, kind: "receipt" })).toBeNull();
  });
});

describe("mapFinancialMutation", () => {
  it("maps incoming and outgoing mutations", () => {
    const base = { financial_account_id: "fa", date: "2026-11-05", message: " Betaling 2026-0042 ", contra_account_name: "Studio Noord" };
    expect(mapFinancialMutation({ ...base, id: "m1", amount: "1815.0" }, { userId: "u1", bankConnectionId: "bc" })).toMatchObject({
      external_id: "mb:m1",
      amount: 1815,
      is_income: true,
      description: "Betaling 2026-0042",
      source: "moneybird",
    });
    expect(mapFinancialMutation({ ...base, id: "m2", amount: "-121.0" }, { userId: "u1", bankConnectionId: "bc" }).is_income).toBe(false);
  });
});
