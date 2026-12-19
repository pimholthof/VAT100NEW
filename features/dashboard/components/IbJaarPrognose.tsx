"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { getIbForecast } from "@/features/copilot/actions";
import { formatCurrency } from "@/lib/format";

/**
 * IB-jaarprognose — "wat gaat de Belastingdienst straks vragen?"
 *
 * Toont de verwachte inkomstenbelasting + Zvw voor dit jaar, hoe die deze
 * maand bewoog, en of een voorlopige aanslag belastingrente voorkomt.
 * Rendert niets zolang er nog geen reserve-snapshot is.
 */
export function IbJaarPrognose() {
  const { data: result } = useQuery({
    queryKey: ["ib-forecast"],
    queryFn: () => getIbForecast(),
    staleTime: 5 * 60_000,
  });
  const forecast = result?.data;
  if (!forecast) return null;

  const { trend, va } = forecast;
  const deltaText =
    trend.direction === "unknown"
      ? "Vanaf volgende maand zie je hier hoe je prognose beweegt."
      : trend.direction === "flat"
        ? "Vrijwel gelijk aan vorige maand."
        : `${trend.direction === "up" ? "+" : "−"}${formatCurrency(Math.abs(trend.delta ?? 0))} t.o.v. vorige maand.`;

  const showVa = va && va.materieel && (va.status === "ongedekt" || va.status === "deels");

  return (
    <section className="glass" style={{ borderRadius: "var(--radius-lg)", padding: "28px 32px" }} aria-label="IB-jaarprognose">
      <span className="label">Inkomstenbelasting dit jaar</span>
      <div style={{ display: "flex", alignItems: "baseline", gap: 16, flexWrap: "wrap", marginTop: 12 }}>
        <span style={{ fontSize: "var(--text-display-md)", fontWeight: 400, letterSpacing: "-0.02em", fontVariantNumeric: "tabular-nums" }}>
          {formatCurrency(trend.current)}
        </span>
        <span
          style={{
            fontSize: 13,
            fontWeight: 300,
            fontVariantNumeric: "tabular-nums",
            color: trend.direction === "up" ? "var(--color-warning)" : trend.direction === "down" ? "var(--color-success)" : undefined,
            opacity: trend.direction === "up" || trend.direction === "down" ? 1 : 0.55,
          }}
        >
          {deltaText}
        </span>
      </div>
      <p style={{ margin: "10px 0 0", fontSize: 12, fontWeight: 300, opacity: 0.55, lineHeight: 1.6, maxWidth: "34rem" }}>
        Verwachte inkomstenbelasting + Zvw over heel {new Date(trend.asOf).getFullYear()}, doorgerekend op je omzet en kosten tot nu toe.
      </p>
      {showVa && (
        <p style={{ margin: "14px 0 0", fontSize: 13, lineHeight: 1.6 }}>
          Nog {formatCurrency(va.openstaand)} niet gedekt door een voorlopige aanslag. Met{" "}
          <span style={{ fontVariantNumeric: "tabular-nums" }}>{formatCurrency(va.maandbedrag)}</span> per maand voorkom je
          belastingrente.{" "}
          <Link href="/dashboard/tax" className="label" style={{ color: "var(--foreground)", opacity: 0.6, textDecoration: "none" }}>
            Bekijk →
          </Link>
        </p>
      )}
    </section>
  );
}
