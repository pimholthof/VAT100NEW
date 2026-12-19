import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  COPILOT_CREATE_ERROR,
  EXTERNAL_RECORD_ERROR,
  assertCanCreateRecords,
  assertNativeRecords,
  getBookkeepingMode,
} from "./bookkeeping-mode";

/** Minimale chainable query-mock: elke filter geeft zichzelf terug. */
function fakeSupabase(result: { profile?: { bookkeeping_mode: string } | null; externalRows?: Array<{ id: string }> }) {
  const calls: Array<[string, unknown[]]> = [];
  const builder = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "neq", "limit"]) {
      q[m] = (...args: unknown[]) => {
        calls.push([`${table}.${m}`, args]);
        if (m === "limit") return Promise.resolve({ data: result.externalRows ?? [] });
        return q;
      };
    }
    q.maybeSingle = () => Promise.resolve({ data: result.profile ?? null });
    return q;
  };
  return { client: { from: builder } as unknown as SupabaseClient, calls };
}

describe("bookkeeping mode guards", () => {
  it("defaults to native when the profile has no mode", async () => {
    expect(await getBookkeepingMode(fakeSupabase({ profile: null }).client, "u")).toBe("native");
  });

  it("blocks creating records in copilot mode only", async () => {
    expect(await assertCanCreateRecords(fakeSupabase({ profile: { bookkeeping_mode: "copilot" } }).client, "u")).toBe(
      COPILOT_CREATE_ERROR,
    );
    expect(await assertCanCreateRecords(fakeSupabase({ profile: { bookkeeping_mode: "native" } }).client, "u")).toBeNull();
  });

  it("blocks mutating Moneybird-sourced rows and checks only non-native sources", async () => {
    const blocked = fakeSupabase({ externalRows: [{ id: "x" }] });
    expect(await assertNativeRecords(blocked.client, "invoices", ["x"], "u")).toBe(EXTERNAL_RECORD_ERROR);
    expect(blocked.calls).toContainEqual(["invoices.neq", ["source", "native"]]);
    expect(blocked.calls).toContainEqual(["invoices.eq", ["user_id", "u"]]);

    expect(await assertNativeRecords(fakeSupabase({ externalRows: [] }).client, "receipts", ["y"], "u")).toBeNull();
    expect(await assertNativeRecords(fakeSupabase({}).client, "receipts", [], "u")).toBeNull();
  });
});
