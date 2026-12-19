"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { ButtonPrimary, ButtonSecondary, ConfirmDialog, useToast } from "@/components/ui";
import {
  disconnectMoneybird,
  getCopilotStatus,
  listMoneybirdAdministrations,
  selectMoneybirdAdministration,
  setBookkeepingMode,
  startMoneybirdConnection,
  triggerMoneybirdSync,
} from "@/features/copilot/actions";
import type { BookkeepingMode } from "@/lib/types";

const CALLBACK_MESSAGES: Record<string, { text: string; type: "success" | "error" | "info" }> = {
  start: { text: "Koppel je Moneybird-administratie om je copiloot te starten.", type: "info" },
  gekoppeld: { text: "Moneybird is gekoppeld. Je cijfers worden nu ingelezen.", type: "success" },
  "kies-administratie": { text: "Kies hieronder welke Moneybird-administratie VAT100 volgt.", type: "info" },
  "geen-administratie": { text: "Er is geen administratie gevonden in dit Moneybird-account.", type: "error" },
  geweigerd: { text: "Koppelen geannuleerd in Moneybird.", type: "info" },
  verlopen: { text: "De koppelsessie is verlopen. Probeer het opnieuw.", type: "error" },
  fout: { text: "Koppelen met Moneybird is mislukt. Probeer het opnieuw.", type: "error" },
};

const sectionStyle: React.CSSProperties = {
  margin: "0 0 24px",
  paddingTop: 16,
  borderTop: "0.5px solid rgba(0, 0, 0, 0.08)",
};

const optionStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: 12,
  padding: "12px 0",
  borderBottom: "0.5px solid rgba(0,0,0,0.06)",
  cursor: "pointer",
};

const mutedText: React.CSSProperties = { fontSize: 12, fontWeight: 300, opacity: 0.6, margin: "4px 0 0", lineHeight: 1.5 };

function formatSyncMoment(iso: string | null): string {
  if (!iso) return "nog niet gesynchroniseerd";
  return `laatst bijgewerkt ${new Intl.DateTimeFormat("nl-NL", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso))}`;
}

export function CopilotSettings() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const searchParams = useSearchParams();
  const shownCallback = useRef(false);
  const [pendingMode, setPendingMode] = useState<BookkeepingMode | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const { data: statusResult, isLoading } = useQuery({
    queryKey: ["copilot-status"],
    queryFn: () => getCopilotStatus(),
  });
  const status = statusResult?.data;
  const connection = status?.connection ?? null;
  const needsAdministration = Boolean(connection?.needsAdministration);

  const { data: adminsResult } = useQuery({
    queryKey: ["moneybird-administrations"],
    queryFn: () => listMoneybirdAdministrations(),
    enabled: needsAdministration,
  });

  useEffect(() => {
    const outcome = searchParams.get("moneybird");
    if (!outcome || shownCallback.current) return;
    shownCallback.current = true;
    const message = CALLBACK_MESSAGES[outcome];
    if (message) toast(message.text, message.type);
  }, [searchParams, toast]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["copilot-status"] });

  const connect = useMutation({
    mutationFn: () => startMoneybirdConnection(),
    onSuccess: (res) => {
      if (res.error || !res.data) return toast(res.error ?? "Koppelen mislukt.", "error");
      window.location.assign(res.data.url);
    },
  });

  const chooseAdmin = useMutation({
    mutationFn: (admin: { id: string; name: string }) => selectMoneybirdAdministration(admin),
    onSuccess: (res) => {
      if (res.error) return toast(res.error, "error");
      toast("Administratie gekoppeld. Je cijfers worden nu ingelezen.", "success");
      refresh();
    },
  });

  const sync = useMutation({
    mutationFn: () => triggerMoneybirdSync(),
    onSuccess: (res) => {
      if (res.error) return toast(res.error, "error");
      toast(
        res.data?.partial
          ? "Deels bijgewerkt — de rest volgt automatisch binnen enkele minuten."
          : "Je cijfers zijn bijgewerkt vanuit Moneybird.",
        "success",
      );
      refresh();
      queryClient.invalidateQueries();
    },
  });

  const disconnect = useMutation({
    mutationFn: () => disconnectMoneybird(),
    onSuccess: (res) => {
      setConfirmDisconnect(false);
      if (res.error) return toast(res.error, "error");
      toast("Moneybird is ontkoppeld. Ingelezen gegevens blijven bewaard.", "info");
      refresh();
    },
  });

  const changeMode = useMutation({
    mutationFn: (mode: BookkeepingMode) => setBookkeepingMode(mode),
    onSuccess: (res) => {
      setPendingMode(null);
      if (res.error) return toast(res.error, "error");
      refresh();
      queryClient.invalidateQueries();
    },
  });

  if (isLoading) {
    return <div className="skeleton" style={{ height: 160, width: "100%", maxWidth: 480, marginTop: 40 }} />;
  }
  if (!status) return null;

  const mode = status.mode;

  return (
    <div id="koppelingen" style={{ maxWidth: 480, marginTop: "var(--space-block)" }}>
      <p className="label-strong" style={sectionStyle}>
        Koppelingen
      </p>

      {/* Boekhoudmodus */}
      <div role="radiogroup" aria-label="Boekhoudmodus" style={{ marginBottom: 32 }}>
        {(
          [
            {
              value: "native",
              title: "VAT100 als volledige boekhouding",
              text: "Je maakt facturen, kosten en offertes in VAT100.",
            },
            {
              value: "copilot",
              title: "Copiloot naast Moneybird",
              text: "Je boekhouding blijft in Moneybird. VAT100 rekent mee: wat je opzij zet, wat van jou is en wat er aankomt.",
            },
          ] as const
        ).map((option) => (
          <label key={option.value} style={optionStyle}>
            <input
              type="radio"
              name="bookkeeping-mode"
              value={option.value}
              checked={mode === option.value}
              onChange={() => option.value !== mode && setPendingMode(option.value)}
              style={{ marginTop: 3 }}
            />
            <span>
              <span style={{ fontSize: 13, fontWeight: 400 }}>{option.title}</span>
              <span style={{ ...mutedText, display: "block" }}>{option.text}</span>
            </span>
          </label>
        ))}
      </div>

      {/* Moneybird */}
      <div className="glass" style={{ padding: 20, borderRadius: "var(--radius)" }}>
        <p style={{ margin: 0, fontSize: 14, fontWeight: 400 }}>Moneybird</p>

        {!status.available && !connection && (
          <p style={mutedText}>De Moneybird-koppeling wordt binnenkort geactiveerd.</p>
        )}

        {status.available && !connection && (
          <>
            <p style={mutedText}>
              Alleen-lezen toegang tot je facturen, kosten en bankmutaties. VAT100 wijzigt niets in Moneybird.
            </p>
            <ButtonPrimary style={{ marginTop: 16 }} onClick={() => connect.mutate()} disabled={connect.isPending}>
              {connect.isPending ? "Doorsturen…" : "Koppel Moneybird"}
            </ButtonPrimary>
          </>
        )}

        {connection && needsAdministration && (
          <>
            <p style={mutedText}>Welke administratie moet VAT100 volgen?</p>
            {adminsResult?.error && <p style={{ ...mutedText, color: "var(--color-accent)", opacity: 1 }}>{adminsResult.error}</p>}
            <div style={{ marginTop: 12 }}>
              {(adminsResult?.data ?? []).map((admin) => (
                <ButtonSecondary
                  key={admin.id}
                  onClick={() => chooseAdmin.mutate(admin)}
                  disabled={chooseAdmin.isPending}
                  style={{ display: "block", width: "100%", marginBottom: 8, textAlign: "left" }}
                >
                  {admin.name}
                </ButtonSecondary>
              ))}
            </div>
          </>
        )}

        {connection && !needsAdministration && (
          <>
            <p style={mutedText}>
              {connection.administrationName ?? "Administratie"} · {formatSyncMoment(connection.lastSyncedAt)}
            </p>
            {connection.status === "expired" && (
              <p style={{ ...mutedText, color: "var(--color-warning)", opacity: 1 }}>
                Toegang verlopen. Koppel opnieuw om je cijfers actueel te houden.
              </p>
            )}
            {connection.status === "error" && connection.lastError && (
              <p style={{ ...mutedText, color: "var(--color-warning)", opacity: 1 }}>
                Laatste sync mislukt — we proberen het automatisch opnieuw.
              </p>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 16, flexWrap: "wrap" }}>
              {connection.status === "expired" ? (
                <ButtonPrimary onClick={() => connect.mutate()} disabled={connect.isPending}>
                  Opnieuw koppelen
                </ButtonPrimary>
              ) : (
                <ButtonPrimary onClick={() => sync.mutate()} disabled={sync.isPending}>
                  {sync.isPending ? "Bezig…" : "Nu bijwerken"}
                </ButtonPrimary>
              )}
              <ButtonSecondary onClick={() => setConfirmDisconnect(true)} disabled={disconnect.isPending}>
                Ontkoppelen
              </ButtonSecondary>
            </div>
          </>
        )}
      </div>

      <ConfirmDialog
        open={pendingMode !== null}
        title={pendingMode === "copilot" ? "Overstappen naar Copiloot?" : "Terug naar volledige boekhouding?"}
        message={
          pendingMode === "copilot"
            ? "Nieuwe facturen, kosten en offertes maak je voortaan in Moneybird. Wat je al in VAT100 hebt, blijft staan."
            : "Je maakt facturen en kosten weer in VAT100. Stukken uit Moneybird blijven zichtbaar, maar alleen-lezen."
        }
        confirmLabel="Overstappen"
        onConfirm={() => pendingMode && changeMode.mutate(pendingMode)}
        onCancel={() => setPendingMode(null)}
      />

      <ConfirmDialog
        open={confirmDisconnect}
        title="Moneybird ontkoppelen?"
        message="VAT100 leest dan geen nieuwe facturen en kosten meer in. Wat al is ingelezen, blijft bewaard."
        confirmLabel="Ontkoppelen"
        onConfirm={() => disconnect.mutate()}
        onCancel={() => setConfirmDisconnect(false)}
      />
    </div>
  );
}
