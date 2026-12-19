/**
 * Moneybird API v2-client (Copiloot).
 *
 * - OAuth2 authorization-code flow + refresh-token-rotatie.
 * - Rate limit: Moneybird staat 150 verzoeken per 5 minuten per administratie
 *   toe. De client houdt per run een budget bij, leest de RateLimit-headers en
 *   gooit bij 429 een MoneybirdRateLimitError. De sync stopt dan netjes en
 *   hervat bij de volgende run via de opgeslagen cursors — er is geen gedeelde
 *   DB-teller nodig (lib/rate-limit.ts ruimt rijen buiten zijn eigen venster op
 *   en is daardoor ongeschikt voor een 5-minutenbudget).
 * - Native fetch, net als lib/banking/tink.ts.
 */

import type {
  MoneybirdAdministration,
  MoneybirdContact,
  MoneybirdFinancialMutation,
  MoneybirdPurchaseDocument,
  MoneybirdSalesInvoice,
  MoneybirdSyncEntry,
  MoneybirdTaxRate,
  MoneybirdTokenResponse,
  MoneybirdWebhook,
} from "./types";

export const MONEYBIRD_OAUTH_BASE = "https://moneybird.com/oauth";
export const MONEYBIRD_API_BASE = "https://moneybird.com/api/v2";

/** Minimaal benodigde scopes: lezen van facturen, documenten, bank en instellingen. */
export const MONEYBIRD_SCOPES = ["sales_invoices", "documents", "bank", "settings"] as const;

/** Moneybird: max. 100 ids per synchronization-POST. */
export const SYNC_BATCH_SIZE = 100;

/** We houden marge onder de 150/5 min zodat handmatige acties blijven werken. */
export const DEFAULT_REQUEST_BUDGET = 120;

export class MoneybirdApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "MoneybirdApiError";
  }
}

export class MoneybirdRateLimitError extends MoneybirdApiError {
  constructor(public readonly retryAfterSeconds: number) {
    super(`Moneybird rate limit bereikt — opnieuw over ${retryAfterSeconds}s`, 429);
    this.name = "MoneybirdRateLimitError";
  }
}

export class MoneybirdAuthError extends MoneybirdApiError {
  constructor(message = "Moneybird-toegang verlopen of ingetrokken") {
    super(message, 401);
    this.name = "MoneybirdAuthError";
  }
}

export interface MoneybirdOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function getMoneybirdOAuthConfig(): MoneybirdOAuthConfig {
  const clientId = process.env.MONEYBIRD_CLIENT_ID;
  const clientSecret = process.env.MONEYBIRD_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("Moneybird-koppeling niet geconfigureerd (MONEYBIRD_CLIENT_ID/MONEYBIRD_CLIENT_SECRET).");
  }
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://vat100.nl";
  return {
    clientId,
    clientSecret,
    redirectUri: `${appUrl.replace(/\/$/, "")}/api/integrations/moneybird/callback`,
  };
}

export function buildAuthorizeUrl(config: MoneybirdOAuthConfig, state: string): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: MONEYBIRD_SCOPES.join(" "),
    state,
  });
  return `${MONEYBIRD_OAUTH_BASE}/authorize?${params.toString()}`;
}

async function tokenRequest(body: Record<string, string>): Promise<MoneybirdTokenResponse> {
  const response = await fetch(`${MONEYBIRD_OAUTH_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  if (response.status === 400 || response.status === 401) {
    throw new MoneybirdAuthError("Moneybird weigerde de autorisatie — verbind opnieuw.");
  }
  if (!response.ok) {
    throw new MoneybirdApiError(`Moneybird token-fout (${response.status})`, response.status);
  }
  return response.json();
}

export function exchangeAuthorizationCode(config: MoneybirdOAuthConfig, code: string) {
  return tokenRequest({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
    grant_type: "authorization_code",
    code,
  });
}

export function refreshAccessToken(config: MoneybirdOAuthConfig, refreshToken: string) {
  return tokenRequest({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
}

/** Vervaltijd uit een tokenresponse (Moneybird-tokens hebben niet altijd expires_in). */
export function tokenExpiresAt(token: MoneybirdTokenResponse, now = Date.now()): string | null {
  if (!token.expires_in) return null;
  const issuedAt = token.created_at ? token.created_at * 1000 : now;
  return new Date(issuedAt + token.expires_in * 1000).toISOString();
}

export class MoneybirdClient {
  private remainingBudget: number;

  constructor(
    private readonly accessToken: string,
    private readonly administrationId?: string,
    budget: number = DEFAULT_REQUEST_BUDGET,
  ) {
    this.remainingBudget = budget;
  }

  /** Aantal verzoeken dat deze run nog mag doen. */
  get budget(): number {
    return this.remainingBudget;
  }

  private adminPath(path: string): string {
    if (!this.administrationId) throw new Error("Geen Moneybird-administratie gekozen.");
    return `/${this.administrationId}${path}`;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (this.remainingBudget <= 0) {
      throw new MoneybirdRateLimitError(300);
    }
    this.remainingBudget--;

    const response = await fetch(`${MONEYBIRD_API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(init.headers as Record<string, string> | undefined),
      },
    });

    const remainingHeader = response.headers.get("RateLimit-Remaining");
    if (remainingHeader !== null) {
      const remaining = Number(remainingHeader);
      if (Number.isFinite(remaining)) {
        this.remainingBudget = Math.min(this.remainingBudget, Math.max(0, remaining - 10));
      }
    }

    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("Retry-After")) || 300;
      this.remainingBudget = 0;
      throw new MoneybirdRateLimitError(retryAfter);
    }
    if (response.status === 401) throw new MoneybirdAuthError();
    if (!response.ok) {
      throw new MoneybirdApiError(`Moneybird API-fout ${response.status} op ${path.split("?")[0]}`, response.status);
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  getAdministrations() {
    return this.request<MoneybirdAdministration[]>("/administrations.json");
  }

  getTaxRates() {
    return this.request<MoneybirdTaxRate[]>(this.adminPath("/tax_rates.json"));
  }

  /** id+version-lijst voor delta-sync. filter bv. "period:this_year". */
  listSyncEntries(entity: SyncEntity, filter?: string) {
    const qs = filter ? `?filter=${encodeURIComponent(filter)}` : "";
    return this.request<MoneybirdSyncEntry[]>(this.adminPath(`/${entity}/synchronization.json${qs}`));
  }

  /** Volledige objecten voor max. 100 ids. */
  fetchByIds<T extends SyncEntityMap[SyncEntity]>(entity: SyncEntity, ids: string[]) {
    return this.request<T[]>(this.adminPath(`/${entity}/synchronization.json`), {
      method: "POST",
      body: JSON.stringify({ ids }),
    });
  }

  createWebhook(url: string, events: string[]) {
    return this.request<MoneybirdWebhook>(this.adminPath("/webhooks.json"), {
      method: "POST",
      body: JSON.stringify({ url, events }),
    });
  }

  deleteWebhook(webhookId: string) {
    return this.request<void>(this.adminPath(`/webhooks/${webhookId}.json`), { method: "DELETE" });
  }
}

export interface SyncEntityMap {
  contacts: MoneybirdContact;
  sales_invoices: MoneybirdSalesInvoice;
  "documents/purchase_invoices": MoneybirdPurchaseDocument;
  "documents/receipts": MoneybirdPurchaseDocument;
  financial_mutations: MoneybirdFinancialMutation;
}

export type SyncEntity = keyof SyncEntityMap;

/** Webhook-events die een gerichte delta-sync waard zijn. */
export const MONEYBIRD_WEBHOOK_EVENTS = [
  "sales_invoice_state_changed_to_open",
  "sales_invoice_state_changed_to_paid",
  "sales_invoice_state_changed_to_late",
  "sales_invoice_destroyed",
  "document_saved",
  "document_destroyed",
  "contact_changed",
] as const;
