/**
 * IB-jaarprognose met maanddelta.
 *
 * reserve_snapshots legt bij elke herberekening de geprojecteerde jaarheffing
 * (IB ná kortingen + Zvw) vast. De copiloot vergelijkt de nieuwste snapshot
 * met de laatste snapshot van vóór deze maand: "je verwachte aanslag steeg
 * deze maand met €X". Puur; tijd komt als input binnen.
 */

import { roundMoney } from "@/lib/logic/invoice-calculations";

export interface IbSnapshot {
  estimated_income_tax: number | string;
  created_at: string;
}

export interface IbTrend {
  /** Huidige verwachte jaarheffing (IB + Zvw). */
  current: number;
  /** Stand aan het eind van vorige maand (null zonder historie). */
  previousMonth: number | null;
  /** current − previousMonth (null zonder historie). */
  delta: number | null;
  direction: "up" | "down" | "flat" | "unknown";
  /** Moment van de nieuwste snapshot. */
  asOf: string;
}

/** Verschillen onder dit bedrag tonen we als "gelijk" — ruis, geen signaal. */
export const IB_TREND_NOISE = 25;

export function computeIbTrend(snapshots: IbSnapshot[], now: Date = new Date()): IbTrend | null {
  if (snapshots.length === 0) return null;
  const sorted = [...snapshots].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const latest = sorted[sorted.length - 1];
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const yearStart = new Date(Date.UTC(now.getUTCFullYear(), 0, 1)).toISOString();

  // Alleen dit belastingjaar vergelijken: een januari-snapshot naast de
  // december-stand van vorig jaar zegt niets.
  const before = sorted.filter((s) => s.created_at < monthStart && s.created_at >= yearStart);
  const previous = before.length > 0 ? before[before.length - 1] : null;

  const current = roundMoney(Number(latest.estimated_income_tax) || 0);
  const previousMonth = previous ? roundMoney(Number(previous.estimated_income_tax) || 0) : null;
  const delta = previousMonth === null ? null : roundMoney(current - previousMonth);
  const direction =
    delta === null ? "unknown" : Math.abs(delta) < IB_TREND_NOISE ? "flat" : delta > 0 ? "up" : "down";

  return { current, previousMonth, delta, direction, asOf: latest.created_at };
}
