# Money Audit — VAT100

Nulmeting van hoe geld door de codebase reist. Doel is niet nu alles omzetten,
maar de conventies expliciet vastleggen zodat nieuwe features de juiste
kiezen en oude paden voorspelbaar blijven.

## Twee conventies naast elkaar

VAT100 hanteert twee representaties, elk historisch gegroeid uit een ander
domein:

| Representatie | Waar | Waarom |
|---|---|---|
| `integer cents` | Mollie / subscriptions | Mollie levert bedragen als decimale strings; cents-integer voorkomt drift bij herhaalde webhook-updates. |
| `numeric(10,2)` euro's | Facturen, bonnen, banktransacties, offertes, activa | Legacy — direct uit het initiële schema. De DB rondt zelf; in JS is `Math.round(v * 100) / 100` de compenserende laag. |

Geen van beide is verkeerd. De regel voor **nieuwe** tabellen is: geld =
integer cents. Bestaande fiscale kolommen migreren we niet — de winst weegt
niet op tegen de doorvoerkosten (RPC's, exports, backups).

## Velden per conventie

### In cents (integer)

- `plans.price_cents` — `20260328_001_subscriptions.sql:9`
- `subscription_payments.amount_cents` — `20260328_001_subscriptions.sql:71`
- `subscriptions.price_lock_cents` — later toegevoegd
- Types: `Plan.price_cents`, `Subscription.price_lock_cents`,
  `SubscriptionPayment.amount_cents` — `lib/types/index.ts:341, 365, 377`

### In euro's (`numeric(10,2)`)

Facturen & regels:
- `invoices.subtotal_ex_vat`, `vat_amount`, `total_inc_vat` — `001_initial_schema.sql:106-108`
- `invoice_lines.amount` — `001_initial_schema.sql:148`

Bonnen:
- `receipts.amount_ex_vat`, `vat_amount`, `amount_inc_vat` — `001_initial_schema.sql:214-216`

Bank:
- `bank_transactions.amount` — `007_bank_accounts_transactions.sql:59`

Offertes (`numeric`, geen precisie):
- `quotes.subtotal_ex_vat`, `vat_amount`, `total_inc_vat` — `20260324_001_quotes.sql:12-14`
- `quote_lines.rate`, `amount` — `20260324_001_quotes.sql:27-28`

Activa (`numeric(12,2)`):
- `assets.aanschaf_prijs`, `restwaarde`, `verkoop_prijs` — `20260329_001_assets.sql:8-16`

Overig fiscaal:
- Openingsbalans, jaarrekening, VAT-rubrieken: allemaal `numeric` euro's.
- Ledger `entries.amount` — `20260330_003_ledger.sql:51`

## `parseFloat(...) * 100` — string → cents

Één plek, en die klopt:

- `app/api/webhooks/mollie/route.ts:143`
  ```ts
  const amountCents = Math.round(parseFloat(payment.amount.value) * 100);
  ```
  Mollie levert `amount.value` als decimale string ("29.00"); cast naar cents
  is correct voor persistentie in `subscription_payments.amount_cents`.

## `Math.round(v * 100) / 100` — de cent-afrondingslaag

Deze staat 15+ keer los in de codebase. `roundMoney` in
`lib/logic/invoice-calculations.ts:12` doet exact hetzelfde, maar wordt
sporadisch geïmporteerd. Elk los patroon is functioneel correct, maar hoe
meer replicaties, hoe groter de kans dat een variant afwijkt.

Canoniek:
- `lib/logic/invoice-calculations.ts:13` — `roundMoney`
- `lib/logic/receipt-cost.ts:29` — `round2` (lokaal duplicaat)

Duplicaten (inline `Math.round(x * 100) / 100`):
- `features/dashboard/actions.ts:246, 250, 257, 258, 391, 392, 410, 446, 450`
  — **9 plekken** rondom VAT-projectie, cashflow-forecast en dashboard-tegels
- `features/receipts/actions.ts:589, 594, 598` — ex/inc-VAT rondom AI-scan
- `features/receipts/components/BulkReceiptCard.tsx:59-60`
- `features/receipts/components/ReceiptForm.tsx:86-87, 324`
- `features/clients/actions.ts:181-183` — client-totalen
- `features/ledger/actions.ts:172, 276` — `round2` local
- `features/ledger/actions.test.ts:9` — testhelper (kan blijven)
- `lib/logic/interest-calculator.ts:33-34`
- `lib/logic/self-checks.ts:241`
- `lib/logic/reserve.test.ts:21-22` — testhelper (kan blijven)

## UI-formatters: cents → euro's tonen

Op vier plekken wordt cents → euro gedeeld voor weergave. Ze doen het
correct maar rechtstreeks, zonder helper — dat maakt refactors kwetsbaar.

- `app/dashboard/settings/subscription/page.tsx:44, 95`
- `app/dashboard/settings/abonnement/page.tsx:109, 171`
- `app/(auth)/abonnement/kies/page.tsx:138-139`
- `app/admin/financials/page.tsx:261` — gebruikt `formatCurrency`, maar
  deelt zelf door 100 ervoor

## Bevindingen

1. **Twee conventies naast elkaar, allebei intern consistent.** Niets kapot,
   maar geen enkel bestand documenteert waarom cents in Mollie-land en euro's
   in fiscaal-land. Deze audit vult dat gat.

2. **`features/dashboard/actions.ts` is het risicozwaartepunt.** Negen inline
   afrondingen op de plek waar VAT-projectie, netto-omzet en cashflow-forecast
   samenkomen. Één toekomstige off-by-one hier plant zich door in Safe-to-Spend,
   IB-reservering en cashflow-tegels tegelijk.

3. **`round2`-duplicaten zijn low-risk maar mask potential drift.** Als iemand
   ooit "banker's rounding" of ISO 4217 wilt introduceren, moet dat op één
   plek staan.

4. **UI-cent-conversies zijn nu handwerk.** `€{plan.price_cents / 100}`
   is precies het soort ding dat één verkeerde import verwoest.

## Aanbevolen vervolg (buiten Dag 1-scope)

Deze audit wijzigt geen productiecode. Vervolgstappen — af te wegen tegen
overige plan-items:

- **Prio 1**: `features/dashboard/actions.ts` — vervang 9 inline
  `Math.round(x*100)/100` door `roundMoney(x)`. Geen gedragsverandering,
  wél één single source of truth. Dekking-uitbreiding op dashboard-forecast
  is voorwaarde vóór de refactor.
- **Prio 2**: `receipts` / `clients` / `ledger` / `interest-calculator` /
  `self-checks` — zelfde substitutie. Testdekking hier is al hoog.
- **Prio 3**: `lib/money.ts` (deze dag toegevoegd) gebruiken voor nieuwe
  cent-features. Migratie van bestaande cent-UI-plekken (`plan.price_cents / 100`)
  naar `fromCents(...)` / `formatCents(...)` is een aparte polish-passage.

## Regel voor nieuwe features

Kies representatie **bij het definiëren van de kolom**:

- Externe betaal-integratie (Mollie, Stripe, banking API's) → **integer cents**,
  gebruik `lib/money.ts`.
- Fiscale kolommen die naast bestaande VAT-rubrieken leven (nieuwe rubriek,
  extra factuur-veld, kwartaalsom) → **`numeric(12,2)` euro's**, gebruik
  `roundMoney`.
- Twijfelgeval → integer cents, `lib/money.ts`. Cents is de veiligere
  default voor Greenfield-tabellen.
