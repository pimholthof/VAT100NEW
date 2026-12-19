"use server";

import { cookies } from "next/headers";
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { requireAuth } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { isRateLimited } from "@/lib/rate-limit";
import { getErrorMessage } from "@/lib/utils/errors";
import type { ActionResult, BookkeepingMode } from "@/lib/types";
import {
  MoneybirdAuthError,
  MoneybirdClient,
  buildAuthorizeUrl,
  getMoneybirdOAuthConfig,
} from "@/lib/integrations/moneybird/client";
import {
  MONEYBIRD_STATE_COOKIE,
  activateAdministration,
  getDecryptedAccessToken,
  newOAuthState,
  removeConnection,
} from "@/lib/integrations/moneybird/connect";
import { syncMoneybirdConnection } from "@/lib/integrations/moneybird/sync";
import { notifyMoneybirdReconnect, processMoneybirdSync } from "@/lib/integrations/moneybird/post-sync";
import { computeIbTrend, type IbTrend } from "@/lib/logic/ib-trend";
import { getTaxPaymentsSummary } from "@/features/tax/payments-actions";
import type { VoorlopigeAanslagAdvies } from "@/lib/tax/voorlopige-aanslag";

export interface CopilotStatus {
  mode: BookkeepingMode;
  /** Zijn de Moneybird-credentials op de server geconfigureerd? */
  available: boolean;
  connection: {
    status: "pending" | "active" | "expired" | "error";
    administrationName: string | null;
    needsAdministration: boolean;
    lastSyncedAt: string | null;
    lastError: string | null;
  } | null;
}

function isMoneybirdConfigured(): boolean {
  return Boolean(
    process.env.MONEYBIRD_CLIENT_ID && process.env.MONEYBIRD_CLIENT_SECRET && process.env.INTEGRATION_TOKEN_KEY,
  );
}

export async function getCopilotStatus(): Promise<ActionResult<CopilotStatus>> {
  const auth = await requireAuth();
  if (auth.error !== null) return { error: auth.error };
  const { supabase, user } = auth;

  const [{ data: profile }, { data: connection }] = await Promise.all([
    supabase.from("profiles").select("bookkeeping_mode").eq("id", user.id).single(),
    supabase
      .from("moneybird_connections")
      .select("status, administration_id, administration_name, last_synced_at, last_error")
      .eq("user_id", user.id)
      .maybeSingle(),
  ]);

  return {
    error: null,
    data: {
      mode: (profile?.bookkeeping_mode as BookkeepingMode | undefined) ?? "native",
      available: isMoneybirdConfigured(),
      connection: connection
        ? {
            status: connection.status,
            administrationName: connection.administration_name,
            needsAdministration: !connection.administration_id,
            lastSyncedAt: connection.last_synced_at,
            lastError: connection.last_error,
          }
        : null,
    },
  };
}

/** Start de OAuth-flow: geeft de Moneybird-autorisatie-URL terug. */
export async function startMoneybirdConnection(): Promise<ActionResult<{ url: string }>> {
  const auth = await requireAuth();
  if (auth.error !== null) return { error: auth.error };
  if (!isMoneybirdConfigured()) {
    return { error: "De Moneybird-koppeling is nog niet beschikbaar." };
  }

  try {
    const state = newOAuthState();
    const cookieStore = await cookies();
    cookieStore.set(MONEYBIRD_STATE_COOKIE, `${auth.user.id}.${state}`, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/api/integrations/moneybird",
      maxAge: 10 * 60,
    });
    return { error: null, data: { url: buildAuthorizeUrl(getMoneybirdOAuthConfig(), state) } };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: "copilot.start_connection" } });
    return { error: "Koppelen met Moneybird kon niet worden gestart." };
  }
}

/** Administraties die de gebruiker kan kiezen (na OAuth, bij meer dan één). */
export async function listMoneybirdAdministrations(): Promise<ActionResult<Array<{ id: string; name: string }>>> {
  const auth = await requireAuth();
  if (auth.error !== null) return { error: auth.error };

  const service = createServiceClient();
  const { data: connection } = await service
    .from("moneybird_connections")
    .select("id")
    .eq("user_id", auth.user.id)
    .maybeSingle();
  if (!connection) return { error: "Geen Moneybird-koppeling gevonden." };

  try {
    const token = await getDecryptedAccessToken(service, connection.id);
    const admins = await new MoneybirdClient(token, undefined, 2).getAdministrations();
    return { error: null, data: admins.map((a) => ({ id: String(a.id), name: a.name })) };
  } catch (err) {
    if (err instanceof MoneybirdAuthError) return { error: "Toegang verlopen — koppel Moneybird opnieuw." };
    return { error: getErrorMessage(err) };
  }
}

const administrationSchema = z.object({ id: z.string().min(1).max(40), name: z.string().min(1).max(200) });

export async function selectMoneybirdAdministration(input: { id: string; name: string }): Promise<ActionResult> {
  const parsed = administrationSchema.safeParse(input);
  if (!parsed.success) return { error: "Ongeldige administratie." };
  const auth = await requireAuth();
  if (auth.error !== null) return { error: auth.error };

  const service = createServiceClient();
  const { data: connection } = await service
    .from("moneybird_connections")
    .select("id")
    .eq("user_id", auth.user.id)
    .maybeSingle();
  if (!connection) return { error: "Geen Moneybird-koppeling gevonden." };

  // Alleen administraties waar dit token écht toegang toe heeft.
  const admins = await listMoneybirdAdministrations();
  if (admins.error || !admins.data?.some((a) => a.id === parsed.data.id)) {
    return { error: admins.error ?? "Deze administratie hoort niet bij je Moneybird-account." };
  }

  try {
    await activateAdministration(service, {
      connectionId: connection.id,
      userId: auth.user.id,
      administrationId: parsed.data.id,
      administrationName: parsed.data.name,
    });
  } catch (err) {
    return { error: getErrorMessage(err) };
  }

  scheduleInitialSync(connection.id, auth.user.id);
  revalidatePath("/dashboard", "layout");
  return { error: null };
}

/** Eerste backfill na het antwoord: de gebruiker hoeft er niet op te wachten. */
function scheduleInitialSync(connectionId: string, userId: string) {
  after(async () => {
    const service = createServiceClient();
    try {
      const summary = await syncMoneybirdConnection(service, connectionId);
      await processMoneybirdSync(service, userId, summary);
    } catch (err) {
      Sentry.captureException(err, { tags: { area: "copilot.initial_sync" } });
    }
  });
}

export async function triggerMoneybirdSync(): Promise<ActionResult<{ partial: boolean }>> {
  const auth = await requireAuth();
  if (auth.error !== null) return { error: auth.error };
  if (await isRateLimited(`moneybird-manual:${auth.user.id}`, 3, 5 * 60_000)) {
    return { error: "Even geduld — je kunt over een paar minuten opnieuw synchroniseren." };
  }

  const service = createServiceClient();
  const { data: connection } = await service
    .from("moneybird_connections")
    .select("id, administration_id")
    .eq("user_id", auth.user.id)
    .maybeSingle();
  if (!connection?.administration_id) return { error: "Geen actieve Moneybird-koppeling." };

  try {
    const summary = await syncMoneybirdConnection(service, connection.id, { budget: 60 });
    await processMoneybirdSync(service, auth.user.id, summary);
    revalidatePath("/dashboard", "layout");
    return { error: null, data: { partial: summary.partial } };
  } catch (err) {
    if (err instanceof MoneybirdAuthError) {
      await notifyMoneybirdReconnect(service, auth.user.id);
      return { error: "Toegang verlopen — koppel Moneybird opnieuw." };
    }
    Sentry.captureException(err, { tags: { area: "copilot.manual_sync" } });
    return { error: "Synchroniseren mislukt. Probeer het later opnieuw." };
  }
}

export async function disconnectMoneybird(): Promise<ActionResult> {
  const auth = await requireAuth();
  if (auth.error !== null) return { error: auth.error };
  try {
    await removeConnection(createServiceClient(), auth.user.id);
    revalidatePath("/dashboard", "layout");
    return { error: null };
  } catch (err) {
    return { error: getErrorMessage(err) };
  }
}

const modeSchema = z.enum(["native", "copilot"]);

/**
 * Wissel tussen volledige boekhouding en copiloot. Gesynchroniseerde
 * Moneybird-rijen blijven via hun bron-tag gescheiden van eigen invoer.
 */
export async function setBookkeepingMode(mode: BookkeepingMode): Promise<ActionResult> {
  const parsed = modeSchema.safeParse(mode);
  if (!parsed.success) return { error: "Ongeldige modus." };
  const auth = await requireAuth();
  if (auth.error !== null) return { error: auth.error };

  const { error } = await auth.supabase
    .from("profiles")
    .update({
      bookkeeping_mode: parsed.data,
      ...(parsed.data === "copilot" ? { copilot_provider: "moneybird" } : {}),
    })
    .eq("id", auth.user.id);
  if (error) return { error: "Modus opslaan mislukt." };
  revalidatePath("/dashboard", "layout");
  return { error: null };
}

export interface IbForecast {
  trend: IbTrend;
  /** Voorlopige-aanslag-advies uit de bestaande beslishulp (null als niet beschikbaar). */
  va: Pick<VoorlopigeAanslagAdvies, "status" | "openstaand" | "maandbedrag" | "materieel"> | null;
}

/**
 * IB-jaarprognose met maanddelta + voorlopige-aanslag-advies.
 * Leest reserve_snapshots (die de reserve-recalculator na elke sync schrijft).
 */
export async function getIbForecast(): Promise<ActionResult<IbForecast | null>> {
  const auth = await requireAuth();
  if (auth.error !== null) return { error: auth.error };
  const { supabase, user } = auth;

  const now = new Date();
  const yearStart = `${now.getFullYear()}-01-01`;
  const { data: snapshots, error } = await supabase
    .from("reserve_snapshots")
    .select("estimated_income_tax, created_at")
    .eq("user_id", user.id)
    .gte("created_at", yearStart)
    .order("created_at", { ascending: false })
    .limit(400);
  if (error) return { error: "Prognose kon niet worden geladen." };

  const trend = computeIbTrend(snapshots ?? [], now);
  if (!trend) return { error: null, data: null };

  const summary = await getTaxPaymentsSummary(now.getFullYear());
  const va = summary.data?.vaAdvies
    ? {
        status: summary.data.vaAdvies.status,
        openstaand: summary.data.vaAdvies.openstaand,
        maandbedrag: summary.data.vaAdvies.maandbedrag,
        materieel: summary.data.vaAdvies.materieel,
      }
    : null;

  return { error: null, data: { trend, va } };
}
