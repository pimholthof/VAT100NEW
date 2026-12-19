-- ============================================================================
-- VAT100 — Moneybird-koppeling (Copiloot v1)
--
-- 1. moneybird_connections  — zichtbare koppelingsstatus per gebruiker (RLS).
-- 2. moneybird_credentials  — versleutelde OAuth-tokens + webhook-geheim.
--                             RLS aan, géén policies: alleen de service-role
--                             (sync-cron, OAuth-callback) kan hierbij.
-- 3. Bron-tagging op invoices/clients/receipts/bank_transactions zodat
--    gesynchroniseerde rijen in de bestaande tabellen landen en de complete
--    fiscale motor (dashboard-RPC, btw-rubrieken, IB-prognose) er zonder
--    wijziging op draait.
-- ============================================================================

-- ─── 1. Koppelingen ───

CREATE TABLE IF NOT EXISTS public.moneybird_connections (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              uuid        NOT NULL UNIQUE REFERENCES public.profiles (id) ON DELETE CASCADE,
  administration_id    text,
  administration_name  text,
  status               text        NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'active', 'expired', 'error')),
  -- Sync-cursors per entiteit: { "sales_invoices": { "<id>": "<version>" }, ... }
  -- plus voortgang van de initiële backfill.
  sync_state           jsonb       NOT NULL DEFAULT '{}'::jsonb,
  -- Synthetische bankkoppeling voor Moneybird-mutaties (alleen zonder Tink).
  bank_connection_id   uuid        REFERENCES public.bank_connections (id) ON DELETE SET NULL,
  last_synced_at       timestamptz,
  last_error           text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.moneybird_connections IS
  'Koppeling met een Moneybird-administratie (Copiloot-modus).';

ALTER TABLE public.moneybird_connections ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own moneybird connection"
  ON public.moneybird_connections FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own moneybird connection"
  ON public.moneybird_connections FOR DELETE
  USING (auth.uid() = user_id);

-- Insert/update loopt uitsluitend via de service-role (OAuth-callback, sync).

CREATE POLICY "Admins can view moneybird connections"
  ON public.moneybird_connections FOR SELECT
  USING (public.is_admin());

-- ─── 2. Versleutelde credentials (service-role only) ───

CREATE TABLE IF NOT EXISTS public.moneybird_credentials (
  connection_id            uuid        PRIMARY KEY REFERENCES public.moneybird_connections (id) ON DELETE CASCADE,
  access_token_encrypted   text        NOT NULL,
  refresh_token_encrypted  text,
  token_expires_at         timestamptz,
  webhook_id               text,
  webhook_token            text,
  updated_at               timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.moneybird_credentials IS
  'AES-256-GCM versleutelde Moneybird-tokens. Bewust zonder RLS-policies: alleen service-role.';

ALTER TABLE public.moneybird_credentials ENABLE ROW LEVEL SECURITY;

-- ─── 3. Bron-tagging op bestaande tabellen ───

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'native'
    CHECK (source IN ('native', 'moneybird')),
  ADD COLUMN IF NOT EXISTS external_id text,
  ADD COLUMN IF NOT EXISTS source_payload jsonb;

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'native'
    CHECK (source IN ('native', 'moneybird')),
  ADD COLUMN IF NOT EXISTS external_id text;

ALTER TABLE public.receipts
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'native'
    CHECK (source IN ('native', 'moneybird')),
  ADD COLUMN IF NOT EXISTS external_id text,
  ADD COLUMN IF NOT EXISTS source_payload jsonb;

ALTER TABLE public.bank_transactions
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'native'
    CHECK (source IN ('native', 'moneybird'));

-- Volledige (niet-partiële) unique constraints: PostgREST-upserts met
-- on_conflict kunnen geen partiële index gebruiken. Native rijen hebben
-- external_id = NULL en botsen dus nooit (NULLs zijn onderling verschillend).
ALTER TABLE public.invoices
  ADD CONSTRAINT uq_invoices_external UNIQUE (user_id, source, external_id);
ALTER TABLE public.clients
  ADD CONSTRAINT uq_clients_external UNIQUE (user_id, source, external_id);
ALTER TABLE public.receipts
  ADD CONSTRAINT uq_receipts_external UNIQUE (user_id, source, external_id);

-- ─── 4. Action feed: reserveringsadvies + koppelingsmeldingen ───

ALTER TABLE public.action_feed
  DROP CONSTRAINT IF EXISTS action_feed_type_check;

ALTER TABLE public.action_feed
  ADD CONSTRAINT action_feed_type_check
  CHECK (type IN (
    'missing_receipt',
    'match_suggestion',
    'tax_alert',
    'uncategorized',
    'reminder_suggestion',
    'bookkeeping_alert',
    'quote_expired',
    'autonomous_match',
    'deadline_alert',
    'reserve_advice',
    'integration_alert'
  ));

NOTIFY pgrst, 'reload schema';
