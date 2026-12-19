/**
 * Supabase Edge Function: send-booking-confirmation
 *
 * Deploy:   supabase functions deploy send-booking-confirmation
 * Secrets:  STRIPE_SECRET_KEY, RESEND_API_KEY, APP_URL, CLERK_SECRET_KEY
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { verifyToken } from "https://esm.sh/@clerk/backend@1";
import { corsHeaders, handleCors, readJsonWithLimit } from "../_shared/cors.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const CLERK_SECRET_KEY = Deno.env.get("CLERK_SECRET_KEY");
const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM_EMAIL = Deno.env.get("FROM_EMAIL") ?? "bookings@vimen.app";
const APP_URL = Deno.env.get("APP_URL") ?? "https://vimen.app";
// Délai laissé au client pour régler l'acompte (modifiable : supabase secrets set DEPOSIT_DEADLINE_HOURS=48)
const DEPOSIT_DEADLINE_HOURS = Number(Deno.env.get("DEPOSIT_DEADLINE_HOURS") ?? 72) || 72;

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

// Échappe le HTML : customer_name vient du formulaire public, donc
// n'importe qui peut y mettre du code qui finirait dans l'email.
const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)
  );

// Nom d'expéditeur sûr pour l'en-tête From (pas de chevrons, guillemets
// ni retours à la ligne qui permettraient d'injecter un autre destinataire).
const safeFromName = (s: unknown): string =>
  String(s ?? "").replace(/[<>"\r\n]/g, "").trim() || "Vimen";

async function getVerifiedProfileId(req: Request): Promise<string> {
  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) throw new Error("Token de session manquant");
  if (!CLERK_SECRET_KEY) throw new Error("CLERK_SECRET_KEY non configuré côté serveur");

  const payload = await verifyToken(token, { secretKey: CLERK_SECRET_KEY });
  const clerkId = payload.sub;

  const { data: profile, error } = await supabase
    .from("profiles").select("id").eq("clerk_id", clerkId).single();
  if (error || !profile) throw new Error("Profil introuvable");
  return profile.id;
}

function toStripeParams(obj: unknown, prefix = ""): [string, string][] {
  const pairs: [string, string][] = [];
  if (obj === null || obj === undefined) return pairs;
  if (Array.isArray(obj)) {
    obj.forEach((item, i) => pairs.push(...toStripeParams(item, `${prefix}[${i}]`)));
    return pairs;
  }
  if (typeof obj === "object") {
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      pairs.push(...toStripeParams(value, prefix ? `${prefix}[${key}]` : key));
    }
    return pairs;
  }
  pairs.push([prefix, String(obj)]);
  return pairs;
}

async function stripeRequest(path: string, body: Record<string, unknown>, connectedAccountId: string) {
  const params = new URLSearchParams(toStripeParams(body));
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      "Stripe-Account": connectedAccountId, // charge directe sur le compte du pro, jamais sur celui de Vimen
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json?.error?.message ?? `Stripe API error (${res.status})`);
  return json;
}

// deno-lint-ignore no-explicit-any
type BookingRow = Record<string, any> & {
  service: {
    name: string | null;
    price: number | null;
    deposit_enabled: boolean | null;
    deposit_type: string | null;
    deposit_amount: number | null;
  } | null;
};

type Lang = "fr" | "en";

type ConfirmationArgs = {
  lang: Lang;
  customerName: string;
  providerName: string;
  serviceName: string;
  dateLabel: string;
  depositDue: boolean;
  depositAmount: number | null;
  dueLabel: string;
  depositLinkUrl: string | null;
  bankTransferShown: boolean;
  holder: string;
  ibanGrouped: string;
  bic: string;
  reference: string;
  needsBankInfo: boolean;
  contactLine: string;
};

const moneyFor = (n: number, lang: Lang): string => (lang === "fr" ? `${n.toFixed(2)} €` : `€${n.toFixed(2)}`);

// Sujet de l'email : dans la langue du compte du professionnel
function confirmationSubject(a: { lang: Lang; depositDue: boolean; serviceName: string }): string {
  const L = (fr: string, en: string) => (a.lang === "fr" ? fr : en);
  const base = a.depositDue
    ? L("Demande acceptée — acompte à régler", "Request accepted — deposit to pay")
    : L("Réservation confirmée", "Booking confirmed");
  return `${base}${a.serviceName ? ` — ${a.serviceName.replace(/[\r\n]/g, " ")}` : ""}`;
}

function buildConfirmationHtml(a: ConfirmationArgs): string {
  const L = (fr: string, en: string) => (a.lang === "fr" ? fr : en);
  const amount = a.depositAmount ? moneyFor(a.depositAmount, a.lang) : "";
  const forService = a.serviceName ? ` ${L("pour", "for")} <strong>${esc(a.serviceName)}</strong>` : "";
  const provider = esc(a.providerName);

  const intro = a.depositDue
    ? L(
        `${provider} a accepté votre demande de réservation${forService}. <strong>Pour confirmer votre créneau, merci de régler l'acompte${a.dueLabel ? ` avant le ${esc(a.dueLabel)}` : ""}.</strong> Sans règlement dans ce délai, la réservation pourra être annulée.`,
        `${provider} has accepted your booking request${forService}. <strong>To confirm your slot, please pay the deposit${a.dueLabel ? ` before ${esc(a.dueLabel)}` : ""}.</strong> If it is not paid by then, the booking may be cancelled.`,
      )
    : L(
        `Bonne nouvelle : ${provider} a confirmé votre réservation${forService}.`,
        `Good news: ${provider} has confirmed your booking${forService}.`,
      );

  return `<!DOCTYPE html>
<html lang="${a.lang}">
<head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f5f4f1;color:#131211}
  .wrap{max-width:560px;margin:32px auto;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #e5e3de}
  .top{background:#E8500A;padding:20px 32px}
  .logo{color:#fff;font-size:20px;font-weight:900;letter-spacing:-0.5px}
  .body{padding:36px}
  .detail{background:#f8f7f5;border-radius:10px;padding:16px 18px;margin:20px 0;font-size:14px;line-height:1.8}
  .cta-btn{display:block;background:#E8500A;color:#fff;text-decoration:none;padding:15px 28px;border-radius:10px;font-size:16px;font-weight:700;text-align:center;margin:22px 0 6px}
  .footer{text-align:center;padding:18px;font-size:12px;color:#aaa;border-top:1px solid #eee}
</style></head>
<body>
<div class="wrap">
  <div class="top"><div class="logo">Vimen</div></div>
  <div class="body">
    <p style="font-size:15px;margin-bottom:16px">${L("Bonjour", "Hello")} ${esc(a.customerName)},</p>
    <p style="font-size:14px;color:#555;line-height:1.6">${intro}</p>
    <div class="detail">
      ${a.dateLabel ? `<div><b>${L("Date :", "Date:")}</b> ${esc(a.dateLabel)}</div>` : ""}
      ${amount ? `<div><b>${L("Acompte demandé :", "Deposit requested:")}</b> ${esc(amount)}</div>` : ""}
      ${a.dueLabel ? `<div><b>${L("À régler avant le :", "To be paid before:")}</b> ${esc(a.dueLabel)}</div>` : ""}
    </div>
    ${a.depositLinkUrl ? `<a class="cta-btn" href="${esc(a.depositLinkUrl)}">${L(`Régler l'acompte de ${esc(amount)}`, `Pay the ${esc(amount)} deposit`)}</a>
    <p style="font-size:12px;color:#999;text-align:center">${L("Paiement sécurisé par carte via Stripe.", "Secure card payment via Stripe.")}</p>` : ""}
    ${a.bankTransferShown ? `<div class="detail">
      <div style="font-weight:700;margin-bottom:6px">${L("Régler l'acompte par virement bancaire", "Pay the deposit by bank transfer")}</div>
      <div><b>${L("Montant :", "Amount:")}</b> ${esc(amount)}</div>
      ${a.holder ? `<div><b>${L("Titulaire :", "Account holder:")}</b> ${esc(a.holder)}</div>` : ""}
      <div><b>IBAN :</b> ${esc(a.ibanGrouped)}</div>
      ${a.bic ? `<div><b>BIC :</b> ${esc(a.bic)}</div>` : ""}
      <div><b>${L("Référence à indiquer :", "Reference to include:")}</b> ${esc(a.reference)}</div>
    </div>
    <p style="font-size:12px;color:#999">${L("Merci d'indiquer cette référence dans le libellé de votre virement.", "Please include this reference in your transfer description.")}</p>` : ""}
    ${a.needsBankInfo && !a.bankTransferShown ? `<p style="font-size:13px;color:#555;line-height:1.6;margin-top:6px">${L("Pour régler l'acompte, contactez", "To pay the deposit, please contact")} ${provider}${a.contactLine ? ` : ${esc(a.contactLine)}` : ""}.</p>` : ""}
  </div>
  <div class="footer">${L("Envoyé via", "Sent via")} <a href="https://vimen.app" style="color:#E8500A;text-decoration:none">Vimen</a></div>
</div>
</body></html>`;
}

Deno.serve(async (req: Request) => {
  const preflight = handleCors(req);
  if (preflight) return preflight;

  const json = (body: Record<string, unknown>, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders(req), "Content-Type": "application/json" },
    });

  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const callerProfileId = await getVerifiedProfileId(req);

    const { data: bodyRaw, error: sizeError } = await readJsonWithLimit(req, 5 * 1024);
    if (sizeError) return json({ error: sizeError }, sizeError === "payload_too_large" ? 413 : 400);
    const { bookingRequestId } = bodyRaw as { bookingRequestId?: unknown };
    if (typeof bookingRequestId !== "string" || !bookingRequestId) {
      return json({ error: "bookingRequestId requis" }, 400);
    }

    const { data: booking, error: bErr } = await supabase
      .from("booking_requests")
      .select("*, service:services(name, price, deposit_enabled, deposit_type, deposit_amount)")
      .eq("id", bookingRequestId)
      .single<BookingRow>();

    if (bErr || !booking) return json({ error: "Réservation introuvable" }, 404);
    if (booking.profile_id !== callerProfileId) return json({ error: "Réservation introuvable" }, 404);
    if (!booking.customer_email) return json({ error: "Ce client n'a pas d'adresse email" }, 400);

    const { data: profile } = await supabase
      .from("profiles")
      .select("name, trade, email, phone, language, stripe_account_id")
      .eq("id", callerProfileId)
      .single();

    // Langue des emails : celle du compte du professionnel (comme les factures et les devis)
    const lang: Lang = profile?.language === "en" ? "en" : "fr";
    const locale = lang === "fr" ? "fr-FR" : "en-GB";

    const service = booking.service;
    const depositEnabled = Boolean(service?.deposit_enabled);
    let depositAmount: number | null = null;
    let depositLinkUrl: string | null = null;
    let depositLinkCreated = false;
    let stripeNotConnected = false;
    let depositDueAt: Date | null = null;

    if (service && depositEnabled) {
      const basePrice = Number(booking.quoted_price ?? service.price ?? 0);
      depositAmount = service.deposit_type === "percent"
        ? Math.round(basePrice * (Number(service.deposit_amount) / 100) * 100) / 100
        : Number(service.deposit_amount);

      // Montant dû mémorisé même sans Stripe : c'est lui qui permet ensuite de marquer
      // l'acompte comme reçu (virement) depuis la liste des réservations.
      if (Number.isFinite(depositAmount) && depositAmount > 0) {
        depositDueAt = new Date(Date.now() + DEPOSIT_DEADLINE_HOURS * 3_600_000);
        await supabase.from("booking_requests").update({
          deposit_amount: depositAmount,
          deposit_due_at: depositDueAt.toISOString(),
          deposit_reminder_sent_at: null,
          deposit_overdue_notified_at: null,
        }).eq("id", bookingRequestId);
      }

      if (profile?.stripe_account_id && depositAmount > 0) {
        const amountPence = Math.round(depositAmount * 100);
        const link = await stripeRequest("payment_links", {
          line_items: [{
            price_data: {
              currency: "eur",
              product_data: {
                name: `Acompte — ${service.name}`,
                description: `Acompte pour votre réservation avec ${profile?.name ?? ""}`,
              },
              unit_amount: amountPence,
            },
            quantity: 1,
          }],
          after_completion: {
            type: "redirect",
            redirect: { url: `${APP_URL}/booking-confirmed?booking=${bookingRequestId}` },
          },
          metadata: {
            booking_request_id: bookingRequestId,
            profile_id: callerProfileId,
            client_name: booking.customer_name ?? "",
            client_email: booking.customer_email ?? "",
          },
        }, profile.stripe_account_id);

        depositLinkUrl = link.url;
        depositLinkCreated = true;

        await supabase.from("booking_requests").update({
          deposit_amount: depositAmount,
          stripe_payment_link_url: link.url,
          stripe_payment_link_id: link.id,
        }).eq("id", bookingRequestId);
      } else if (!profile?.stripe_account_id) {
        stripeNotConnected = true;
      }
    }

    // Acompte à régler mais pas de lien Stripe : on indique au client comment payer par virement.
    const depositDue = Boolean(depositAmount && depositAmount > 0);
    const needsBankInfo = depositDue && !depositLinkUrl;
    // Jamais de valeur encore chiffrée (« enc:v1:... ») dans un email.
    const ok = (v: unknown): string =>
      typeof v === "string" && v.trim() !== "" && !v.startsWith("enc:v1:") ? v.trim() : "";
    let holder = "", iban = "", bic = "";
    let showBank = true;
    if (needsBankInfo) {
      try {
        const { data: bank, error: bankErr } = await supabase
          .from("profiles_decrypted")
          .select("bank_account_holder, iban, bic, show_iban_on_documents")
          .eq("id", callerProfileId)
          .single();
        if (bankErr) throw bankErr;
        showBank = bank?.show_iban_on_documents !== false; // réglage « afficher l'IBAN sur mes documents »
        holder = ok(bank?.bank_account_holder);
        iban = ok(bank?.iban).replace(/\s+/g, "").toUpperCase();
        bic = ok(bank?.bic);
      } catch (e) {
        console.error("send-booking-confirmation: coordonnées bancaires illisibles:", e instanceof Error ? e.message : e);
      }
    }
    const bankTransferShown = needsBankInfo && showBank && iban !== "";
    const reference = `ACOMPTE-${bookingRequestId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const ibanGrouped = iban.replace(/(.{4})/g, "$1 ").trim();
    const contactLine = [profile?.email, profile?.phone].filter(Boolean).join(" · ");
    const dueLabel = depositDueAt
      ? depositDueAt.toLocaleString(locale, { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" })
      : "";

    const dateLabel = booking.preferred_date
      ? new Date(booking.preferred_date).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" })
      : "";

    const html = buildConfirmationHtml({
      lang,
      customerName: String(booking.customer_name ?? ""),
      providerName: profile?.name ?? (lang === "fr" ? "Votre prestataire" : "Your provider"),
      serviceName: service?.name ? String(service.name) : "",
      dateLabel,
      depositDue,
      depositAmount,
      dueLabel,
      depositLinkUrl,
      bankTransferShown,
      holder,
      ibanGrouped,
      bic,
      reference,
      needsBankInfo,
      contactLine,
    });

    let emailSent = false;

    if (!RESEND_API_KEY) {
      console.error("send-booking-confirmation: RESEND_API_KEY non configuré, email non envoyé");
    } else {
      const emailRes = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: `${safeFromName(profile?.name)} <${FROM_EMAIL}>`,
          to: [booking.customer_email],
          subject: confirmationSubject({ lang, depositDue, serviceName: service?.name ? String(service.name) : "" }),
          html,
        }),
      });
      if (emailRes.ok) {
        emailSent = true;
      } else {
        const errBody = await emailRes.json().catch(() => ({}));
        console.error("send-booking-confirmation: Resend error", errBody);
      }
    }

    return json({
      success: true,
      depositRequired: depositEnabled,
      depositDue,
      depositDueAt: depositDueAt ? depositDueAt.toISOString() : null,
      depositLinkCreated,
      bankTransferShown,
      stripeNotConnected,
      emailSent,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("send-booking-confirmation error:", message);
    return json({ error: message }, 500);
  }
});