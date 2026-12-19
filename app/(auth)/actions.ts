"use server";

import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import { isRateLimited } from "@/lib/rate-limit";
import { isBetaMode } from "@/lib/config/features";
import { trackUserEvent } from "@/lib/analytics/tracking";
import { headers } from "next/headers";

export interface AuthResult {
  error: string | null;
}

async function getClientIp(): Promise<string> {
  const h = await headers();
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

export async function login(formData: FormData): Promise<AuthResult> {
  const ip = await getClientIp();
  if (await isRateLimited(`auth-login:${ip}`, 10, 60_000)) {
    return { error: "Te veel pogingen. Probeer het over een minuut opnieuw." };
  }

  const supabase = await createClient();

  const email = formData.get("email") as string;
  const password = formData.get("password") as string;

  const { error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error) {
    return { error: error.message };
  }

  redirect("/dashboard");
}

export async function register(formData: FormData): Promise<AuthResult> {
  const ip = await getClientIp();
  if (await isRateLimited(`auth-register:${ip}`, 5, 60_000)) {
    return { error: "Te veel pogingen. Probeer het over een minuut opnieuw." };
  }

  // Bèta: registratie is afgeschermd met een gedeelde uitnodigingscode.
  if (isBetaMode()) {
    const inviteCode = (formData.get("invite_code") as string | null)?.trim() ?? "";
    const expected = process.env.BETA_INVITE_CODE?.trim() ?? "";
    if (!expected) {
      return { error: "De bèta is nog niet opengesteld." };
    }
    if (inviteCode !== expected) {
      return { error: "Ongeldige uitnodigingscode voor de bèta." };
    }
  }

  const supabase = await createClient();

  const email = formData.get("email") as string;
  const password = formData.get("password") as string;
  const fullName = formData.get("full_name") as string;
  const studioName = formData.get("studio_name") as string;
  const referralCode = (formData.get("referral_code") as string | null)?.trim() || null;

  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      data: {
        full_name: fullName,
        studio_name: studioName,
      },
    },
  });

  if (error) {
    return { error: error.message };
  }

  // Registreer referral (async, foutvrij — referral mag registratie niet blokkeren)
  if (referralCode && data.user?.id) {
    try {
      const { registerReferralFromCode } = await import(
        "@/features/referrals/actions"
      );
      await registerReferralFromCode(data.user.id, referralCode);
    } catch {
      // stil falen: referral is bonus, geen blocker
    }
  }

  if (data.user?.id) {
    trackUserEvent(data.user.id, "registered");
  }

  const plan = formData.get("plan") as string | null;
  const planParam = plan ? `?plan=${plan}` : "";
  redirect(`/onboarding${planParam}`);
}

export async function requestPasswordReset(formData: FormData): Promise<AuthResult> {
  const ip = await getClientIp();
  if (await isRateLimited(`auth-reset:${ip}`, 3, 60_000)) {
    return { error: "Te veel pogingen. Probeer het over een minuut opnieuw." };
  }

  const supabase = await createClient();
  const email = formData.get("email") as string;

  const siteUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

  await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${siteUrl}/auth/callback?next=/reset-password`,
  });

  // Always return success to prevent email enumeration
  return { error: null };
}

export async function updatePassword(formData: FormData): Promise<AuthResult> {
  const supabase = await createClient();

  const password = formData.get("password") as string;
  const confirmPassword = formData.get("confirm_password") as string;

  if (!password || password.length < 6) {
    return { error: "Wachtwoord moet minimaal 6 tekens zijn." };
  }

  if (password !== confirmPassword) {
    return { error: "Wachtwoorden komen niet overeen." };
  }

  const { error } = await supabase.auth.updateUser({ password });

  if (error) {
    return { error: error.message };
  }

  return { error: null };
}

export async function completeOnboarding(
  formData: FormData
): Promise<AuthResult> {
  const supabase = await createClient();
  const plan = formData.get("plan") as string | null;

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "Niet ingelogd." };
  }

  // Copiloot: boekhouding blijft in Moneybird, VAT100 rekent mee.
  const isCopilot = formData.get("bookkeeping_mode") === "copilot";

  const estimatedIncomeRaw = formData.get("estimated_annual_income") as string;
  const estimatedIncome = estimatedIncomeRaw ? parseFloat(estimatedIncomeRaw) : null;

  const { error } = await supabase.from("profiles").upsert({
    id: user.id,
    full_name:
      (formData.get("full_name") as string) ||
      user.user_metadata?.full_name ||
      "",
    studio_name:
      (formData.get("studio_name") as string) ||
      user.user_metadata?.studio_name ||
      "",
    kvk_number: formData.get("kvk_number") as string,
    btw_number: formData.get("btw_number") as string,
    iban: formData.get("iban") as string,
    bic: formData.get("bic") as string,
    address: formData.get("address") as string,
    city: formData.get("city") as string,
    postal_code: formData.get("postal_code") as string,
    vat_frequency: (formData.get("vat_frequency") as string) || "quarterly",
    bookkeeping_start_date: (formData.get("bookkeeping_start_date") as string) || null,
    uses_kor: formData.get("uses_kor") === "true",
    estimated_annual_income: estimatedIncome !== null && !isNaN(estimatedIncome) ? estimatedIncome : null,
    meets_urencriterium: formData.get("meets_urencriterium") !== "false",
    bookkeeping_mode: isCopilot ? "copilot" : "native",
    copilot_provider: isCopilot ? "moneybird" : null,
    onboarding_completed_at: new Date().toISOString(),
  });

  if (error) {
    return { error: error.message };
  }

  trackUserEvent(user.id, "onboarding_completed");

  // Bèta: geen paywall — direct door naar het dashboard. Buiten de bèta
  // kiest de gebruiker eerst een abonnement.
  // Copiloot-gebruikers landen direct bij "Koppel Moneybird".
  const destination = isBetaMode()
    ? isCopilot
      ? "/dashboard/settings?moneybird=start#koppelingen"
      : "/dashboard"
    : `/abonnement/kies${plan ? `?plan=${plan}` : ""}`;
  redirect(destination);
}