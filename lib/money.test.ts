import { describe, expect, test } from "vitest";

import { roundMoney } from "@/lib/logic/invoice-calculations";
import { formatCents, fromCents, toCents } from "./money";

describe("roundMoney — edge cases", () => {
  test("vangt de klassieke 0.1 + 0.2-drift af", () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
  });

  test("rondt banker-halfway naar boven (10.105 → 10.11)", () => {
    // Bewuste keuze: `Math.round` is half-away-from-zero. Voor negatieve
    // bedragen betekent dat afronding weg van nul. Deze test pint dat vast.
    expect(roundMoney(10.105)).toBe(10.11);
  });

  test("laat grote bedragen (> 1M) exact staan", () => {
    expect(roundMoney(1_234_567.89)).toBe(1_234_567.89);
    // 1_234_567.895 wordt door FP als 1_234_567.8949999... gerepresenteerd,
    // dus `Math.round(v * 100)` valt netto naar boven uit → 89.5 cent.
    expect(roundMoney(1_234_567.895)).toBeCloseTo(1_234_567.9, 2);
  });

  test("kapt sub-cent bedragen (< 0.005) af naar 0", () => {
    expect(roundMoney(0.004)).toBe(0);
    expect(roundMoney(0.0049)).toBe(0);
    // Bij negatieve sub-cent bedragen levert `roundMoney` `-0` op — voor
    // FP-vergelijkingen (===, <, >) is dat identiek aan `+0`, maar `Object.is`
    // ziet het verschil. Bij toonvorm (`formatCurrency`) verdwijnt het teken.
    // `toCents` normaliseert dit expliciet, zie de test verderop.
    expect(roundMoney(-0.004) === 0).toBe(true);
  });

  test("−0 detail: roundMoney behoudt het teken, toCents niet", () => {
    expect(Object.is(roundMoney(-0.001), -0)).toBe(true);
    expect(Object.is(toCents(-0.001), 0)).toBe(true);
  });
});

describe("toCents", () => {
  test("toCents(0.1 + 0.2) === 30 (geen 30.000...4)", () => {
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(Number.isInteger(toCents(0.1 + 0.2))).toBe(true);
  });

  test("converteert typische euro-bedragen exact", () => {
    expect(toCents(9.99)).toBe(999);
    expect(toCents(0)).toBe(0);
    expect(toCents(1_234.56)).toBe(123_456);
  });

  test("rondt sub-cent bedragen conform Math.round", () => {
    expect(toCents(0.004)).toBe(0);
    expect(toCents(0.005)).toBe(1);
    expect(toCents(0.006)).toBe(1);
  });

  test("staat negatieve bedragen toe (credit-facturen, correcties)", () => {
    expect(toCents(-12.34)).toBe(-1234);
  });

  test("gooit op NaN / Infinity", () => {
    expect(() => toCents(Number.NaN)).toThrow(TypeError);
    expect(() => toCents(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => toCents(Number.NEGATIVE_INFINITY)).toThrow(TypeError);
  });
});

describe("fromCents", () => {
  test("is idempotent samen met toCents", () => {
    for (const euros of [0, 0.01, 0.99, 9.99, 1234.56, -12.34]) {
      expect(fromCents(toCents(euros))).toBe(roundMoney(euros));
    }
  });

  test("converteert typische centbedragen exact", () => {
    expect(fromCents(0)).toBe(0);
    expect(fromCents(999)).toBe(9.99);
    expect(fromCents(123_456)).toBe(1_234.56);
  });

  test("rondt niet-integer cents defensief (idempotent contract)", () => {
    expect(fromCents(9.4)).toBe(0.09);
    expect(fromCents(9.5)).toBe(0.1);
  });

  test("gooit op NaN / Infinity", () => {
    expect(() => fromCents(Number.NaN)).toThrow(TypeError);
    expect(() => fromCents(Number.POSITIVE_INFINITY)).toThrow(TypeError);
  });
});

describe("formatCents", () => {
  test("formatteert als Nederlandse euro-notatie", () => {
    // Intl gebruikt een non-breaking space tussen symbool en getal — daarom
    // vergelijken we op de losse componenten in plaats van het exacte teken.
    const formatted = formatCents(999);
    expect(formatted).toMatch(/€/);
    expect(formatted).toContain("9,99");
  });

  test("negatieve bedragen krijgen het correcte teken", () => {
    const formatted = formatCents(-1234);
    expect(formatted).toContain("12,34");
    expect(formatted.startsWith("-") || formatted.startsWith("€ -") || formatted.includes("-")).toBe(true);
  });
});
