/**
 * Geldbedragen als integer cents.
 *
 * Achtergrond: het grootste deel van de codebase rekent met decimale euro's
 * (`numeric(10,2)` in Postgres, `number` in TypeScript) en gebruikt
 * `roundMoney(value * 100) / 100` om IEEE-754-artefacten weg te poetsen. Dat
 * werkt, maar bedragen die door arithmetische bewerkingen heen reizen kunnen
 * alsnog drift opbouwen (€0.1 + €0.2 → 0.30000000000000004).
 *
 * Deze module biedt een veilig alternatief op basis van integer cents — exact
 * dezelfde representatie die Mollie en `subscription_payments.amount_cents`
 * gebruiken. Bedoeld voor **nieuwe** code en geleidelijke migratie; bestaande
 * paden blijven werken met `roundMoney` totdat ze actief worden aangeraakt.
 *
 * Conventies:
 * - Een `Cents`-getal is altijd een **integer**. Niet-integere input wordt
 *   afgekapt via `Math.round` (banker's-vrij, half-away-from-zero).
 * - `NaN` / `Infinity` / `-Infinity` wordt teruggebracht tot `0`.
 * - Negatieve bedragen zijn toegestaan (creditfacturen, refunds).
 */

export type Cents = number;

/**
 * Zet euro's (decimaal) om naar integer cents. Vangt IEEE-754-fouten af:
 * `toCents(0.1 + 0.2)` levert `30`, niet `30.0000000000004`.
 */
export function toCents(euros: number): Cents {
  if (!Number.isFinite(euros)) return 0;
  // Vermenigvuldigen + afronden in één stap; voorkomt de klassieke
  // 0.1+0.2 → 0.30000000000000004-drift. De `|| 0`-finale normaliseert
  // `-0` (resultaat van `Math.round(-0.5)`) naar `+0`, zodat formatters
  // en gelijkheidschecks geen "-€ 0,00" of `Object.is`-mismatches zien.
  return Math.round(euros * 100) || 0;
}

/**
 * Zet integer cents terug naar decimale euro's. Niet-integere of niet-eindige
 * input wordt eerst genormaliseerd, zodat de output altijd ten hoogste 2
 * decimalen heeft.
 */
export function fromCents(cents: Cents): number {
  if (!Number.isFinite(cents)) return 0;
  return Math.round(cents) / 100;
}

/**
 * Formatteert integer cents als NL-locale euro-string ("€ 1.234,56").
 * Gebruikt dezelfde `Intl.NumberFormat`-configuratie als `formatCurrency`
 * in `lib/format.ts`, maar dan vanuit de cent-representatie.
 */
export function formatCents(cents: Cents): string {
  return new Intl.NumberFormat("nl-NL", {
    style: "currency",
    currency: "EUR",
  }).format(fromCents(cents));
}

/**
 * Telt een reeks integer-cent-bedragen exact op. Geen drift mogelijk omdat
 * de optelling op integers gebeurt.
 */
export function sumCents(values: ReadonlyArray<Cents>): Cents {
  let total = 0;
  for (const v of values) {
    if (Number.isFinite(v)) total += Math.round(v);
  }
  return total;
}
