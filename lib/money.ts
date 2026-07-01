/**
 * Money helpers — cents ⇄ euro's, en euro-formattering vanuit cents.
 *
 * VAT100 hanteert twee representaties naast elkaar (zie docs/MONEY_AUDIT.md):
 * cents-integer voor Mollie / subscriptions, en numeric(10,2) euro's voor
 * fiscale kolommen. Deze module is de nieuwe API voor de cents-kant en voor
 * greenfield-features. **Niet** gebruiken in bestaande euro-paden — die
 * blijven op `roundMoney` uit `lib/logic/invoice-calculations.ts`.
 *
 * Alle functies zijn puur en deterministisch. `toCents` rondt commercieel
 * (half-up richting +∞) zodat `toCents(0.1 + 0.2)` altijd 30 is, ook op
 * runtimes waar `0.1 + 0.2` als 0.30000000000000004 uitkomt.
 */

const CENTS_PER_EURO = 100;

/**
 * Converteert een euro-bedrag naar een integer cent-bedrag.
 *
 * Rondt commercieel op de halve cent (`0.005` → 1 cent). Gooit voor `NaN`,
 * `Infinity` en `-Infinity` — cents zijn een persistentievorm, dus stille
 * corruptie is erger dan een luide fout.
 */
export function toCents(euros: number): number {
  if (!Number.isFinite(euros)) {
    throw new RangeError(`toCents: verwacht een eindig getal, kreeg ${euros}`);
  }
  // `+ 0` normaliseert -0 → 0 zodat opgeslagen cents nooit een negative-zero
  // representatie krijgen (schoon voor JSON, PG en Object.is-vergelijkingen).
  return Math.round(euros * CENTS_PER_EURO) + 0;
}

/**
 * Converteert een integer cent-bedrag naar een decimaal euro-bedrag.
 *
 * Geeft `cents / 100`. Accepteert alleen integers — niet-integer cents zijn
 * een schema-bug (cent is de kleinst-representeerbare eenheid) en geven een
 * fout. Negatieve cents zijn toegestaan (creditnota's, terugboekingen).
 */
export function fromCents(cents: number): number {
  if (!Number.isFinite(cents)) {
    throw new RangeError(`fromCents: verwacht een eindig getal, kreeg ${cents}`);
  }
  if (!Number.isInteger(cents)) {
    throw new RangeError(`fromCents: verwacht een integer, kreeg ${cents}`);
  }
  return cents / CENTS_PER_EURO;
}

/**
 * Formatteert een integer cent-bedrag als NL-EUR string, bv. "€ 29,00".
 *
 * Gebruikt `Intl.NumberFormat("nl-NL")` — zelfde formattering als
 * `formatCurrency` in `lib/format.ts`, maar dan direct vanuit cents zodat
 * callers `plan.price_cents / 100` niet hoeven te herhalen. Negatieve
 * bedragen krijgen het locale-standaard minteken.
 */
export function formatCents(cents: number): string {
  return new Intl.NumberFormat("nl-NL", {
    style: "currency",
    currency: "EUR",
  }).format(fromCents(cents));
}
