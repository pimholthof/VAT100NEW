"use client";

import { completeOnboarding } from "../actions";
import { useState, useEffect, useCallback } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale } from "@/lib/i18n/context";
import { StepIndicator } from "@/components/ui/StepIndicator";
import { InstitutionSelector } from "@/features/dashboard/components/InstitutionSelector";
import { initiateBankConnection } from "@/features/banking/actions";
import { ButtonPrimary, ButtonSecondary, ErrorMessage } from "@/components/ui";
import type { VatFrequency } from "@/lib/types";

const textInputStyle: React.CSSProperties = {
  fontFamily: "var(--font-body), sans-serif",
  fontSize: "13px",
  fontWeight: 300,
  padding: "14px 0",
  border: "none",
  borderBottom: "0.5px solid rgba(13,13,11,0.12)",
  background: "transparent",
  color: "var(--foreground)",
  outline: "none",
  width: "100%",
  boxSizing: "border-box",
};

const monoInputStyle: React.CSSProperties = {
  ...textInputStyle,
};

const radioStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 12,
  padding: "14px 0",
  borderBottom: "0.5px solid rgba(13,13,11,0.06)",
  cursor: "pointer",
  fontSize: "13px",
  fontWeight: 300,
};

const TOTAL_STEPS = 5;

type BookkeepingStartOption = "current_year" | "today" | "custom";

interface KvKLookupResult {
  handelsnaam: string;
  vestigingsplaats: string;
  type: string;
}

export default function OnboardingPage() {
  const searchParams = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [step, setStep] = useState(1);
  const { t } = useLocale();
  const plan = searchParams.get("plan");

  const stepLabels = [
    t.auth.registration,
    t.auth.address,
    t.auth.fiscalProfile,
    t.auth.bankDetails,
    t.auth.connectBank,
  ];

  // Field state for step navigation
  const [kvk, setKvk] = useState("");
  const [btw, setBtw] = useState("");
  const [studioName, setStudioName] = useState("");
  const [address, setAddress] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [city, setCity] = useState("");
  const [iban, setIban] = useState("");
  const [bic, setBic] = useState("");

  // KVK auto-lookup state
  const [kvkLookup, setKvkLookup] = useState<KvKLookupResult | null>(null);
  const [kvkLookupLoading, setKvkLookupLoading] = useState(false);
  const [kvkLookupError, setKvkLookupError] = useState<string | null>(null);

  // Fiscal profile state (step 3)
  const [vatFrequency, setVatFrequency] = useState<VatFrequency>("quarterly");
  const [bookkeepingStartOption, setBookkeepingStartOption] = useState<BookkeepingStartOption>("current_year");
  const [customStartDate, setCustomStartDate] = useState("");
  const [estimatedIncome, setEstimatedIncome] = useState("");
  const [usesKor, setUsesKor] = useState(false);
  const [meetsUrencriterium, setMeetsUrencriterium] = useState(true);
  // Copiloot: VAT100 naast Moneybird i.p.v. als volledige boekhouding.
  const [bookkeepingMode, setBookkeepingMode] = useState<"native" | "copilot">("native");
  // Stap 3 toont standaard alleen een rustige intro; de fiscale fijn-
  // instellingen (BTW-frequentie, KOR, urencriterium, startdatum, inkomen)
  // zitten achter "Geavanceerd". De defaults kloppen voor de meeste zzp'ers.
  const [showAdvancedFiscal, setShowAdvancedFiscal] = useState(false);

  // Bank connection state (step 5)
  const [showBankSelector, setShowBankSelector] = useState(false);
  const [bankPending, setBankPending] = useState(false);

  // Inline validation errors
  const [fieldErrors, setFieldErrors] = useState<Record<string, string | null>>({});

  // ── KVK auto-lookup ──
  const performKvkLookup = useCallback(async (kvkNummer: string) => {
    if (!/^[0-9]{8}$/.test(kvkNummer)) return;

    setKvkLookupLoading(true);
    setKvkLookupError(null);
    setKvkLookup(null);

    try {
      const res = await fetch(`/api/lookup/kvk?nummer=${encodeURIComponent(kvkNummer)}`);
      const data = await res.json();

      if (data.results && data.results.length > 0) {
        const result = data.results[0];
        setKvkLookup({
          handelsnaam: result.handelsnaam,
          vestigingsplaats: result.vestigingsplaats,
          type: result.type,
        });
        // Auto-fill studio name and city
        if (result.handelsnaam && !studioName) {
          setStudioName(result.handelsnaam);
        }
        if (result.vestigingsplaats && !city) {
          setCity(result.vestigingsplaats);
        }
      } else {
        setKvkLookupError(t.auth.kvkLookupNotFound);
      }
    } catch {
      setKvkLookupError(t.auth.kvkLookupNotFound);
    } finally {
      setKvkLookupLoading(false);
    }
  }, [studioName, city, t.auth.kvkLookupNotFound]);

  useEffect(() => {
    if (kvk.length === 8 && /^[0-9]{8}$/.test(kvk)) {
      performKvkLookup(kvk);
    } else {
      setKvkLookup(null);
      setKvkLookupError(null);
    }
  }, [kvk, performKvkLookup]);

  function validateStep(): boolean {
    const errors: Record<string, string | null> = {};

    if (step === 1) {
      // KVK/BTW zijn optioneel in de bèta — alleen het formaat checken als ze
      // zijn ingevuld. Zo komt iedereen snel binnen en vult de rest later aan.
      if (kvk && !/^[0-9]{8}$/.test(kvk)) {
        errors.kvk = t.auth.eightDigits;
      }
    } else if (step === 2) {
      if (!address.trim()) errors.address = "Straat + nummer is verplicht";
      if (!postalCode.trim() || !/^[0-9]{4}\s?[A-Za-z]{2}$/.test(postalCode)) {
        errors.postalCode = t.auth.postalCodeTitle;
      }
      if (!city.trim()) errors.city = "Plaats is verplicht";
    }
    // Step 3 (fiscal) — defaults are always valid
    // Step 4 (bank details) — no blocking validation
    // Step 5 (bank connection) — optional

    setFieldErrors(errors);
    return Object.values(errors).every((e) => !e);
  }

  function handleNext() {
    if (validateStep()) {
      setStep((s) => Math.min(s + 1, TOTAL_STEPS));
      setError(null);
    }
  }

  function handleBack() {
    setStep((s) => Math.max(s - 1, 1));
    setError(null);
  }

  function getBookkeepingStartDate(): string {
    const now = new Date();
    if (bookkeepingStartOption === "today") {
      return now.toISOString().split("T")[0];
    }
    if (bookkeepingStartOption === "custom" && customStartDate) {
      return customStartDate;
    }
    // Default: start of current fiscal year
    return `${now.getFullYear()}-01-01`;
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);

    if (!validateStep()) return;

    setPending(true);

    const formData = new FormData();
    formData.append("kvk_number", kvk);
    formData.append("btw_number", btw);
    formData.append("studio_name", studioName);
    formData.append("address", address);
    formData.append("postal_code", postalCode);
    formData.append("city", city);
    formData.append("iban", iban);
    formData.append("bic", bic);
    formData.append("vat_frequency", vatFrequency);
    formData.append("bookkeeping_start_date", getBookkeepingStartDate());
    formData.append("estimated_annual_income", estimatedIncome);
    formData.append("uses_kor", String(usesKor));
    formData.append("meets_urencriterium", String(meetsUrencriterium));
    formData.append("bookkeeping_mode", bookkeepingMode);
    if (plan) formData.append("plan", plan);

    const result = await completeOnboarding(formData);

    if (result?.error) {
      setError(result.error);
      setPending(false);
    }
  }

  // Onboarding overslaan: profiel met wat er nu staat opslaan en meteen door
  // naar het dashboard. Profiel bestaat al (signup-trigger), dus dit is veilig.
  async function handleSkip() {
    setError(null);
    setPending(true);

    const formData = new FormData();
    formData.append("kvk_number", kvk);
    formData.append("btw_number", btw);
    formData.append("studio_name", studioName);
    formData.append("address", address);
    formData.append("postal_code", postalCode);
    formData.append("city", city);
    formData.append("iban", iban);
    formData.append("bic", bic);
    formData.append("vat_frequency", vatFrequency);
    formData.append("bookkeeping_start_date", getBookkeepingStartDate());
    formData.append("estimated_annual_income", estimatedIncome);
    formData.append("uses_kor", String(usesKor));
    formData.append("meets_urencriterium", String(meetsUrencriterium));
    formData.append("bookkeeping_mode", bookkeepingMode);
    if (plan) formData.append("plan", plan);

    const result = await completeOnboarding(formData);

    if (result?.error) {
      setError(result.error);
      setPending(false);
    }
  }

  async function handleBankSelect(institutionId: string) {
    setBankPending(true);
    try {
      const result = await initiateBankConnection(institutionId);
      if (result.error) {
        setError(result.error);
        setBankPending(false);
        return;
      }
      if (result.data?.redirectUrl) {
        window.location.href = result.data.redirectUrl;
      }
    } catch {
      setError("Er ging iets mis bij het verbinden met je bank.");
      setBankPending(false);
    }
  }

  // Steps 1–4 submit the form; step 5 either connects bank or skips
  const isLastFormStep = step === TOTAL_STEPS - 1; // Step 4 is last form step
  const isBankStep = step === TOTAL_STEPS; // Step 5 is bank connection

  const stepContext: Record<number, { title: string; sub: string }> = {
    1: { title: "Je bedrijf", sub: "KVK en BTW zijn optioneel — vul later aan." },
    2: { title: "Je adres", sub: "Komt op je facturen te staan." },
    3: { title: "Fiscaal profiel", sub: "Zodat VAT100 je aangiftes correct berekent." },
    4: { title: "Bankgegevens", sub: "IBAN voor op je facturen." },
    5: { title: "Bank koppelen", sub: "Optioneel. Voor automatische reconciliatie." },
  };
  const current = stepContext[step];

  return (
    <div style={{ minHeight: "100vh", display: "grid", alignItems: "center", justifyItems: "center", padding: 24 }}>
      <div style={{ width: "100%", maxWidth: 440 }}>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 8 }}>
          <span
            className="label"
            style={{
              fontSize: 10,
              letterSpacing: "0.14em",
              textTransform: "uppercase",
              opacity: 0.5,
              fontWeight: 500,
            }}
          >
            Stap {step} van {TOTAL_STEPS}
          </span>
          {plan && (
            <span
              style={{
                fontSize: 10,
                letterSpacing: "0.14em",
                textTransform: "uppercase",
                opacity: 0.6,
                fontWeight: 500,
                padding: "3px 8px",
                border: "0.5px solid rgba(0,0,0,0.12)",
                borderRadius: 999,
              }}
            >
              Plan: {plan}
            </span>
          )}
        </div>
        <h1
          style={{
            fontSize: "var(--text-display-md)",
            fontWeight: 700,
            letterSpacing: "-0.03em",
            lineHeight: 1,
            margin: "0 0 6px",
          }}
        >
          {current.title}
        </h1>
        <p
          style={{
            fontSize: 13,
            opacity: 0.55,
            margin: "0 0 28px",
            lineHeight: 1.5,
          }}
        >
          {current.sub}
        </p>

        <StepIndicator currentStep={step} totalSteps={TOTAL_STEPS} labels={stepLabels} />

        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 40 }}>
          {/* Stap 1: Bedrijfsregistratie + KVK auto-lookup */}
          {step === 1 && (
            <div>
              <p className="label-strong" style={{ margin: "0 0 24px", paddingTop: 8, borderTop: "0.5px solid rgba(13,13,11,0.15)" }}>
                {t.auth.registration}
              </p>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 24 }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <label htmlFor="kvk_number" className="label">{t.auth.kvkNumber}</label>
                  <input
                    id="kvk_number"
                    type="text"
                    value={kvk}
                    onChange={(e) => setKvk(e.target.value)}
                    pattern="[0-9]{8}"
                    title={t.auth.eightDigits}
                    autoComplete="off"
                    style={monoInputStyle}
                  />
                  {fieldErrors.kvk && (
                    <span style={{ fontSize: 11, color: "var(--color-accent)" }}>{fieldErrors.kvk}</span>
                  )}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <label htmlFor="btw_number" className="label">{t.auth.vatNumber}</label>
                  <input
                    id="btw_number"
                    type="text"
                    value={btw}
                    onChange={(e) => setBtw(e.target.value)}
                    placeholder="NL000000000B01"
                    autoComplete="off"
                    style={monoInputStyle}
                  />
                  {fieldErrors.btw && (
                    <span style={{ fontSize: 11, color: "var(--color-accent)" }}>{fieldErrors.btw}</span>
                  )}
                </div>
              </div>

              <p style={{ fontSize: 11, opacity: 0.4, marginTop: 12 }}>
                Optioneel — je kunt dit later in je instellingen aanvullen.
              </p>

              {/* KVK auto-lookup result */}
              {kvkLookupLoading && (
                <p style={{ fontSize: 11, opacity: 0.4, marginTop: 16 }}>
                  {t.auth.kvkLookupLoading}
                </p>
              )}
              {kvkLookup && (
                <div
                  style={{
                    marginTop: 16,
                    padding: "12px 16px",
                    background: "rgba(13,13,11,0.02)",
                    borderRadius: "var(--radius)",
                    border: "0.5px solid rgba(13,13,11,0.08)",
                  }}
                >
                  <p style={{ fontSize: 11, opacity: 0.4, margin: "0 0 4px", textTransform: "uppercase", letterSpacing: "0.1em" }}>
                    {t.auth.kvkLookupFound}
                  </p>
                  <p style={{ fontSize: 13, fontWeight: 500, margin: 0 }}>
                    {kvkLookup.handelsnaam}
                  </p>
                  <p style={{ fontSize: 11, opacity: 0.5, margin: "2px 0 0" }}>
                    {kvkLookup.vestigingsplaats} · {kvkLookup.type}
                  </p>
                </div>
              )}
              {kvkLookupError && !kvkLookupLoading && (
                <p style={{ fontSize: 11, opacity: 0.4, marginTop: 16 }}>
                  {kvkLookupError}
                </p>
              )}
            </div>
          )}

          {/* Stap 2: Adres */}
          {step === 2 && (
            <div>
              <p className="label-strong" style={{ margin: "0 0 24px", paddingTop: 8, borderTop: "0.5px solid rgba(13,13,11,0.15)" }}>
                {t.auth.address}
              </p>
              <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <label htmlFor="address" className="label">{t.auth.streetNumber}</label>
                  <input
                    id="address"
                    type="text"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    required
                    autoComplete="street-address"
                    style={textInputStyle}
                  />
                  {fieldErrors.address && (
                    <span style={{ fontSize: 11, color: "var(--color-accent)" }}>{fieldErrors.address}</span>
                  )}
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 24 }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <label htmlFor="postal_code" className="label">{t.auth.postalCode}</label>
                    <input
                      id="postal_code"
                      type="text"
                      value={postalCode}
                      onChange={(e) => setPostalCode(e.target.value)}
                      required
                      pattern="[0-9]{4}\s?[A-Za-z]{2}"
                      title={t.auth.postalCodeTitle}
                      autoComplete="postal-code"
                      style={textInputStyle}
                    />
                    {fieldErrors.postalCode && (
                      <span style={{ fontSize: 11, color: "var(--color-accent)" }}>{fieldErrors.postalCode}</span>
                    )}
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <label htmlFor="city" className="label">{t.auth.city}</label>
                    <input
                      id="city"
                      type="text"
                      value={city}
                      onChange={(e) => setCity(e.target.value)}
                      required
                      autoComplete="address-level2"
                      style={textInputStyle}
                    />
                    {fieldErrors.city && (
                      <span style={{ fontSize: 11, color: "var(--color-accent)" }}>{fieldErrors.city}</span>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Stap 3: Fiscaal profiel (uitgebreid) */}
          {step === 3 && (
            <div>
              <p className="label-strong" style={{ margin: "0 0 24px", paddingTop: 8, borderTop: "0.5px solid rgba(13,13,11,0.15)" }}>
                {t.auth.fiscalProfile}
              </p>
              <div style={{ display: "flex", flexDirection: "column", gap: 32 }}>
                <div role="radiogroup" aria-label="Hoe gebruik je VAT100?">
                  <label className="label" style={{ display: "block", marginBottom: 12 }}>
                    Hoe gebruik je VAT100?
                  </label>
                  {(
                    [
                      { value: "native", title: "Als mijn boekhouding", text: "Facturen, kosten en aangiftes in VAT100." },
                      { value: "copilot", title: "Naast Moneybird", text: "Je boekhouding blijft in Moneybird; VAT100 rekent mee wat je opzij zet en wat van jou is." },
                    ] as const
                  ).map((option) => (
                    <label
                      key={option.value}
                      style={{ display: "flex", alignItems: "flex-start", gap: 12, padding: "10px 0", borderBottom: "0.5px solid rgba(0,0,0,0.06)", cursor: "pointer" }}
                    >
                      <input
                        type="radio"
                        name="bookkeeping_mode"
                        value={option.value}
                        checked={bookkeepingMode === option.value}
                        onChange={() => setBookkeepingMode(option.value)}
                        style={{ marginTop: 3 }}
                      />
                      <span>
                        <span style={{ fontSize: 13 }}>{option.title}</span>
                        <span style={{ display: "block", fontSize: 12, opacity: 0.55, lineHeight: 1.5 }}>{option.text}</span>
                      </span>
                    </label>
                  ))}
                </div>

                <p style={{ fontSize: 13, opacity: 0.55, lineHeight: 1.6, margin: 0 }}>
                  We hebben de gangbare instellingen al voor je gekozen: BTW per
                  kwartaal, boekhouding vanaf dit jaar, recht op zelfstandigenaftrek.
                  Klopt dat? Sla deze stap dan gerust over. Wil je iets aanpassen —
                  bijvoorbeeld je geschatte jaarinkomen voor een scherpere
                  reservering — open dan Geavanceerd.
                </p>

                <button
                  type="button"
                  onClick={() => setShowAdvancedFiscal((v) => !v)}
                  aria-expanded={showAdvancedFiscal}
                  className="label"
                  style={{ display: "inline-flex", alignItems: "center", gap: 8, background: "none", border: "none", cursor: "pointer", padding: "4px 0", color: "var(--foreground)", opacity: 0.55, alignSelf: "flex-start" }}
                >
                  Geavanceerd
                  <span style={{ display: "inline-block", transition: "transform var(--duration-quick) ease", transform: showAdvancedFiscal ? "rotate(180deg)" : "rotate(0deg)" }}>▾</span>
                </button>

                {showAdvancedFiscal && (
                <>
                {/* BTW frequentie */}
                <div>
                  <label className="label" style={{ display: "block", marginBottom: 12 }}>
                    {t.auth.vatFrequency}
                  </label>
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    {(["quarterly", "monthly", "yearly"] as const).map((freq) => (
                      <label key={freq} style={radioStyle}>
                        <input
                          type="radio"
                          name="vat_frequency"
                          value={freq}
                          checked={vatFrequency === freq}
                          onChange={() => setVatFrequency(freq)}
                          style={{ accentColor: "var(--foreground)" }}
                        />
                        <span>
                          {freq === "quarterly" && t.auth.vatQuarterly}
                          {freq === "monthly" && t.auth.vatMonthly}
                          {freq === "yearly" && t.auth.vatYearly}
                          {freq === "quarterly" && (
                            <span style={{ opacity: 0.4, fontSize: 11, marginLeft: 8 }}>
                              {t.auth.vatQuarterlyHint}
                            </span>
                          )}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>

                {/* Geschat jaarinkomen */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <label htmlFor="estimated_income" className="label">{t.auth.estimatedIncome}</label>
                  <input
                    id="estimated_income"
                    type="number"
                    value={estimatedIncome}
                    onChange={(e) => setEstimatedIncome(e.target.value)}
                    placeholder={t.auth.estimatedIncomePlaceholder}
                    min="0"
                    step="1000"
                    autoComplete="off"
                    style={monoInputStyle}
                  />
                  <span style={{ fontSize: 11, opacity: 0.4 }}>
                    {t.auth.estimatedIncomeHint}
                  </span>
                </div>

                {/* KOR-regeling */}
                <div>
                  <label className="label" style={{ display: "block", marginBottom: 4 }}>
                    {t.auth.usesKor}
                  </label>
                  <span style={{ fontSize: 11, opacity: 0.4, display: "block", marginBottom: 12 }}>
                    {t.auth.usesKorHint}
                  </span>
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    <label style={radioStyle}>
                      <input
                        type="radio"
                        name="uses_kor"
                        checked={!usesKor}
                        onChange={() => setUsesKor(false)}
                        style={{ accentColor: "var(--foreground)" }}
                      />
                      <span>{t.common.no}</span>
                    </label>
                    <label style={radioStyle}>
                      <input
                        type="radio"
                        name="uses_kor"
                        checked={usesKor}
                        onChange={() => setUsesKor(true)}
                        style={{ accentColor: "var(--foreground)" }}
                      />
                      <span>{t.common.yes}</span>
                    </label>
                  </div>
                  {usesKor && (
                    <p
                      style={{
                        fontSize: 11,
                        opacity: 0.7,
                        margin: "12px 0 0",
                        lineHeight: 1.55,
                        padding: "10px 12px",
                        background: "rgba(0, 0, 0, 0.025)",
                        borderRadius: "var(--radius-sm)",
                      }}
                    >
                      Je rekent geen BTW op facturen en dient geen BTW-aangiften in.
                      Houd wel je omzet bij — boven €20.000 vervalt de regeling.
                    </p>
                  )}
                </div>

                {/* Urencriterium */}
                <div>
                  <label className="label" style={{ display: "block", marginBottom: 4 }}>
                    {t.auth.meetsUrencriterium}
                  </label>
                  <span style={{ fontSize: 11, opacity: 0.4, display: "block", marginBottom: 12 }}>
                    {t.auth.meetsUrencriteriumHint}
                  </span>
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    <label style={radioStyle}>
                      <input
                        type="radio"
                        name="meets_urencriterium"
                        checked={meetsUrencriterium}
                        onChange={() => setMeetsUrencriterium(true)}
                        style={{ accentColor: "var(--foreground)" }}
                      />
                      <span>{t.common.yes}</span>
                    </label>
                    <label style={radioStyle}>
                      <input
                        type="radio"
                        name="meets_urencriterium"
                        checked={!meetsUrencriterium}
                        onChange={() => setMeetsUrencriterium(false)}
                        style={{ accentColor: "var(--foreground)" }}
                      />
                      <span>{t.common.no}</span>
                    </label>
                  </div>
                  <p
                    style={{
                      fontSize: 11,
                      opacity: 0.7,
                      margin: "12px 0 0",
                      lineHeight: 1.55,
                      padding: "10px 12px",
                      background: "rgba(0, 0, 0, 0.025)",
                      borderRadius: "var(--radius-sm)",
                    }}
                  >
                    {meetsUrencriterium
                      ? "Recht op zelfstandigenaftrek. VAT100 rekent dit automatisch mee in je IB-projectie."
                      : "Zonder urencriterium vervalt de zelfstandigenaftrek. Houd je uren bij via de Uren-tab om dit aan te kunnen tonen."}
                  </p>
                </div>

                {/* Boekhouding startdatum */}
                <div>
                  <label className="label" style={{ display: "block", marginBottom: 12 }}>
                    {t.auth.bookkeepingStart}
                  </label>
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    {(["current_year", "today", "custom"] as const).map((opt) => (
                      <label key={opt} style={radioStyle}>
                        <input
                          type="radio"
                          name="bookkeeping_start"
                          value={opt}
                          checked={bookkeepingStartOption === opt}
                          onChange={() => setBookkeepingStartOption(opt)}
                          style={{ accentColor: "var(--foreground)" }}
                        />
                        <span>
                          {opt === "current_year" && t.auth.bookkeepingStartCurrent}
                          {opt === "today" && t.auth.bookkeepingStartToday}
                          {opt === "custom" && t.auth.bookkeepingStartCustom}
                        </span>
                      </label>
                    ))}
                    {bookkeepingStartOption === "custom" && (
                      <input
                        type="date"
                        value={customStartDate}
                        onChange={(e) => setCustomStartDate(e.target.value)}
                        style={{ ...textInputStyle, marginTop: 8, maxWidth: 200 }}
                      />
                    )}
                  </div>
                </div>
                </>
                )}
              </div>
            </div>
          )}

          {/* Stap 4: Bankgegevens (IBAN/BIC) */}
          {step === 4 && (
            <div>
              <p className="label-strong" style={{ margin: "0 0 24px", paddingTop: 8, borderTop: "0.5px solid rgba(13,13,11,0.15)" }}>
                {t.auth.bankDetails}
              </p>
              <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <label htmlFor="iban" className="label">{t.auth.iban}</label>
                  <input
                    id="iban"
                    type="text"
                    value={iban}
                    onChange={(e) => setIban(e.target.value)}
                    placeholder="NL00BANK0000000000"
                    pattern="[A-Z]{2}[0-9]{2}[A-Z]{4}[0-9]{10}"
                    title="e.g. NL00BANK0000000000"
                    autoComplete="off"
                    style={monoInputStyle}
                  />
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <label htmlFor="bic" className="label">{t.auth.bic}</label>
                  <input
                    id="bic"
                    type="text"
                    value={bic}
                    onChange={(e) => setBic(e.target.value)}
                    autoComplete="off"
                    style={monoInputStyle}
                  />
                </div>
              </div>
            </div>
          )}

          {/* Stap 5: Bank koppelen via Tink */}
          {step === 5 && (
            <div>
              <p className="label-strong" style={{ margin: "0 0 24px", paddingTop: 8, borderTop: "0.5px solid rgba(13,13,11,0.15)" }}>
                {t.auth.connectBank}
              </p>
              <p style={{ fontSize: "13px", fontWeight: 300, opacity: 0.6, margin: "0 0 20px", lineHeight: 1.55 }}>
                {t.auth.connectBankDesc}
              </p>
              <ul
                style={{
                  listStyle: "none",
                  margin: "0 0 24px",
                  padding: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  fontSize: 12,
                  opacity: 0.7,
                }}
              >
                <li style={{ display: "flex", gap: 10, alignItems: "baseline" }}>
                  <span aria-hidden="true" style={{ opacity: 0.45 }}>·</span>
                  <span>Automatische reconciliatie van bij- en afschrijvingen</span>
                </li>
                <li style={{ display: "flex", gap: 10, alignItems: "baseline" }}>
                  <span aria-hidden="true" style={{ opacity: 0.45 }}>·</span>
                  <span>Cashflow-forecast met echte banksaldi</span>
                </li>
                <li style={{ display: "flex", gap: 10, alignItems: "baseline" }}>
                  <span aria-hidden="true" style={{ opacity: 0.45 }}>·</span>
                  <span>Read-only via PSD2 — VAT100 kan nooit geld verplaatsen</span>
                </li>
              </ul>

              <ButtonPrimary
                type="button"
                onClick={() => setShowBankSelector(true)}
                loading={bankPending}
                style={{ width: "100%" }}
              >
                {t.auth.connectBank}
              </ButtonPrimary>

              <InstitutionSelector
                isOpen={showBankSelector}
                onClose={() => setShowBankSelector(false)}
                onSelect={handleBankSelect}
                isPending={bankPending}
              />
            </div>
          )}

          {error && <ErrorMessage>{error}</ErrorMessage>}

          <div style={{ display: "flex", gap: 10, marginTop: 8 }}>
            {step > 1 && (
              <ButtonSecondary
                onClick={handleBack}
                disabled={pending || bankPending}
                style={{ flex: 1 }}
              >
                {t.common.back}
              </ButtonSecondary>
            )}
            {isBankStep ? (
              <ButtonSecondary
                type="submit"
                loading={pending}
                style={{ flex: 1 }}
              >
                {t.auth.skipBank}
              </ButtonSecondary>
            ) : isLastFormStep || step < TOTAL_STEPS - 1 ? (
              <ButtonPrimary
                type="button"
                onClick={handleNext}
                style={{ flex: 2 }}
              >
                {t.common.next}
              </ButtonPrimary>
            ) : null}
          </div>

          <button
            type="button"
            onClick={handleSkip}
            disabled={pending || bankPending}
            style={{
              background: "none",
              border: "none",
              cursor: "pointer",
              fontSize: 12,
              opacity: 0.45,
              color: "var(--foreground)",
              alignSelf: "center",
              padding: 4,
            }}
          >
            Sla over voor nu — ik vul dit later aan
          </button>
        </form>
      </div>
    </div>
  );
}
