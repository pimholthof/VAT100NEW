import { NextRequest, NextResponse, after } from "next/server";
import { timingSafeEqual } from "crypto";
import * as Sentry from "@sentry/nextjs";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import {
  MoneybirdClient,
  exchangeAuthorizationCode,
  getMoneybirdOAuthConfig,
  tokenExpiresAt,
} from "@/lib/integrations/moneybird/client";
import { encryptToken } from "@/lib/integrations/moneybird/crypto";
import { MONEYBIRD_STATE_COOKIE, activateAdministration } from "@/lib/integrations/moneybird/connect";
import { syncMoneybirdConnection } from "@/lib/integrations/moneybird/sync";
import { processMoneybirdSync } from "@/lib/integrations/moneybird/post-sync";

/**
 * OAuth-callback van Moneybird.
 *
 * 1. CSRF: state moet overeenkomen met de httpOnly-cookie én bij de ingelogde
 *    gebruiker horen.
 * 2. Code → tokens (versleuteld opgeslagen, service-role only).
 * 3. Eén administratie → direct activeren + backfill na het antwoord.
 *    Meerdere → gebruiker kiest in Instellingen.
 */

const SETTINGS_PATH = "/dashboard/settings";

function redirectTo(request: NextRequest, params: Record<string, string>) {
  const url = new URL(SETTINGS_PATH, request.nextUrl.origin);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.hash = "koppelingen";
  const response = NextResponse.redirect(url);
  response.cookies.delete({ name: MONEYBIRD_STATE_COOKIE, path: "/api/integrations/moneybird" });
  return response;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function GET(request: NextRequest) {
  const code = request.nextUrl.searchParams.get("code");
  const state = request.nextUrl.searchParams.get("state");
  const oauthError = request.nextUrl.searchParams.get("error");

  if (oauthError) return redirectTo(request, { moneybird: "geweigerd" });
  if (!code || !state) return redirectTo(request, { moneybird: "fout" });

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.redirect(new URL("/login", request.nextUrl.origin));

  const cookieValue = request.cookies.get(MONEYBIRD_STATE_COOKIE)?.value ?? "";
  if (!cookieValue || !safeEqual(cookieValue, `${user.id}.${state}`)) {
    return redirectTo(request, { moneybird: "verlopen" });
  }

  const service = createServiceClient();
  try {
    const token = await exchangeAuthorizationCode(getMoneybirdOAuthConfig(), code);

    // Koppeling (1 per gebruiker) aanmaken of vernieuwen.
    const { data: connection, error: connError } = await service
      .from("moneybird_connections")
      .upsert(
        { user_id: user.id, status: "pending", last_error: null, updated_at: new Date().toISOString() },
        { onConflict: "user_id" },
      )
      .select("id")
      .single();
    if (connError || !connection) throw new Error(connError?.message ?? "Koppeling opslaan mislukt");

    const { error: credError } = await service.from("moneybird_credentials").upsert(
      {
        connection_id: connection.id,
        access_token_encrypted: encryptToken(token.access_token),
        refresh_token_encrypted: token.refresh_token ? encryptToken(token.refresh_token) : null,
        token_expires_at: tokenExpiresAt(token),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "connection_id" },
    );
    if (credError) throw new Error(credError.message);

    const admins = await new MoneybirdClient(token.access_token, undefined, 2).getAdministrations();
    if (admins.length === 0) return redirectTo(request, { moneybird: "geen-administratie" });
    if (admins.length > 1) return redirectTo(request, { moneybird: "kies-administratie" });

    const admin = admins[0];
    await activateAdministration(service, {
      connectionId: connection.id,
      userId: user.id,
      administrationId: String(admin.id),
      administrationName: admin.name,
    });

    after(async () => {
      try {
        const summary = await syncMoneybirdConnection(service, connection.id);
        await processMoneybirdSync(service, user.id, summary);
      } catch (err) {
        Sentry.captureException(err, { tags: { area: "moneybird.initial_sync" } });
      }
    });

    return redirectTo(request, { moneybird: "gekoppeld" });
  } catch (err) {
    Sentry.captureException(err, { tags: { area: "moneybird.oauth_callback" }, extra: { userId: user.id } });
    return redirectTo(request, { moneybird: "fout" });
  }
}
