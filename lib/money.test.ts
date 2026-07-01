import { describe, expect, test } from "vitest";
import { formatCents, fromCents, toCents } from "@/lib/money";
import { roundMoney } from "@/lib/logic/invoice-calculations";

describe("toCents", () => {
  test("converts whole euros to cents", () => {
    expect(toCents(0)).toBe(0);
    expect(toCents(1)).toBe(100);
    expect(toCents(29)).toBe(2900);
    expect(toCents(59.99)).toBe(5999);
  });

  test("survives the classic 0.1 + 0.2 IEEE-754 trap", () => {
    // 0.1 + 0.2 === 0.30000000000000004 op vrijwel alle runtimes.
    // De cent-conversie moet er 30 van maken, niet 30.0000000000004.
    expect(toCents(0.1 + 0.2)).toBe(30);
  });

  test("rounds half-up (commercial) op eenvoudige sub-cent grenzen", () => {
    // 0.005 * 100 = 0.5 exact, dus voorspelbare half-up.
    expect(toCents(0.005)).toBe(1);
    expect(toCents(0.004)).toBe(0);
    expect(toCents(0.015)).toBe(2);
  });

  test("bekende IEEE-754-artefacten op de sub-cent grens", () => {
    // Sommige .005-inputs zijn in float niet exact representeerbaar
    // (bv. 1.005 → 100.4999999999999432... na *100). Math.round levert dan
    // 100, niet 101. Dit patroon is universeel voor Math.round-gebaseerde
    // afronding en niet iets wat toCents corrigeert — we documenteren het
    // hier zodat een toekomstige regressie zichtbaar wordt als het
    // gedrag verandert.
    expect(toCents(1.005)).toBe(100);
    // Maar amounts die wél exact door binaire-float gaan (bv. 2.005 in de
    // meeste engines) blijven consistent — spot-check dat toCents niet
    // opeens gaat schommelen.
    expect(toCents(2.5)).toBe(250);
    expect(toCents(25.5)).toBe(2550);
  });

  test("handles negative amounts (credit notes / refunds)", () => {
    expect(toCents(-1)).toBe(-100);
    expect(toCents(-29.99)).toBe(-2999);
    // -0 wordt genormaliseerd naar 0 — voorkomt vieze JSON-serialisatie
    // ("-0") en verrassingen in Object.is-vergelijkingen downstream.
    expect(Object.is(toCents(-0), 0)).toBe(true);
  });

  test("handles large amounts (> 1M euro's)", () => {
    expect(toCents(1_000_000)).toBe(100_000_000);
    expect(toCents(1_234_567.89)).toBe(123_456_789);
    // Number.MAX_SAFE_INTEGER / 100 ≈ 90 biljoen euro — ver boven realistische bedragen.
    // Sanity: dit moet nog steeds precies zijn.
    expect(toCents(9_007_199_254.74)).toBe(900_719_925_474);
  });

  test("handles very small amounts (< 0.005)", () => {
    expect(toCents(0.001)).toBe(0);
    expect(toCents(0.0049)).toBe(0);
    expect(toCents(0.0000001)).toBe(0);
  });

  test("throws on NaN and Infinity — cents zijn persistentie, geen speling", () => {
    expect(() => toCents(NaN)).toThrow(RangeError);
    expect(() => toCents(Infinity)).toThrow(RangeError);
    expect(() => toCents(-Infinity)).toThrow(RangeError);
  });
});

describe("fromCents", () => {
  test("converts cents to decimal euro's", () => {
    expect(fromCents(0)).toBe(0);
    expect(fromCents(100)).toBe(1);
    expect(fromCents(2900)).toBe(29);
    expect(fromCents(5999)).toBe(59.99);
  });

  test("round-trips with toCents on typical amounts", () => {
    for (const euros of [0, 1, 29, 59.99, 0.01, 123.45, 999_999.99]) {
      expect(fromCents(toCents(euros))).toBe(euros);
    }
  });

  test("handles negative cents", () => {
    expect(fromCents(-100)).toBe(-1);
    expect(fromCents(-2999)).toBe(-29.99);
  });

  test("throws on non-integer cents (schema bug)", () => {
    expect(() => fromCents(1.5)).toThrow(RangeError);
    expect(() => fromCents(0.1)).toThrow(RangeError);
  });

  test("throws on NaN and Infinity", () => {
    expect(() => fromCents(NaN)).toThrow(RangeError);
    expect(() => fromCents(Infinity)).toThrow(RangeError);
  });
});

describe("formatCents", () => {
  test("formats as NL-EUR from cents", () => {
    //   = non-breaking space; nl-NL formatter zet die tussen valuta en getal.
    expect(formatCents(0)).toBe("€ 0,00");
    expect(formatCents(2900)).toBe("€ 29,00");
    expect(formatCents(5999)).toBe("€ 59,99");
    expect(formatCents(123_456_789)).toBe("€ 1.234.567,89");
  });

  test("formats negative cents with locale-standard minus", () => {
    expect(formatCents(-2900)).toBe("€ -29,00");
  });

  test("throws on non-integer cents", () => {
    expect(() => formatCents(1.5)).toThrow(RangeError);
  });
});

describe("roundMoney (regressie-guard voor de euro-kant)", () => {
  // roundMoney blijft de canonieke helper voor het decimale euro-pad
  // (facturen, bonnen, dashboard). Deze tests dekken de edge cases die
  // PLAN.md dag 1 vraagt, complementair aan de bestaande invoice-calc tests.

  test("survives 0.1 + 0.2", () => {
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
  });

  test("keeps -0 harmless", () => {
    // roundMoney(-0) mag -0 of 0 zijn — beide zijn functioneel gelijk
    // (`-0 === 0`), maar we willen weten dat er geen NaN uit komt.
    const result = roundMoney(-0);
    expect(result === 0).toBe(true);
  });

  test("handles amounts > 1M without precision loss", () => {
    expect(roundMoney(1_000_000)).toBe(1_000_000);
    expect(roundMoney(1_234_567.89)).toBe(1_234_567.89);
    expect(roundMoney(1_234_567.895)).toBe(1_234_567.9);
    // Op de grens van float-precisie (~9.5M met 3 decimalen) rondt de
    // multiply-by-100 truc af — dit is een bekende IEEE-754-limiet die
    // roundMoney niet corrigeert. Voor bedragen tot ~1M is de helper
    // exact; bij zeldzame > ~5M-inputs met sub-cent precisie moet de
    // caller integer-cents gebruiken (zie lib/money.ts).
    expect(roundMoney(5_000_000.005)).toBe(5_000_000.01);
  });

  test("floors sub-half-cent amounts to zero", () => {
    expect(roundMoney(0.004)).toBe(0);
    expect(roundMoney(0.0001)).toBe(0);
  });

  test("rounds half-cent up (commercial)", () => {
    expect(roundMoney(0.005)).toBe(0.01);
    expect(roundMoney(0.015)).toBe(0.02);
  });

  test("is idempotent — een tweede rondgang mag niets veranderen", () => {
    for (const v of [0, 0.01, 29.99, 123.45, 1_234.567, -42.5]) {
      const once = roundMoney(v);
      expect(roundMoney(once)).toBe(once);
    }
  });
});
