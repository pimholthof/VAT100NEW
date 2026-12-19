-- ============================================================================
-- VAT100 — Copiloot-modus
--
-- Een gebruiker kiest bij onboarding: VAT100 als volledige boekhouding
-- ('native') of VAT100 als fiscale copiloot naast een bestaand pakket
-- ('copilot'). In copilot-modus komt de boekhouddata uit het gekoppelde pakket
-- (v1: Moneybird) en is VAT100 de fiscale laag erbovenop.
-- ============================================================================

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS bookkeeping_mode text NOT NULL DEFAULT 'native'
    CHECK (bookkeeping_mode IN ('native', 'copilot')),
  ADD COLUMN IF NOT EXISTS copilot_provider text
    CHECK (copilot_provider IN ('moneybird'));

COMMENT ON COLUMN public.profiles.bookkeeping_mode IS
  'native = VAT100 is de boekhouding; copilot = VAT100 leest uit een gekoppeld pakket.';
COMMENT ON COLUMN public.profiles.copilot_provider IS
  'Het gekoppelde boekhoudpakket in copilot-modus (v1: moneybird).';

NOTIFY pgrst, 'reload schema';
