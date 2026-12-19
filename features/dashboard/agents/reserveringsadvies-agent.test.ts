import { describe, it, expect } from "vitest";
import { buildReserveAdvice } from "./reserveringsadvies-agent";
import { calculateInvoiceTruth } from "@/lib/logic/fiscal-truth";

const invoice = {
  id: "i1",
  invoice_number: "2026-0042",
  subtotal_ex_vat: 1500,
  vat_amount: 315,
  vat_rate: 21,
  clientName: "Studio Noord",
};

describe("buildReserveAdvice", () => {
  it("splits a paid invoice into btw, IB/Zvw and 'van jou' using the fiscal-truth kernel", () => {
    const profile = { estimatedAnnualIncome: 60_000, meetsUrencriterium: true };
    const truth = calculateInvoiceTruth({ subtotalExVat: 1500, vatRate: 21, vatAmount: 315, profile });
    const advice = buildReserveAdvice(invoice, profile);

    expect(advice.title).toContain("binnen van Studio Noord");
    expect(advice.title).toContain("2026-0042");
    expect(advice.description).toContain("btw");
    expect(advice.description).toContain("inkomstenbelasting + Zvw");
    expect(advice.description).toContain("is van jou");
    expect(advice.description).not.toContain("Vul je verwachte jaaromzet in");
    expect(advice.amount).toBeCloseTo(truth.btw + truth.incomeTaxReserve, 2);
    expect(truth.btw).toBe(315);
  });

  it("nudges for a personal estimate when the annual income is unknown", () => {
    const advice = buildReserveAdvice(invoice, { estimatedAnnualIncome: null });
    expect(advice.description).toContain("Vul je verwachte jaaromzet in");
  });

  it("reserves no btw under the KOR", () => {
    const advice = buildReserveAdvice(invoice, { estimatedAnnualIncome: 15_000, usesKor: true });
    expect(advice.description).not.toMatch(/\bbtw\b/);
  });
});
