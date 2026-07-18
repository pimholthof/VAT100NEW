/**
 * Money helpers — de nieuwe API voor bedragen in integer cents.
 *
 * Waarom: in de huidige codebase leven bedragen op twee manieren naast elkaar:
 *
 *  1. `subscription_payments.amount_cents` — `integer` (byte-exact, cents-native).
 *  2. `invoices.*`, `receipts.*` — `numeric(10,2)` (decimale euro's, JavaScript
 *     floats met `Math.round(v * 100) / 100` als afrondingsdiscipline).
 *
 * Zie `docs/MONEY_AUDIT.md` voor de volledige inventarisatie.
 *
 * Deze helper is bewust **additief**: bestaande paden blijven `roundMoney`
 * (uit `lib/logic/invoice-calculations.ts`) gebruiken. Nieuwe code op de
 * grens met Mollie, Digipoort of banking-reconciliatie kan hier op leunen
 * zonder overal `Math.round(v * 100)` te herhalen.
 */

/**
 * Converteert een bedrag in euro's naar hele centen. Vangt IEEE-754-drift
 * af (`0.1 + 0.2 = 0.30000000000000004` → `30`, niet `30.0000000000000004`).
 *
 * Sub-cent bedragen (< 0.005 in absolute waarde) worden naar 0 afgerond.
 * Negatieve nullen (`-0`) worden genormaliseerd naar `0` — voor de FP is
 * `-0 === 0`, maar `Object.is` en JSON serialisatie onderscheiden ze wel.
 */
export function toCents(euros: number): number {
  if (!Number.isFinite(euros)) {
    throw new TypeError(`toCents ontvangt een niet-eindig getal: ${euros}`);
  }
  const cents = Math.round(euros * 100);
  return cents === 0 ? 0 : cents;
}

/**
 * Converteert hele centen terug naar een euro-getal (twee decimalen).
 *
 * Gaat ervan uit dat de invoer een integer is — brontabellen die dit veld
 * leveren (bijvoorbeeld `subscription_payments.amount_cents`) zijn zelf al
 * `integer`. Voor de zekerheid ronden we alsnog: dat maakt `fromCents`
 * idempotent samen met `toCents` (`fromCents(toCents(x)) === roundMoney(x)`).
 */
export function fromCents(cents: number): number {
  if (!Number.isFinite(cents)) {
    throw new TypeError(`fromCents ontvangt een niet-eindig getal: ${cents}`);
  }
  const whole = Math.round(cents);
  return whole === 0 ? 0 : whole / 100;
}

/**
 * Formatteert een bedrag in centen als Nederlandse euro-notatie.
 * Zelfde output als `formatCurrency(fromCents(cents))`, maar in één stap.
 */
export function formatCents(cents: number): string {
  return new Intl.NumberFormat("nl-NL", {
    style: "currency",
    currency: "EUR",
  }).format(fromCents(cents));
}
