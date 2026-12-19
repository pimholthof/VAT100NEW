/**
 * Moneybird-sync (Copiloot).
 *
 * Strategie: per entiteit de id+version-lijst ophalen (/synchronization),
 * vergelijken met de opgeslagen versies in moneybird_connections.sync_state,
 * en alleen gewijzigde objecten (max. 100 per verzoek) ophalen en upserten in
 * de bestaande VAT100-tabellen. Verdwenen ids worden gearchiveerd.
 *
 * Hervatbaar: versies worden per verwerkte batch bijgewerkt. Raakt het
 * verzoekbudget op (150/5 min), dan stopt de run en pakt de volgende run het
 * restant op. Draait met de service-role (cron, webhook, OAuth-callback).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  MoneybirdAuthError,
  MoneybirdClient,
  MoneybirdRateLimitError,
  SYNC_BATCH_SIZE,
  getMoneybirdOAuthConfig,
  refreshAccessToken,
  tokenExpiresAt,
  type SyncEntity,
} from "./client";
import { decryptToken, encryptToken } from "./crypto";
import {
  MONEYBIRD_SOURCE,
  buildTaxRateLookup,
  mapContactToClient,
  mapFinancialMutation,
  mapPurchaseDocument,
  mapSalesInvoice,
  type TaxRateLookup,
} from "./mapping";
import type {
  MoneybirdContact,
  MoneybirdFinancialMutation,
  MoneybirdPurchaseDocument,
  MoneybirdSalesInvoice,
} from "./types";

type VersionMap = Record<string, number>;

export interface MoneybirdSyncState {
  versions?: Partial<Record<SyncEntity, VersionMap>>;
  /** Eerste volledige sync afgerond? (voor de "magic moment"-melding) */
  initial_sync_completed_at?: string;
}

export interface SyncSummary {
  upserted: Record<string, number>;
  archived: Record<string, number>;
  /** Facturen die in deze run naar 'paid' gingen → reserveringsadvies. */
  newlyPaidInvoiceIds: string[];
  warnings: string[];
  /** true als de run stopte op het verzoekbudget; de rest volgt later. */
  partial: boolean;
  firstSync: boolean;
}

interface ConnectionRow {
  id: string;
  user_id: string;
  administration_id: string | null;
  status: string;
  sync_state: MoneybirdSyncState | null;
  bank_connection_id: string | null;
}

interface CredentialRow {
  access_token_encrypted: string;
  refresh_token_encrypted: string | null;
  token_expires_at: string | null;
}

/** Periode-filter: huidig + vorig boekjaar (nodig voor IB-prognose en suppletie). */
export function syncPeriodFilter(now = new Date()): string {
  const year = now.getUTCFullYear();
  return `period:${year - 1}0101..${year}1231`;
}

/** Bepaal welke ids opgehaald (nieuw/gewijzigd) en gearchiveerd (weg) moeten worden. */
export function diffVersions(
  remote: Array<{ id: string; version: number }>,
  local: VersionMap,
): { changed: string[]; removed: string[] } {
  const remoteIds = new Set<string>();
  const changed: string[] = [];
  for (const entry of remote) {
    const id = String(entry.id);
    remoteIds.add(id);
    if (local[id] !== entry.version) changed.push(id);
  }
  const removed = Object.keys(local).filter((id) => !remoteIds.has(id));
  return { changed, removed };
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Geldig access-token ophalen; ververst als het (bijna) verlopen is. */
async function getAccessToken(supabase: SupabaseClient, connectionId: string): Promise<string> {
  const { data, error } = await supabase
    .from("moneybird_credentials")
    .select("access_token_encrypted, refresh_token_encrypted, token_expires_at")
    .eq("connection_id", connectionId)
    .single<CredentialRow>();
  if (error || !data) throw new MoneybirdAuthError("Geen Moneybird-credentials gevonden.");

  const expiresAt = data.token_expires_at ? new Date(data.token_expires_at).getTime() : null;
  const needsRefresh = expiresAt !== null && expiresAt - Date.now() < 5 * 60_000;
  if (!needsRefresh) return decryptToken(data.access_token_encrypted);

  if (!data.refresh_token_encrypted) throw new MoneybirdAuthError();
  const token = await refreshAccessToken(getMoneybirdOAuthConfig(), decryptToken(data.refresh_token_encrypted));
  await supabase
    .from("moneybird_credentials")
    .update({
      access_token_encrypted: encryptToken(token.access_token),
      refresh_token_encrypted: token.refresh_token
        ? encryptToken(token.refresh_token)
        : data.refresh_token_encrypted,
      token_expires_at: tokenExpiresAt(token),
      updated_at: new Date().toISOString(),
    })
    .eq("connection_id", connectionId);
  return token.access_token;
}

export async function syncMoneybirdConnection(
  supabase: SupabaseClient,
  connectionId: string,
  options: { budget?: number } = {},
): Promise<SyncSummary> {
  const { data: connection, error } = await supabase
    .from("moneybird_connections")
    .select("id, user_id, administration_id, status, sync_state, bank_connection_id")
    .eq("id", connectionId)
    .single<ConnectionRow>();
  if (error || !connection) throw new Error("Moneybird-koppeling niet gevonden.");
  if (!connection.administration_id) throw new Error("Geen Moneybird-administratie gekozen.");

  const userId = connection.user_id;
  const state: MoneybirdSyncState = connection.sync_state ?? {};
  const versions: Partial<Record<SyncEntity, VersionMap>> = { ...(state.versions ?? {}) };
  const firstSync = !state.initial_sync_completed_at;

  const summary: SyncSummary = {
    upserted: {},
    archived: {},
    newlyPaidInvoiceIds: [],
    warnings: [],
    partial: false,
    firstSync,
  };

  const persistState = async (extra: Record<string, unknown> = {}) => {
    const nextState: MoneybirdSyncState = { ...state, versions };
    await supabase
      .from("moneybird_connections")
      .update({ sync_state: nextState, updated_at: new Date().toISOString(), ...extra })
      .eq("id", connectionId);
  };

  try {
    const accessToken = await getAccessToken(supabase, connectionId);
    const client = new MoneybirdClient(accessToken, connection.administration_id, options.budget);
    const taxRates = buildTaxRateLookup(await client.getTaxRates());
    const period = syncPeriodFilter();

    const ctx: EntityContext = { supabase, client, userId, taxRates, versions, summary };

    await syncEntity(ctx, "contacts", undefined, upsertContacts);
    await syncEntity(ctx, "sales_invoices", period, upsertSalesInvoices);
    await syncEntity(ctx, "documents/purchase_invoices", period, (c, items) =>
      upsertPurchaseDocuments(c, items, "purchase_invoice"),
    );
    await syncEntity(ctx, "documents/receipts", period, (c, items) => upsertPurchaseDocuments(c, items, "receipt"));

    // Bankmutaties alleen als Moneybird de saldobron is (geen actieve Tink-koppeling).
    if (connection.bank_connection_id) {
      const bankConnectionId = connection.bank_connection_id;
      await syncEntity(ctx, "financial_mutations", period, (c, items) =>
        upsertFinancialMutations(c, items as MoneybirdFinancialMutation[], bankConnectionId),
      );
    }

    if (firstSync) state.initial_sync_completed_at = new Date().toISOString();
    await persistState({ status: "active", last_synced_at: new Date().toISOString(), last_error: null });
  } catch (err) {
    if (err instanceof MoneybirdRateLimitError) {
      summary.partial = true;
      await persistState({ last_synced_at: new Date().toISOString() });
      return summary;
    }
    if (err instanceof MoneybirdAuthError) {
      await persistState({ status: "expired", last_error: err.message });
      throw err;
    }
    await persistState({ status: "error", last_error: err instanceof Error ? err.message : String(err) });
    throw err;
  }

  return summary;
}

// ─── Entiteit-sync ───

interface EntityContext {
  supabase: SupabaseClient;
  client: MoneybirdClient;
  userId: string;
  taxRates: TaxRateLookup;
  versions: Partial<Record<SyncEntity, VersionMap>>;
  summary: SyncSummary;
}

type Upserter = (ctx: EntityContext, items: unknown[]) => Promise<number>;

async function syncEntity(ctx: EntityContext, entity: SyncEntity, filter: string | undefined, upsert: Upserter) {
  const local: VersionMap = { ...(ctx.versions[entity] ?? {}) };
  const remote = await ctx.client.listSyncEntries(entity, filter);
  const { changed, removed } = diffVersions(remote, local);
  const remoteVersion = new Map(remote.map((r) => [String(r.id), r.version]));

  for (const ids of chunk(changed, SYNC_BATCH_SIZE)) {
    const items = await ctx.client.fetchByIds(entity, ids);
    const count = await upsert(ctx, items);
    ctx.summary.upserted[entity] = (ctx.summary.upserted[entity] ?? 0) + count;
    for (const id of ids) local[id] = remoteVersion.get(id) ?? 0;
    ctx.versions[entity] = local;
  }

  if (removed.length > 0) {
    const archived = await archiveRemoved(ctx, entity, removed);
    ctx.summary.archived[entity] = (ctx.summary.archived[entity] ?? 0) + archived;
    for (const id of removed) delete local[id];
  }
  ctx.versions[entity] = local;
}

async function archiveRemoved(ctx: EntityContext, entity: SyncEntity, ids: string[]): Promise<number> {
  const now = new Date().toISOString();
  const { supabase, userId } = ctx;
  const scoped = (table: string, externalIds: string[]) =>
    supabase
      .from(table)
      .update({ archived_at: now })
      .eq("user_id", userId)
      .eq("source", MONEYBIRD_SOURCE)
      .in("external_id", externalIds)
      .is("archived_at", null);

  switch (entity) {
    case "contacts":
      // Contacten niet archiveren zolang er facturen aan hangen; alleen markeren.
      await scoped("clients", ids);
      return ids.length;
    case "sales_invoices":
      await scoped("invoices", ids);
      return ids.length;
    case "documents/purchase_invoices":
      await scoped("receipts", ids.map((id) => `purchase_invoice:${id}`));
      return ids.length;
    case "documents/receipts":
      await scoped("receipts", ids.map((id) => `receipt:${id}`));
      return ids.length;
    case "financial_mutations":
      await supabase
        .from("bank_transactions")
        .delete()
        .eq("user_id", userId)
        .eq("source", MONEYBIRD_SOURCE)
        .in("external_id", ids.map((id) => `mb:${id}`));
      return ids.length;
  }
}

// ─── Upserters ───

async function upsertContacts(ctx: EntityContext, items: unknown[]): Promise<number> {
  const rows = (items as MoneybirdContact[]).map((c) => ({ ...mapContactToClient(c, ctx.userId), archived_at: null }));
  if (rows.length === 0) return 0;
  const { error } = await ctx.supabase.from("clients").upsert(rows, { onConflict: "user_id,source,external_id" });
  if (error) throw new Error(`Contacten opslaan mislukt: ${error.message}`);
  return rows.length;
}

/** Zorg dat elk contact van deze facturen als client bestaat; geeft externalId → clientId. */
async function ensureClients(ctx: EntityContext, invoices: MoneybirdSalesInvoice[]): Promise<Map<string, string>> {
  const contactIds = [...new Set(invoices.map((i) => String(i.contact_id)))];
  const lookup = async () => {
    const { data } = await ctx.supabase
      .from("clients")
      .select("id, external_id")
      .eq("user_id", ctx.userId)
      .eq("source", MONEYBIRD_SOURCE)
      .in("external_id", contactIds);
    return new Map((data ?? []).map((r: { id: string; external_id: string }) => [r.external_id, r.id]));
  };

  let map = await lookup();
  const missing = invoices.filter((i) => !map.has(String(i.contact_id)) && i.contact);
  if (missing.length > 0) {
    const unique = new Map(missing.map((i) => [String(i.contact_id), i.contact as MoneybirdContact]));
    await upsertContacts(ctx, [...unique.entries()].map(([id, contact]) => ({ ...contact, id })));
    map = await lookup();
  }
  return map;
}

async function upsertSalesInvoices(ctx: EntityContext, items: unknown[]): Promise<number> {
  const invoices = items as MoneybirdSalesInvoice[];
  const clientIds = await ensureClients(ctx, invoices);

  const mapped = invoices
    .map((inv) => {
      const clientId = clientIds.get(String(inv.contact_id));
      if (!clientId) {
        ctx.summary.warnings.push(`Factuur ${inv.invoice_id ?? inv.id}: relatie ontbreekt, overgeslagen.`);
        return null;
      }
      return mapSalesInvoice(inv, { userId: ctx.userId, clientId, taxRates: ctx.taxRates });
    })
    .filter((m): m is NonNullable<typeof m> => m !== null);

  for (const m of mapped) if (m.warning) ctx.summary.warnings.push(m.warning);
  if (mapped.length === 0) return 0;

  // Vorige status ophalen → detectie "zojuist betaald".
  const externalIds = mapped.map((m) => m.invoice.external_id);
  const { data: existing } = await ctx.supabase
    .from("invoices")
    .select("external_id, status")
    .eq("user_id", ctx.userId)
    .eq("source", MONEYBIRD_SOURCE)
    .in("external_id", externalIds);
  const previousStatus = new Map((existing ?? []).map((r: { external_id: string; status: string }) => [r.external_id, r.status]));

  // Factuurnummers zijn uniek per gebruiker: bij botsing met een native factuur prefixen.
  const numbers = mapped.map((m) => m.invoice.invoice_number);
  const { data: clashes } = await ctx.supabase
    .from("invoices")
    .select("invoice_number")
    .eq("user_id", ctx.userId)
    .eq("source", "native")
    .in("invoice_number", numbers);
  const taken = new Set((clashes ?? []).map((r: { invoice_number: string }) => r.invoice_number));
  for (const m of mapped) {
    if (taken.has(m.invoice.invoice_number)) m.invoice.invoice_number = `MB-${m.invoice.invoice_number}`;
  }

  const { data: saved, error } = await ctx.supabase
    .from("invoices")
    .upsert(
      mapped.map((m) => ({ ...m.invoice, archived_at: null })),
      { onConflict: "user_id,source,external_id" },
    )
    .select("id, external_id, status");
  if (error) throw new Error(`Facturen opslaan mislukt: ${error.message}`);

  const idByExternal = new Map((saved ?? []).map((r: { id: string; external_id: string }) => [r.external_id, r.id]));

  // Regels vervangen (per-regel btw-tarief → juiste rubriek 1a/1b/1e).
  const invoiceIds = [...idByExternal.values()];
  if (invoiceIds.length > 0) {
    await ctx.supabase.from("invoice_lines").delete().in("invoice_id", invoiceIds);
    const lineRows = mapped.flatMap((m) => {
      const invoiceId = idByExternal.get(m.invoice.external_id);
      return invoiceId ? m.lines.map((l) => ({ ...l, invoice_id: invoiceId })) : [];
    });
    if (lineRows.length > 0) {
      const { error: lineError } = await ctx.supabase.from("invoice_lines").insert(lineRows);
      if (lineError) throw new Error(`Factuurregels opslaan mislukt: ${lineError.message}`);
    }
  }

  for (const m of mapped) {
    const prev = previousStatus.get(m.invoice.external_id);
    const id = idByExternal.get(m.invoice.external_id);
    if (id && m.invoice.status === "paid" && prev !== "paid" && !m.invoice.is_credit_note) {
      ctx.summary.newlyPaidInvoiceIds.push(id);
    }
  }

  return mapped.length;
}

async function upsertPurchaseDocuments(
  ctx: EntityContext,
  items: unknown[],
  kind: "purchase_invoice" | "receipt",
): Promise<number> {
  const rows = (items as MoneybirdPurchaseDocument[])
    .map((doc) => mapPurchaseDocument(doc, { userId: ctx.userId, taxRates: ctx.taxRates, kind }))
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .map((r) => ({ ...r, archived_at: null }));
  if (rows.length === 0) return 0;
  const { error } = await ctx.supabase.from("receipts").upsert(rows, { onConflict: "user_id,source,external_id" });
  if (error) throw new Error(`Inkoopdocumenten opslaan mislukt: ${error.message}`);
  return rows.length;
}

async function upsertFinancialMutations(
  ctx: EntityContext,
  items: MoneybirdFinancialMutation[],
  bankConnectionId: string,
): Promise<number> {
  const rows = items.map((m) => mapFinancialMutation(m, { userId: ctx.userId, bankConnectionId }));
  if (rows.length === 0) return 0;
  const { error } = await ctx.supabase
    .from("bank_transactions")
    .upsert(rows, { onConflict: "bank_connection_id,external_id" });
  if (error) throw new Error(`Bankmutaties opslaan mislukt: ${error.message}`);
  return rows.length;
}
