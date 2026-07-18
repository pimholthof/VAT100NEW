# Money audit — inventarisatie fiscale waarden

**Doel:** één landkaart van hoe geld door het systeem loopt. Waar bewaren we
bedragen als integer cents, waar als decimale euro's, en waar zetten we ze
runtime om? Deze audit dient als basis voor een latere migratie naar
schema-brede integer cents.

Uitgevoerd op branch `claude/tender-hamilton-fdthm8` (Dag 1 van
`docs/PLAN.md`). Geen productie-code aangepast in deze audit — enkel
`lib/money.ts` als toekomstige helper toegevoegd.

---

## 1. Cents-native velden (integer)

Één tabel gebruikt al integer cents:

| Tabel / veld | Kolomtype | Herkomst | Consument |
| --- | --- | --- | --- |
| `subscription_payments.amount_cents` | `integer` | `app/api/webhooks/mollie/route.ts` (`Math.round(parseFloat(payment.amount.value) * 100)`) | `features/admin/actions/platform.ts`, `app/admin/financials/page.tsx`, `app/dashboard/settings/subscription/page.tsx` (elke consument deelt handmatig door 100) |

**Observatie:** Mollie levert bedragen als string (`"9.99"`). We converteren
op de webhook-grens naar cents en bewaren dat als bron. Elke UI-consument
doet vervolgens `amount_cents / 100` om weer een euro-getal te tonen.

---

## 2. Decimale euro-velden (`numeric(10,2)`)

Deze velden liggen fiscaal in het hart van het systeem en zijn in decimale
euro's opgeslagen. Alle rekenwerk gebeurt in JavaScript floats en wordt met
`Math.round(v * 100) / 100` teruggerond naar twee decimalen.

### Facturen — `supabase/migrations/001_initial_schema.sql`
- `invoices.subtotal_ex_vat` — `numeric(10,2)`
- `invoices.vat_amount` — `numeric(10,2)`
- `invoices.total_inc_vat` — `numeric(10,2)`
- `invoice_lines.amount` — `numeric(10,2)` (per regel, `quantity * rate`)

Berekend door `lib/logic/invoice-calculations.ts` (regel-eerst-afronden,
daarna sommeren). `calculateInvoiceTotals`, `calculateInvoiceSubtotalExVat`,
`calculateInvoiceVatAmount`, `calculateInvoiceTotalIncVat`.

### Offertes — `supabase/migrations/20260324_001_quotes.sql`
- `quotes.subtotal_ex_vat`, `quotes.vat_amount`, `quotes.total_inc_vat` —
  hetzelfde patroon als `invoices`.
- `quote_lines.amount` — `numeric(10,2)`.

Berekend door `features/quotes/actions.ts:72,130` met identieke round-formule.

### Bonnen — `supabase/migrations/001_initial_schema.sql`
- `receipts.amount_ex_vat`, `receipts.vat_amount`, `receipts.amount_inc_vat` —
  `numeric(10,2)`.

Berekend door `features/receipts/actions.ts:589,594,598` (OCR-fallbacks) en
door `features/receipts/components/ReceiptForm.tsx:86,87,324` in het formulier.

### Overige `numeric` money-velden
- `bank_transactions.amount` — bedrag van een banktransactie.
- `expenses.amount` — losstaande uitgaven.
- `invoice_reminders`, `payment_events`, `hours.rate` / `total`, `assets.cost`
  / `depreciation`, `trips.km * rate` — allemaal `numeric` in decimale euro's.

---

## 3. Runtime-conversiepatronen

### 3a. Afronding op de cent (`Math.round(v * 100) / 100`)

Dit patroon komt op **~85 plaatsen** voor. Het is de standaard-defensie
tegen IEEE-754-drift (`0.1 + 0.2 = 0.30000000000000004`). Op verschillende
plekken is de helper hergeïmplementeerd:

| Bestand | Naam | Type |
| --- | --- | --- |
| `lib/logic/invoice-calculations.ts:12` | `roundMoney` | canoniek, re-export via `lib/format.ts` |
| `lib/logic/receipt-cost.ts:28` | `round2` (lokaal) | duplicaat |
| `lib/tax/jaarrekening.ts:149` | `round2` (lokaal) | duplicaat |
| `lib/tax/btw-rubrieken.ts:33` | `round2` (lokaal) | duplicaat |
| `lib/tax/vat-return-row.ts:29` | `round2` (lokaal) | duplicaat |
| `lib/tax/quarter-vat-stats.ts:16` | `round2` (lokaal) | duplicaat |
| `lib/tax/fiscal-claim-validator.ts:180` | inline | duplicaat |
| `lib/tax/dutch-tax-2026.ts:635` | inline | duplicaat |
| `lib/logic/self-checks.ts:241` | inline | duplicaat |
| `lib/logic/interest-calculator.ts:33,34` | inline | duplicaat |
| `features/ledger/actions.ts:172,276` | `round2` | duplicaat |
| `features/trips/actions.ts:130` | `round2` | duplicaat |
| `features/assets/actions.ts:187` | `round2` | duplicaat |
| `features/hours/actions.ts:170` | inline | duplicaat |
| `features/dashboard/actions.ts:246-450` | inline (×9) | duplicaat |
| `features/admin/actions/*.ts` | inline (×20+) | duplicaat |

**Consequentie:** één canonieke definitie leeft in
`lib/logic/invoice-calculations.ts` als `roundMoney`, maar zestien+ files
hebben een eigen kopie. Een fout in één kopie (bijv. `Math.floor` i.p.v.
`Math.round`) is onzichtbaar voor de rest van de codebase.

### 3b. Euro's → cents-conversie op systeemgrenzen

Alleen op de grens naar externe systemen zetten we naar cents om:

- `app/api/webhooks/mollie/route.ts:120,143`
  `Math.round(parseFloat(payment.amount.value) * 100)` — Mollie euro-string
  naar `subscription_payments.amount_cents`.
- `features/tax/components/DigipoortSubmitButton.tsx:31-34`
  `Math.round(quarter.outputVat * 100)` etc. — Digipoort SBR-payload eist
  bedragen in cents (integers).
- `lib/services/payment-reconciliation.ts:58,63`
  `Math.round(Number(tx.amount) * 100)` — bank-transactie en factuurbedrag
  worden **binnen dezelfde functie** naar cents omgezet om ze byte-exact te
  kunnen vergelijken (voorkomt drift bij 0.30 vs 0.30000000000000004).

### 3c. Cents-detectie in Zod

`lib/validation/index.ts:34` — `Math.abs(v * 100 - Math.round(v * 100)) < 1e-6`
is de sanity-check dat een decimaal maximaal 2 decimalen heeft. Wordt
gebruikt op invoerkanten (factuurregels, bonnen).

---

## 4. Risico's

1. **Duplicatie van `round2`.** Elk duplicaat kan onbedoeld divergeren
   (bijv. iemand gebruikt `Math.trunc` "voor niet-negatieve bedragen").
   Toch is de huidige situatie functioneel correct — alle kopieën doen
   `Math.round(v * 100) / 100` identiek.
2. **Ranged floating point.** Bij bedragen > ~9 × 10¹⁵ raakt `Math.round`
   zijn precisie kwijt. Voor onze use-case (facturen tot circa €1 miljoen)
   is dat theoretisch, maar de audit-tests dekken nu > €1M expliciet.
3. **Optellingen zonder tussenafronding.** Op enkele plekken sommeren we
   *ongeronde* getallen en ronden pas aan het einde. Dat is bewust
   (`calculateInvoiceSubtotalExVat` — regel-eerst-afronden, som daarna) maar
   verdient bij toekomstige splitsingen (Dag 5) een expliciete comment.
4. **`amount_cents` naast `amount`.** Bij een toekomstige unificatie moeten
   we voor elk decimaal-euro-veld beslissen: migreren naar `_cents` (nieuw
   veld) én dubbel schrijven tijdens overgangsperiode, of één-schot swap met
   backfill. Deze audit doet die keuze **niet** — enkel de inventarisatie.

---

## 5. Voorstel voor migratiepad (buiten Dag 1)

1. **Nu (Dag 1):** `lib/money.ts` als nieuwe API toevoegen (`toCents`,
   `fromCents`, `formatCents`). Nog niet inzetten — alleen bestaande code
   die al met integer cents werkt (Mollie webhook, Digipoort, reconciliation)
   kan er later op overstappen.
2. **Later — sanering:** alle 16+ duplicaten van `round2` vervangen door
   `roundMoney` uit `lib/logic/invoice-calculations.ts` (of `lib/money.ts`).
   Puur mechanisch, geen gedragsverandering.
3. **Later — Zod-integratie:** een `zMoneyEuros`-brand type in `lib/validation`
   dat `roundMoney` na coerce toepast, zodat Zod niet alleen valideert maar
   ook normaliseert.
4. **Later — schema-migratie (buiten scope PLAN.md):** nieuwe kolommen
   `subtotal_ex_vat_cents`, `total_inc_vat_cents` etc. bijvoegen. Dubbel
   schrijven, backfill, dan `numeric(10,2)`-kolommen droppen. Alleen zinvol
   als we merken dat de huidige `Math.round(v * 100) / 100`-strategie
   tekortschiet — vandaag is er geen productie-bug die dat aantoont.

---

## 6. Testdekking (na Dag 1)

- `lib/logic/invoice-calculations.test.ts` — `roundMoney` happy path + één
  edge-case (`10.105 → 10.11`).
- **Nieuw:** `lib/money.test.ts` — `roundMoney`, `toCents`, `fromCents`,
  `formatCents` inclusief `0.1 + 0.2`, negatieve nullen, bedragen > 1M en
  < 0.005 (sub-cent afkap).

Zie `lib/money.ts` en de bijbehorende tests voor de contract-definitie.
