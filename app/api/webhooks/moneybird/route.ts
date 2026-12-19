import { NextRequest, NextResponse, after } from "next/server";
import { timingSafeEqual } from "crypto";
import * as Sentry from "@sentry/nextjs";
import { isRateLimited } from "@/lib/rate-limit";
import { createServiceClient } from "@/lib/supabase/service";
import { syncMoneybirdConnection } from "@/lib/integrations/moneybird/sync";
import { notifyMoneybirdReconnect, processMoneybirdSync } from "@/lib/integrations/moneybird/post-sync";
import { MoneybirdAuthError } from "@/lib/integrations/moneybird/client";
import type { MoneybirdWebhookPayload } from "@/lib/integrations/moneybird/types";

/**
 * Moneybird-webhook (Copiloot).
 *
 * Moneybird POST bij elke relevante wijziging (bv. factuur betaald). We
 * verifiëren het per-koppeling webhook-token, antwoorden direct 200 en doen de
 * gerichte delta-sync + reserveringsadvies ná het antwoord (after()).
 *
 * De payload zelf wordt niet vertrouwd als bron van data: we halen de actuele
 * staat altijd op via de API (net als de Mollie-webhook).
 */

/** Klein budget: een webhook-sync haalt alleen wijzigingen op. */
const WEBHOOK_SYNC_BUDGET = 40;

function tokensMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function POST(request: NextRequest) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (await isRateLimited(`webhook-moneybird:${ip}`, 120, 60_000)) {
    return NextResponse.json({ error: "Te veel verzoeken" }, { status: 429 });
  }

  let payload: MoneybirdWebhookPayload;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Ongeldige payload" }, { status: 400 });
  }

  // Moneybird stuurt bij het registreren een test-ping zonder entiteit.
  if (!payload?.administration_id || !payload.webhook_token) {
    return NextResponse.json({ ok: true });
  }

  const supabase = createServiceClient();
  const { data: connection } = await supabase
    .from("moneybird_connections")
    .select("id, user_id, status, moneybird_credentials(webhook_token)")
    .eq("administration_id", String(payload.administration_id))
    .in("status", ["active", "error"])
    .maybeSingle();

  const creds = connection?.moneybird_credentials as { webhook_token: string | null } | Array<{ webhook_token: string | null }> | null | undefined;
  const storedToken = Array.isArray(creds) ? creds[0]?.webhook_token : creds?.webhook_token;

  if (!connection || !storedToken || !tokensMatch(storedToken, String(payload.webhook_token))) {
    // Geen details lekken; 200 voorkomt dat Moneybird eindeloos blijft retryen
    // voor een koppeling die niet (meer) bestaat.
    return NextResponse.json({ ok: true });
  }

  after(async () => {
    try {
      const summary = await syncMoneybirdConnection(supabase, connection.id, { budget: WEBHOOK_SYNC_BUDGET });
      await processMoneybirdSync(supabase, connection.user_id, summary);
    } catch (err) {
      if (err instanceof MoneybirdAuthError) {
        await notifyMoneybirdReconnect(supabase, connection.user_id);
      }
      Sentry.captureException(err, {
        tags: { area: "webhook.moneybird", action: payload.action },
        extra: { connectionId: connection.id },
      });
    }
  });

  return NextResponse.json({ ok: true });
}
