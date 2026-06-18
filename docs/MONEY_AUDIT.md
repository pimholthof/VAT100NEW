# Money safety audit

**Sessie:** Dag 1 — `claude/tender-hamilton-c2a3r3`
**Datum:** 2026-06-18
**Doel:** vaststellen welke geldvelden in welke representatie staan, waar
arithmetische drift kan ontstaan, en welke API-laag de nieuwe `lib/money.ts`
geleidelijk moet overnemen.

Geen wijzigingen aan bestaande productiecode — dit is een inventaris.

---

## 1. Twee representaties naast elkaar

De codebase hanteert twee numerieke representaties voor geldbedragen:

### A. Integer cents (`integer` in Postgres, `number` in TS)

Gebruikt door de subscription- en pricing-stack (Mollie-compatible).

| Tabel | Kolommen |
| --- | --- |
| `plans` | `price_cents` |
| `subscriptions` | `price_lock_cents` |
| `subscription_payments` | `amount_cents` |
| `strategic_briefings` | `mrr_cents`, `churn_mrr_cents`, `pipeline_value_cents` |

TS-types: `Plan.price_cents`, `Subscription.price_lock_cents`,
`SubscriptionPayment.amount_cents` (`lib/types/index.ts`).

**Beoordeling:** correct. Geen drift mogelijk; één-op-één met Mollie.

### B. Decimale euro's (`numeric(10,2)` / `numeric(12,2)`, `number` in TS)

Alle fiscale en factuur-gerelateerde tabellen:

| Tabel | Kolommen | Type |
| --- | --- | --- |
| `invoices` | `subtotal_ex_vat`, `vat_amount`, `total_inc_vat` | `numeric(10,2)` |
| `invoice_lines` | `quantity`, `rate`, `amount` | `numeric(10,2)` |
| `receipts` | `amount_ex_vat`, `vat_amount`, `amount_inc_vat`, `vat_rate` | `numeric(10,2)` |
| `bank_transactions` | `amount` | `numeric(10,2)` |
| `reserve_snapshots` | `bank_balance`, `estimated_vat`, `estimated_income_tax`, `reserved_total`, `safe_to_spend` | `numeric(12,2)` |
| `opening_balances` | `eigen_vermogen`, `vaste_activa`, `bank_saldo`, `debiteuren`, `crediteuren`, `btw_schuld`, `overige_activa`, `overige_passiva` | `numeric(12,2)` |
| `assets` | `aanschaf_prijs`, `restwaarde`, `verkoop_prijs` | `numeric(12,2)` |

Totaal: 26 `numeric(N,2)` money-kolommen verspreid over de migrations.

**Beoordeling:** technisch veilig op DB-niveau (`numeric` is decimaal-exact in
Postgres), maar zodra een waarde naar TypeScript wordt geladen wordt het een
JS `number` en is IEEE-754-drift mogelijk. Vandaar het diepe `roundMoney`-net
in `lib/logic/invoice-calculations.ts`.

---

## 2. Centraal afrondingsapparaat

```ts
// lib/logic/invoice-calculations.ts
export function roundMoney(value: number): MoneyAmount {
  return Math.round(value * 100) / 100;
}
```

Re-export via `lib/format.ts → calculateLineTotals / VatTotals / roundMoney`.
Wordt op nagenoeg elke hot path aangeroepen vóór persistentie.

**Bevinding:** `roundMoney` is dunne wrapper, gedraagt zich correct voor
normale invoer maar laat `NaN`/`Infinity` door — dat is OK want input-
validatie ligt eerder in de keten (`sanitizeQuantity`, `sanitizeRate`, Zod).
De tests dekken nu deze edge cases expliciet (zie
`lib/logic/invoice-calculations.test.ts`).

---

## 3. `parseFloat(...)` × 100 — handmatige cent-conversie

Voorkomt op één plek waar het strikt noodzakelijk is: de Mollie-webhook
ontvangt bedragen als JSON-string en converteert naar cents:

```ts
// app/api/webhooks/mollie/route.ts:120,143
const amountCents = Math.round(parseFloat(payment.amount.value) * 100);
```

**Beoordeling:** correct patroon, maar zou na adoptie van `lib/money.ts`
vervangen kunnen worden door `toCents(parseFloat(payment.amount.value))` —
identieke output, leesbaarder en getest. Geen wijziging in deze sessie.

---

## 4. `Math.round(v * 100) / 100` — defensieve euro-rounding

141 locaties; 66 daarvan in de exacte vorm `Math.round(v * 100) / 100`. De
rest zijn rendervarianten (`Math.round(confidence * 100)` voor procenten).
Spreiding:

- **Fiscale aggregaten** — `features/tax/actions.ts`,
  `features/tax/payments-actions.ts`, `features/tax/icp-actions.ts`,
  `features/tax/jaarrekening.ts`. Rondt revenue/VAT/IB-buckets per kwartaal.
- **Factuur-arithmetiek** — `features/invoices/components/InvoiceLivePreview.tsx`,
  `features/invoices/recurring-actions.ts`. Berekent regelbedragen ter plekke
  in plaats van via `calculateInvoiceLineAmount`. **Kandidaat voor refactor:**
  centraliseer in `lib/logic/invoice-calculations.ts`.
- **Klant-aggregaten** — `features/clients/actions.ts`,
  `features/admin/actions/customers.ts`. Sommeert facturen per klant.
- **Forecasting** — `features/admin/actions/forecasts.ts` (12 hits). MRR/ARR-
  projecties; tolerantie voor IEEE-drift is laag → migratie naar `Cents`
  zou hier de grootste winst opleveren.
- **Ledger-rondingen** — `features/ledger/actions.ts`, `features/trips/actions.ts`
  definiëren elk een lokale `round2`-helper. **Duplicaat van `roundMoney`** —
  vervangen door de canonieke import is een safe cleanup.

---

## 5. `parseFloat` op user-input

| Locatie | Veld | Validatie? |
| --- | --- | --- |
| `features/invoices/components/BulkInvoiceCard.tsx` | quantity, rate | `|| 0` (geen clamp) |
| `features/receipts/components/ReceiptForm.tsx` | amount, vatRate | `|| 0` |
| `features/receipts/components/BulkReceiptCard.tsx` | amount, vatRate | `|| 0` |
| `features/import/parse.ts` | CSV-amount | `Number.isFinite` check |
| `app/dashboard/expenses/HoursTab.tsx` | hours | `|| 0` |
| `app/dashboard/expenses/TripsTab.tsx` | km | `|| 0` |
| `app/dashboard/expenses/AssetsTab.tsx` | aanschaf_prijs, restwaarde | `|| 0` |
| `app/dashboard/tax/opening-balance/page.tsx` | meerdere bedrag-velden | `|| 0` |
| `app/dashboard/tax/TaxContent.tsx` | amount | `|| 0` |
| `app/(auth)/actions.ts` | estimatedIncome | null-check |
| `app/dashboard/settings/page.tsx` | estimatedIncome | null-check |

**Bevinding:** `sanitizeQuantity` / `sanitizeRate` (in `invoice-calculations.ts`)
geven betere garanties (negatief → 0, niet-eindig → 0, max 2 decimalen) dan
de `parseFloat(...) || 0`-shortcuts. Migratie-kandidaat: één
`sanitizeMoneyInput(raw): number` of `parseMoneyInput(raw): Cents` voor alle
formuliervelden.

---

## 6. Validatie

```ts
// lib/validation/index.ts:34
Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;
```

Zod-helper die controleert dat een ingediend bedrag maximaal 2 decimalen
heeft. **Beoordeling:** correct (`1e-6`-tolerantie vangt drift af), maar
zou eleganter zijn als `toCents(v) / 100 === v` voor identieke semantiek.

---

## 7. Bewust **niet** aangeraakt in deze sessie

Schema-migratie van `numeric(10,2)` → `integer cents` op invoices/receipts/
bank_transactions is **groot**:

- 8 productie-tabellen, ~12 RPC's, alle invoice-rendering, alle PDF/UBL/
  email-templates, alle CSV-export, alle admin-aggregaten.
- Vereist data-backfill + dubbele write-window voor rolling deploy.
- BTW-aangifte-pad (`prepare-vat-returns`) raakt zowel input- als output-VAT
  buckets; round-trip cents → euro's mag geen €0,01-shifts veroorzaken in
  reeds ingediende aangiftes.
- ICP-aangifte en jaarrekening exporteren naar Digipoort/SBR — schema-
  contracten daarbuiten moeten exact aansluiten.

**Aanbeveling:** behandel dit als een eigen, meerdaagse migratie zodra de
overige refactor-blokken (file-splits, CSP, audit-trail) afgerond zijn. De
nieuwe `lib/money.ts` is dán al battle-tested in de subscription-stack en de
nieuwe invoer-validatie, wat de migratie kleiner maakt.

---

## 8. Nieuwe primitive — `lib/money.ts`

Toegevoegd in deze sessie:

```ts
toCents(euros: number): Cents       // 0.1 + 0.2 → 30, niet 30.0000…
fromCents(cents: Cents): number     // 30 → 0.3
formatCents(cents: Cents): string   // "€ 0,30"
sumCents(values: Cents[]): Cents    // exact integer-sum, geen drift
```

Tests: `lib/money.test.ts` — 14 testgevallen incl. de in PLAN.md genoemde
edge cases (`0.1 + 0.2`, `-0`, > 1M, < 0.005).

**Gebruik:** vanaf nu voor alle **nieuwe** geld-API. Bestaande paden blijven
op `roundMoney`. Migratie pad-voor-pad, telkens samen met domein-tests.
