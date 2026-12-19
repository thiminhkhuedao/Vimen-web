/**
 * Supabase Edge Function: send-booking-cancellation
 * Deploy:   supabase functions deploy send-booking-cancellation --no-verify-jwt
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { verifyToken } from "https://esm.sh/@clerk/backend@1";
import { corsHeaders, handleCors, readJsonWithLimit } from "../_shared/cors.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const CLERK_SECRET_KEY = Deno.env.get("CLERK_SECRET_KEY");
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM_EMAIL = Deno.env.get("FROM_EMAIL") ?? "bookings@vimen.app";

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)
  );
const safeFromName = (s: unknown): string => String(s ?? "").replace(/[<>"\r\n]/g, "").trim() || "Vimen";

async function getVerifiedProfileId(req: Request): Promise<string> {
  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) throw new Error("Token de session manquant");
  if (!CLERK_SECRET_KEY) throw new Error("CLERK_SECRET_KEY non configuré côté serveur");
  const payload = await verifyToken(token, { secretKey: CLERK_SECRET_KEY });
  const { data: profile, error } = await supabase
    .from("profiles").select("id").eq("clerk_id", payload.sub).single();
  if (error || !profile) throw new Error("Profil introuvable");
  return profile.id;
}

type Lang = "fr" | "en";

type CancellationArgs = {
  lang: Lang;
  customerName: string;
  providerName: string;
  serviceName: string;
  dateLabel: string;
  depositPaid: boolean;
  contactLine: string;
};

export function cancellationSubject(a: { lang: Lang; serviceName: string }): string {
  const base = a.lang === "fr" ? "Réservation annulée" : "Booking cancelled";
  return `${base}${a.serviceName ? ` — ${a.serviceName.replace(/[\r\n]/g, " ")}` : ""}`;
}

export function buildCancellationHtml(a: CancellationArgs): string {
  const L = (fr: string, en: string) => (a.lang === "fr" ? fr : en);
  const provider = esc(a.providerName);
  const forService = a.serviceName ? ` ${L("pour", "for")} <strong>${esc(a.serviceName)}</strong>` : "";
  const onDate = a.dateLabel ? ` ${L("du", "on")} ${esc(a.dateLabel)}` : "";
  return `<!DOCTYPE html>
<html lang="${a.lang}"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/></head>
<body style="margin:0;padding:0;background:#f5f4f1;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#131211">
<div style="max-width:560px;margin:32px auto;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #e5e3de">
  <div style="background:#E8500A;padding:20px 32px"><div style="color:#fff;font-size:20px;font-weight:900">Vimen</div></div>
  <div style="padding:36px">
    <p style="font-size:15px;margin-bottom:16px">${L("Bonjour", "Hello")} ${esc(a.customerName)},</p>
    <p style="font-size:14px;color:#555;line-height:1.6">${L(
      `${provider} a dû annuler votre réservation${forService}${onDate}. Nous sommes désolés pour la gêne occasionnée.`,
      `${provider} has had to cancel your booking${forService}${onDate}. We are sorry for the inconvenience.`,
    )}</p>
    ${a.depositPaid ? `<div style="background:#f8f7f5;border-radius:10px;padding:16px 18px;margin:20px 0;font-size:14px;line-height:1.6">${L(
      `Vous aviez déjà versé un acompte : ${provider} vous contactera pour son remboursement.`,
      `You had already paid a deposit: ${provider} will contact you about the refund.`,
    )}</div>` : ""}
    ${a.contactLine ? `<p style="font-size:13px;color:#555;line-height:1.6;margin-top:10px">${L("Une question ? Contactez", "Any questions? Contact")} ${provider} : ${esc(a.contactLine)}.</p>` : ""}
  </div>
  <div style="text-align:center;padding:18px;font-size:12px;color:#aaa;border-top:1px solid #eee">${L("Envoyé via", "Sent via")} <a href="https://vimen.app" style="color:#E8500A;text-decoration:none">Vimen</a></div>
</div></body></html>`;
}

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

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
      .select("*, service:services(name)")
      .eq("id", bookingRequestId)
      .single<Row>();
    if (bErr || !booking) return json({ error: "Réservation introuvable" }, 404);
    if (booking.profile_id !== callerProfileId) return json({ error: "Réservation introuvable" }, 404);
    if (booking.status !== "accepted") {
      return json({ error: "Seules les réservations acceptées peuvent être annulées" }, 400);
    }

    const { data: updated, error: uErr } = await supabase
      .from("booking_requests")
      .update({ status: "declined" })
      .eq("id", bookingRequestId)
      .select()
      .single();
    if (uErr || !updated) throw new Error(uErr?.message ?? "Annulation impossible");

    const { data: profile } = await supabase
      .from("profiles")
      .select("name, email, phone, language")
      .eq("id", callerProfileId)
      .single();

    const lang: Lang = profile?.language === "en" ? "en" : "fr";
    const locale = lang === "fr" ? "fr-FR" : "en-GB";
    const depositPaid = Boolean(booking.deposit_paid);

    let emailSent = false;
    if (!booking.customer_email) {
      console.error("send-booking-cancellation: pas d'adresse email pour ce client, aucun email envoyé");
    } else if (!RESEND_API_KEY) {
      console.error("send-booking-cancellation: RESEND_API_KEY non configuré, email non envoyé");
    } else {
      const serviceName = booking.service?.name ? String(booking.service.name) : "";
      const dateLabel = booking.preferred_date
        ? new Date(booking.preferred_date).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" })
        : "";
      const html = buildCancellationHtml({
        lang,
        customerName: String(booking.customer_name ?? ""),
        providerName: profile?.name ?? (lang === "fr" ? "Votre prestataire" : "Your provider"),
        serviceName,
        dateLabel,
        depositPaid,
        contactLine: [profile?.email, profile?.phone].filter(Boolean).join(" · "),
      });
      const replyTo = profile?.email?.trim();
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: `${safeFromName(profile?.name)} <${FROM_EMAIL}>`,
          to: [booking.customer_email],
          ...(replyTo ? { reply_to: replyTo } : {}),
          subject: cancellationSubject({ lang, serviceName }),
          html,
        }),
      });
      if (res.ok) {
        emailSent = true;
      } else {
        const err = await res.json().catch(() => ({}));
        console.error("send-booking-cancellation: Resend error", err);
      }
    }

    return json({ success: true, booking: updated, emailSent, depositPaid });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("send-booking-cancellation error:", message);
    return json({ error: message }, 500);
  }
});