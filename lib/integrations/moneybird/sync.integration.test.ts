/**
 * Integratietest: de volledige Moneybird-sync tegen een gemockte Moneybird-API
 * en een in-memory Supabase. Dekt tokens, delta-diff, upserts in de native
 * tabellen, factuurregels, "zojuist betaald"-detectie, archivering en hervatten
 * na een rate limit.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomBytes } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { encryptToken } from "./crypto";
import { syncMoneybirdConnection } from "./sync";

// ─── In-memory Supabase (alleen wat de sync gebruikt) ───

type Row = Record<string, unknown>;
type Filter = (r: Row) => boolean;

function createFakeSupabase(initial: Record<string, Row[]>) {
  const db: Record<string, Row[]> = {};
  for (const [t, rows] of Object.entries(initial)) db[t] = rows.map((r) => ({ ...r }));
  let idSeq = 0;
  const table = (t: string) => (db[t] ??= []);

  function query(t: string) {
    const filters: Filter[] = [];
    let op: "select" | "update" | "delete" | "upsert" | "insert" = "select";
    let payload: Row | Row[] | null = null;
    let onConflict: string[] = [];
    let limitN: number | null = null;
    let returning = false;

    const run = (): Row[] => {
      const rows = table(t);
      if (op === "upsert" || op === "insert") {
        const incoming = (Array.isArray(payload) ? payload : [payload]) as Row[];
        const out: Row[] = [];
        for (const r of incoming) {
          const existing =
            op === "upsert" && onConflict.length > 0
              ? rows.find((e) => onConflict.every((k) => e[k] === r[k]))
              : undefined;
          if (existing) {
            Object.assign(existing, r);
            out.push(existing);
          } else {
            const row = { id: `${t}-${++idSeq}`, ...r };
            rows.push(row);
            out.push(row);
          }
        }
        return out;
      }
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      if (op === "update") matched.forEach((r) => Object.assign(r, payload));
      if (op === "delete") db[t] = rows.filter((r) => !matched.includes(r));
      return limitN === null ? matched : matched.slice(0, limitN);
    };

    const result = () => ({ data: op === "select" || returning ? run() : (run(), null), error: null });

    const q = {
      select() {
        if (op !== "select") returning = true;
        return q;
      },
      eq(k: string, v: unknown) { filters.push((r) => r[k] === v); return q; },
      neq(k: string, v: unknown) { filters.push((r) => r[k] !== v); return q; },
      in(k: string, vs: unknown[]) { filters.push((r) => vs.includes(r[k])); return q; },
      is(k: string, v: unknown) { filters.push((r) => (r[k] ?? null) === v); return q; },
      not(k: string, _op: string, v: unknown) { filters.push((r) => (r[k] ?? null) !== v); return q; },
      limit(n: number) { limitN = n; return q; },
      update(p: Row) { op = "update"; payload = p; return q; },
      delete() { op = "delete"; return q; },
      insert(p: Row | Row[]) { op = "insert"; payload = p; return q; },
      upsert(p: Row | Row[], opts?: { onConflict?: string }) {
        op = "upsert"; payload = p; onConflict = opts?.onConflict?.split(",") ?? []; return q;
      },
      single() { const r = result(); return Promise.resolve({ data: (r.data as Row[])[0] ?? null, error: (r.data as Row[])[0] ? null : { message: "not found" } }); },
      maybeSingle() { const r = result(); return Promise.resolve({ data: (r.data as Row[])[0] ?? null, error: null }); },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        return Promise.resolve(result()).then(resolve, reject);
      },
    };
    return q;
  }

  return { client: { from: query } as unknown as SupabaseClient, db };
}

// ─── Gemockte Moneybird-API ───

const ADMIN = "123";
const contact = { id: "c1", company_name: "Studio Noord", firstname: null, lastname: null, email: null, address1: null, city: null, zipcode: null, country: "NL", chamber_of_commerce: null, tax_number: "NL1B01" };

function salesInvoice(id: string, state: string, version: number) {
  return {
    id, contact_id: "c1", contact, invoice_id: `2026-${id}`, state, version,
    invoice_date: "2026-11-03", due_date: "2026-12-03", paid_at: null, prices_are_incl_tax: false,
    total_price_excl_tax: "1000.0", total_price_excl_tax_with_discount: "1000.0", total_price_incl_tax: "1210.0",
    details: [{ id: `d${id}`, description: "Werk", amount: "1", price: "1000.0", tax_rate_id: "t21", total_price_excl_tax_with_discount: "1000.0" }],
  };
}

interface ApiState {
  contacts: Row[];
  sales_invoices: Row[];
  rateLimitAfter: number | null;
  calls: number;
}

function installFetch(api: ApiState) {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    api.calls++;
    if (api.rateLimitAfter !== null && api.calls > api.rateLimitAfter) {
      return json({ error: "rate limited" }, 429, { "Retry-After": "60" });
    }
    const url = new URL(String(input));
    const path = url.pathname.replace(`/api/v2/${ADMIN}`, "");
    const byIds = (list: Row[]) => {
      const ids: string[] = JSON.parse(String(init?.body ?? "{}")).ids ?? [];
      return json(list.filter((x) => ids.includes(String(x.id))));
    };
    const versions = (list: Row[]) => json(list.map((x) => ({ id: x.id, version: x.version })));

    if (path === "/tax_rates.json") return json([{ id: "t21", name: "21% btw", percentage: "21.0", tax_rate_type: "sales_invoice" }]);
    for (const [entity, list] of [["contacts", api.contacts], ["sales_invoices", api.sales_invoices]] as const) {
      if (path === `/${entity}/synchronization.json`) return init?.method === "POST" ? byIds(list) : versions(list);
    }
    if (path.endsWith("/synchronization.json")) return json([]); // documenten, mutaties: leeg
    return json({ error: `unmocked ${path}` }, 404);
  });
}

// ─── Tests ───

describe("syncMoneybirdConnection (integratie)", () => {
  const key = randomBytes(32).toString("base64");
  let api: ApiState;
  let fetchSpy: ReturnType<typeof installFetch>;

  beforeEach(() => {
    vi.stubEnv("INTEGRATION_TOKEN_KEY", key);
    api = {
      contacts: [{ ...contact, version: 1 }],
      sales_invoices: [salesInvoice("1", "open", 1), salesInvoice("2", "draft", 1)],
      rateLimitAfter: null,
      calls: 0,
    };
    fetchSpy = installFetch(api);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  function setup() {
    return createFakeSupabase({
      moneybird_connections: [{ id: "conn", user_id: "u1", administration_id: ADMIN, status: "active", sync_state: {}, bank_connection_id: null }],
      moneybird_credentials: [{ connection_id: "conn", access_token_encrypted: encryptToken("tok", key), refresh_token_encrypted: null, token_expires_at: null }],
      invoices: [{ id: "native-1", user_id: "u1", source: "native", external_id: null, invoice_number: "2026-1", status: "sent" }],
    });
  }

  it("imports contacts and fiscally relevant invoices into native tables, then detects payment", async () => {
    const { client, db } = setup();

    const first = await syncMoneybirdConnection(client, "conn");
    expect(first.firstSync).toBe(true);
    expect(first.partial).toBe(false);

    const clients = db.clients.filter((c) => c.source === "moneybird");
    expect(clients).toHaveLength(1);
    expect(clients[0]).toMatchObject({ external_id: "c1", name: "Studio Noord" });

    const mbInvoices = db.invoices.filter((i) => i.source === "moneybird");
    expect(mbInvoices).toHaveLength(1); // concept (draft) overgeslagen
    expect(mbInvoices[0]).toMatchObject({ external_id: "1", status: "sent", subtotal_ex_vat: 1000, vat_amount: 210, client_id: clients[0].id });
    // Botsing met native factuurnummer "2026-1" → geprefixt.
    expect(mbInvoices[0].invoice_number).toBe("MB-2026-1");
    expect(db.invoice_lines.filter((l) => l.invoice_id === mbInvoices[0].id)).toHaveLength(1);

    const conn = db.moneybird_connections[0];
    expect(conn.status).toBe("active");
    expect((conn.sync_state as { initial_sync_completed_at?: string }).initial_sync_completed_at).toBeTruthy();

    // Factuur 1 wordt betaald in Moneybird → tweede sync detecteert het.
    api.sales_invoices[0] = salesInvoice("1", "paid", 2);
    const second = await syncMoneybirdConnection(client, "conn");
    expect(second.firstSync).toBe(false);
    expect(second.newlyPaidInvoiceIds).toEqual([mbInvoices[0].id]);
    expect(db.invoices.find((i) => i.external_id === "1")?.status).toBe("paid");
    expect(second.upserted["sales_invoices"]).toBe(1);
    expect(second.upserted["contacts"]).toBeUndefined(); // ongewijzigd → niet opnieuw opgehaald

    // Native factuur nooit aangeraakt.
    expect(db.invoices.find((i) => i.id === "native-1")).toMatchObject({ status: "sent", invoice_number: "2026-1" });
  });

  it("archives invoices that disappear from Moneybird", async () => {
    const { client, db } = setup();
    await syncMoneybirdConnection(client, "conn");
    api.sales_invoices = api.sales_invoices.filter((i) => i.id !== "1");
    const summary = await syncMoneybirdConnection(client, "conn");
    expect(summary.archived["sales_invoices"]).toBe(1);
    expect(db.invoices.find((i) => i.external_id === "1")?.archived_at).toBeTruthy();
  });

  it("stops cleanly on a rate limit and resumes where it left off", async () => {
    const { client, db } = setup();
    api.rateLimitAfter = 3; // tax_rates, contacts-lijst, contacts-batch → dan 429
    const partial = await syncMoneybirdConnection(client, "conn");
    expect(partial.partial).toBe(true);
    expect(db.clients.filter((c) => c.source === "moneybird")).toHaveLength(1);
    expect(db.invoices.filter((i) => i.source === "moneybird")).toHaveLength(0);

    api.rateLimitAfter = null;
    const resumed = await syncMoneybirdConnection(client, "conn");
    expect(resumed.partial).toBe(false);
    expect(resumed.upserted["contacts"]).toBeUndefined(); // al verwerkt vóór de 429
    expect(db.invoices.filter((i) => i.source === "moneybird")).toHaveLength(1);
  });

  it("marks the connection expired when Moneybird rejects the token", async () => {
    fetchSpy.mockImplementation(async () => new Response("{}", { status: 401 }));
    const { client, db } = setup();
    await expect(syncMoneybirdConnection(client, "conn")).rejects.toThrow(/verlopen|ingetrokken/);
    expect(db.moneybird_connections[0].status).toBe("expired");
  });
});
