import Link from "next/link";

/**
 * Slanke strook bovenaan het dashboard in Copiloot-modus: maakt duidelijk
 * waar de boekhouding woont (Moneybird) en wat VAT100 hier doet.
 */
export function CopilotBanner({ connected }: { connected: boolean }) {
  return (
    <div
      role="status"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 16,
        flexWrap: "wrap",
        padding: "10px 0",
        marginBottom: 16,
        borderBottom: "0.5px solid rgba(0, 0, 0, 0.08)",
        fontSize: 12,
        fontWeight: 300,
      }}
    >
      <span>
        <span className="label" style={{ marginRight: 10, opacity: 0.6 }}>
          Copiloot
        </span>
        {connected
          ? "Je boekhouding staat in Moneybird. VAT100 rekent mee wat je opzij zet en wat van jou is."
          : "Koppel Moneybird zodat je copiloot kan meerekenen."}
      </span>
      <Link
        href="/dashboard/settings#koppelingen"
        className="label"
        style={{ color: "var(--foreground)", textDecoration: "none", opacity: 0.6 }}
      >
        {connected ? "Koppeling →" : "Koppel Moneybird →"}
      </Link>
    </div>
  );
}
