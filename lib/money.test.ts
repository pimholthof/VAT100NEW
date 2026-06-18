import { describe, expect, test } from "vitest";
import { formatCents, fromCents, sumCents, toCents } from "@/lib/money";

describe("toCents", () => {
  test("rondt eenvoudige bedragen naar cents", () => {
    expect(toCents(0)).toBe(0);
    expect(toCents(1)).toBe(100);
    expect(toCents(10.5)).toBe(1050);
    expect(toCents(99.99)).toBe(9999);
  });

  test("vangt 0.1 + 0.2 = 0.30000000000000004 af", () => {
    expect(toCents(0.1 + 0.2)).toBe(30);
  });

  test("rondt half away from zero (positieve helft) en toward zero (negatieve helft)", () => {
    // Math.round rondt half toward +Infinity: -0.5 → 0, 0.5 → 1.
    expect(toCents(0.005)).toBe(1);
    expect(toCents(0.014)).toBe(1);
    expect(toCents(0.015)).toBe(2);
    expect(toCents(-0.005)).toBe(0);
    expect(toCents(-0.014)).toBe(-1);
    expect(toCents(-0.015)).toBe(-1);
    expect(toCents(-0.016)).toBe(-2);
  });

  test("ondersteunt negatieve bedragen (creditfacturen)", () => {
    expect(toCents(-12.34)).toBe(-1234);
    expect(toCents(-0.01)).toBe(-1);
  });

  test("ondersteunt grote bedragen (> 1 miljoen)", () => {
    expect(toCents(1_000_000)).toBe(100_000_000);
    expect(toCents(9_999_999.99)).toBe(999_999_999);
  });

  test("ondersteunt zeer kleine bedragen (< 0.005)", () => {
    expect(toCents(0.001)).toBe(0);
    expect(toCents(0.004)).toBe(0);
    expect(toCents(0.0049)).toBe(0);
  });

  test("normaliseert -0 naar 0", () => {
    expect(toCents(-0)).toBe(0);
    expect(Object.is(toCents(-0), 0)).toBe(true);
  });

  test("normaliseert NaN / Infinity naar 0", () => {
    expect(toCents(NaN)).toBe(0);
    expect(toCents(Infinity)).toBe(0);
    expect(toCents(-Infinity)).toBe(0);
  });
});

describe("fromCents", () => {
  test("zet integer cents om naar decimale euro's", () => {
    expect(fromCents(0)).toBe(0);
    expect(fromCents(100)).toBe(1);
    expect(fromCents(1234)).toBe(12.34);
    expect(fromCents(9999)).toBe(99.99);
  });

  test("ondersteunt negatieve bedragen", () => {
    expect(fromCents(-1234)).toBe(-12.34);
  });

  test("kapt niet-integere input af", () => {
    expect(fromCents(123.4)).toBe(1.23);
    expect(fromCents(123.6)).toBe(1.24);
  });

  test("normaliseert NaN / Infinity naar 0", () => {
    expect(fromCents(NaN)).toBe(0);
    expect(fromCents(Infinity)).toBe(0);
  });

  test("roundtrip toCents → fromCents is lossless voor 2-decimale bedragen", () => {
    for (const v of [0, 0.01, 0.1, 1, 12.34, 99.99, 1234.56, -42.42]) {
      expect(fromCents(toCents(v))).toBe(v);
    }
  });
});

describe("formatCents", () => {
  test("formatteert naar NL-locale euro-string", () => {
    // Intl gebruikt NBSP ( ) en NNBSP ( ) tussen symbool en getal —
    // hier alleen normaliseren naar gewone spatie voor assertie-leesbaarheid.
    const normalize = (s: string) => s.replace(/[  ]/g, " ");

    expect(normalize(formatCents(0))).toBe("€ 0,00");
    expect(normalize(formatCents(100))).toBe("€ 1,00");
    expect(normalize(formatCents(123_456))).toBe("€ 1.234,56");
  });

  test("formatteert negatieve bedragen", () => {
    const normalize = (s: string) => s.replace(/[  ]/g, " ");
    expect(normalize(formatCents(-1234))).toBe("€ -12,34");
  });
});

describe("sumCents", () => {
  test("telt zonder IEEE-754-drift op", () => {
    // 0.1 + 0.2 + 0.3 als floats geeft 0.6000000000000001.
    expect(sumCents([10, 20, 30])).toBe(60);
    expect(fromCents(sumCents([10, 20, 30]))).toBe(0.6);
  });

  test("ondersteunt negatieve waarden (refunds)", () => {
    expect(sumCents([100, -25, -50])).toBe(25);
  });

  test("negeert niet-eindige waarden in plaats van NaN te propageren", () => {
    expect(sumCents([100, NaN, 50])).toBe(150);
    expect(sumCents([100, Infinity, 50])).toBe(150);
  });

  test("lege array → 0", () => {
    expect(sumCents([])).toBe(0);
  });
});
