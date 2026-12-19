import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { verifyCronSecret } from "@/lib/auth/verify-cron-secret";
import { isRateLimited } from "@/lib/rate-limit";
import { createServiceClient } from "@/lib/supabase/service";
import { getErrorMessage } from "@/lib/utils/errors";
import { alertCronFailure } from "@/lib/monitoring/cron-alerts";
import { withCronLock } from "@/lib/cron/lock";
import { syncMoneybirdConnection } from "@/lib/integrations/moneybird/sync";
import { notifyMoneybirdReconnect, processMoneybirdSync } from "@/lib/integrations/moneybird/post-sync";
import { MoneybirdAuthError } from "@/lib/integrations/moneybird/client";

/**
 * Cron: Moneybird-sync (Copiloot) — elke 2 uur.
 *
 * FASE 1 — Sync: delta-sync per koppeling (hervatbaar bij rate limit).
 * FASE 2 — Copiloot: reserves herberekenen + reserveringsadvies.
 *
 * Webhooks zorgen voor near-realtime updates; deze cron is het vangnet.
 */
export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Defense in depth tegen een gelekt cron-secret. 12 runs/dag; 10/uur is ruim.
  if (await isRateLimited("cron:sync-moneybird", 10, 60 * 60 * 1000)) {
    return NextResponse.json({ error: "Rate limited" }, { status: 429 });
  }

  const locked = await withCronLock("sync-moneybird", async () => {
    const supabase = createServiceClient();
    const errors: { connectionId: string; error: string }[] = [];
    let synced = 0;
    let partial = 0;
    let advice = 0;

    try {
      const { data: connections, error } = await supabase
        .from("moneybird_connections")
        .select("id, user_id")
        .in("status", ["active", "error"])
        .not("administration_id", "is", null);

      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      if (!connections || connections.length === 0) {
        return NextResponse.json({ synced: 0, errors: [] });
      }

      for (const connection of connections) {
        try {
          const summary = await syncMoneybirdConnection(supabase, connection.id);
          synced++;
          if (summary.partial) partial++;
          const result = await processMoneybirdSync(supabase, connection.user_id, summary);
          advice += result.adviceCreated;
        } catch (err) {
          if (err instanceof MoneybirdAuthError) {
            await notifyMoneybirdReconnect(supabase, connection.user_id);
          }
          errors.push({ connectionId: connection.id, error: getErrorMessage(err) });
          Sentry.captureException(err, {
            tags: { area: "cron.moneybird_sync", connectionId: connection.id },
            extra: { userId: connection.user_id },
          });
        }
      }

      await supabase.from("system_events").insert({
        event_type: "cron.moneybird_sync",
        payload: { connections: connections.length, synced, partial, advice_created: advice, errors: errors.length },
      });

      return NextResponse.json({ synced, partial, advice, connections: connections.length, errors });
    } catch (e: unknown) {
      await alertCronFailure("sync-moneybird", e, { synced, partial });
      return NextResponse.json({ error: getErrorMessage(e) }, { status: 500 });
    }
  }, 15);

  if (locked === null) {
    return NextResponse.json({ status: "skipped", reason: "Job is al actief" });
  }
  return locked;
}
