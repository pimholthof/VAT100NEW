/**
 * Koppelingslevenscyclus (service-role): administratie activeren, webhook
 * registreren, saldobron bepalen, ontkoppelen.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { randomBytes } from "crypto";
import * as Sentry from "@sentry/nextjs";
import { MONEYBIRD_WEBHOOK_EVENTS, MoneybirdClient } from "./client";
import { decryptToken } from "./crypto";

export const MONEYBIRD_INSTITUTION_ID = "moneybird";

/** httpOnly-cookie met "<userId>.<state>" voor CSRF-bescherming van de OAuth-flow. */
export const MONEYBIRD_STATE_COOKIE = "vat100_mb_oauth_state";

export async function getDecryptedAccessToken(supabase: SupabaseClient, connectionId: string): Promise<string> {
  const { data, error } = await supabase
    .from("moneybird_credentials")
    .select("access_token_encrypted")
    .eq("connection_id", connectionId)
    .single();
  if (error || !data) throw new Error("Geen Moneybird-credentials gevonden.");
  return decryptToken(data.access_token_encrypted);
}

/**
 * Moneybird wordt alleen de saldobron als er geen actieve eigen bankkoppeling
 * (Tink) is — anders telt het saldo dubbel in SUM(bank_transactions.amount).
 */
async function ensureMoneybirdBankConnection(supabase: SupabaseClient, userId: string, adminName: string): Promise<string | null> {
  const { data: banks } = await supabase
    .from("bank_connections")
    .select("id, institution_id, status")
    .eq("user_id", userId);

  const hasOwnBank = (banks ?? []).some(
    (b: { institution_id: string; status: string }) => b.institution_id !== MONEYBIRD_INSTITUTION_ID && b.status === "active",
  );
  if (hasOwnBank) return null;

  const existing = (banks ?? []).find((b: { institution_id: string }) => b.institution_id === MONEYBIRD_INSTITUTION_ID);
  if (existing) return existing.id as string;

  // account_id blijft NULL: de Tink-cron (sync-bank) slaat deze rij daardoor over.
  const { data, error } = await supabase
    .from("bank_connections")
    .insert({
      user_id: userId,
      institution_id: MONEYBIRD_INSTITUTION_ID,
      institution_name: `Moneybird — ${adminName}`,
      status: "active",
    })
    .select("id")
    .single();
  if (error) throw new Error(`Saldobron aanmaken mislukt: ${error.message}`);
  return data.id as string;
}

export function webhookUrl(): string {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://vat100.nl";
  return `${appUrl.replace(/\/$/, "")}/api/webhooks/moneybird`;
}

/** Activeer de gekozen administratie en zet de gebruiker in copilot-modus. */
export async function activateAdministration(
  supabase: SupabaseClient,
  params: { connectionId: string; userId: string; administrationId: string; administrationName: string },
): Promise<void> {
  const bankConnectionId = await ensureMoneybirdBankConnection(supabase, params.userId, params.administrationName);

  const { error } = await supabase
    .from("moneybird_connections")
    .update({
      administration_id: params.administrationId,
      administration_name: params.administrationName,
      status: "active",
      bank_connection_id: bankConnectionId,
      sync_state: {},
      last_error: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", params.connectionId);
  if (error) throw new Error(`Koppeling activeren mislukt: ${error.message}`);

  await supabase
    .from("profiles")
    .update({ bookkeeping_mode: "copilot", copilot_provider: "moneybird" })
    .eq("id", params.userId);

  // Webhook is best effort: zonder webhook vangt de cron alles op.
  try {
    const token = await getDecryptedAccessToken(supabase, params.connectionId);
    const client = new MoneybirdClient(token, params.administrationId, 5);
    const webhook = await client.createWebhook(webhookUrl(), [...MONEYBIRD_WEBHOOK_EVENTS]);
    await supabase
      .from("moneybird_credentials")
      .update({ webhook_id: String(webhook.id), webhook_token: webhook.token, updated_at: new Date().toISOString() })
      .eq("connection_id", params.connectionId);
  } catch (err) {
    Sentry.captureException(err, { tags: { area: "moneybird.webhook_register" } });
  }
}

/** Verwijder de koppeling (credentials cascaden mee). Gesynchroniseerde data blijft staan. */
export async function removeConnection(supabase: SupabaseClient, userId: string): Promise<void> {
  const { data: connection } = await supabase
    .from("moneybird_connections")
    .select("id, administration_id, moneybird_credentials(webhook_id)")
    .eq("user_id", userId)
    .maybeSingle();
  if (!connection) return;

  const creds = connection.moneybird_credentials as { webhook_id: string | null } | Array<{ webhook_id: string | null }> | null;
  const webhookId = Array.isArray(creds) ? creds[0]?.webhook_id : creds?.webhook_id;
  if (webhookId && connection.administration_id) {
    try {
      const token = await getDecryptedAccessToken(supabase, connection.id);
      await new MoneybirdClient(token, connection.administration_id, 2).deleteWebhook(webhookId);
    } catch {
      // Ingetrokken token: webhook is aan Moneybird-zijde dan al waardeloos.
    }
  }

  await supabase.from("moneybird_connections").delete().eq("id", connection.id);
  await supabase
    .from("bank_connections")
    .update({ status: "expired" })
    .eq("user_id", userId)
    .eq("institution_id", MONEYBIRD_INSTITUTION_ID);
}

export function newOAuthState(): string {
  return randomBytes(24).toString("base64url");
}
