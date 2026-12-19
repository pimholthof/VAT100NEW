# Copiloot — VAT100 naast Moneybird

VAT100 kan draaien als **volledige boekhouding** (`bookkeeping_mode = 'native'`) of als
**fiscale copiloot naast Moneybird** (`'copilot'`). In copilot-modus blijft de
boekhouding in Moneybird; VAT100 leest mee en rekent btw, inkomstenbelasting + Zvw
en "vrij besteedbaar" door met de bestaande rekenkernen.

## Hoe het werkt

1. **Koppelen** — Instellingen → Koppelingen → *Koppel Moneybird* (OAuth2,
   scopes `sales_invoices documents bank settings`, alleen lezen).
2. **Sync** — `lib/integrations/moneybird/sync.ts` haalt per entiteit de
   id+version-lijst op en upsert alleen gewijzigde objecten in de bestaande
   tabellen (`invoices`, `invoice_lines`, `clients`, `receipts`,
   `bank_transactions`) met `source = 'moneybird'` + `external_id`.
   Dashboard-RPC, btw-rubrieken, IB-prognose en agents werken daardoor ongewijzigd.
3. **Triggers** — webhook `/api/webhooks/moneybird` (near-realtime), cron
   `/api/cron/sync-moneybird` (elke 2 uur, vangnet), handmatig via *Nu bijwerken*.
4. **Copiloot-laag** — na elke sync: reserves herberekenen, reserveringsadvies per
   zojuist betaalde factuur (`reserve_advice` in de action feed), IB-jaarprognose
   met maanddelta op het dashboard.

## Veiligheidsregels

- Tokens staan AES-256-GCM-versleuteld in `moneybird_credentials` (RLS aan, géén
  policies → alleen service-role).
- Rijen met `source ≠ 'native'` zijn alleen-lezen in VAT100
  (`lib/auth/bookkeeping-mode.ts`); in copilot-modus maak je geen nieuwe facturen,
  bonnen of offertes aan.
- Automatisering (betaalherinneringen, betaalmatching, auto-boeken) filtert op
  `source = 'native'` en raakt Moneybird-data nooit aan.
- Moneybird-bankmutaties worden alleen saldobron als er géén eigen Tink-koppeling
  actief is (anders telt het saldo dubbel).

## Activeren

1. Draai de migraties `20261219_001_copilot_mode.sql` en
   `20261219_002_moneybird_integration.sql`.
2. Registreer een Moneybird-app (developer.moneybird.com) met redirect-URI
   `https://<app-url>/api/integrations/moneybird/callback`.
3. Zet de omgevingsvariabelen:
   - `MONEYBIRD_CLIENT_ID`, `MONEYBIRD_CLIENT_SECRET`
   - `INTEGRATION_TOKEN_KEY` — 32 bytes, bv. `openssl rand -base64 32`
   - `NEXT_PUBLIC_APP_URL` (voor redirect- en webhook-URL)
4. Zonder deze variabelen toont Instellingen "binnenkort beschikbaar"; de rest van
   de app werkt ongewijzigd.

## Testen

- Unit: `lib/integrations/moneybird/*.test.ts`, `lib/auth/bookkeeping-mode.test.ts`,
  `lib/logic/ib-trend.test.ts`, `features/dashboard/agents/reserveringsadvies-agent.test.ts`.
- Integratie: `sync.integration.test.ts` draait de volledige sync tegen een
  gemockte Moneybird-API en een in-memory Supabase.
- End-to-end tegen een echte Moneybird-sandboxadministratie is nog niet gedaan.
