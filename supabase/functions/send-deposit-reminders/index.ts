/**
 * Supabase Edge Function: send-deposit-reminders
 * Deploy:  supabase functions deploy send-deposit-reminders --no-verify-jwt
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM_EMAIL = Deno.env.get("FROM_EMAIL") ?? "bookings@vimen.app";
const APP_URL = Deno.env.get("APP_URL") ?? "https://vimen.app";
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const HOUR_MS = 3_600_000;
const REMIND_WINDOW_HOURS = 24;
const MAX_PER_RUN = 100;
const SEND_DELAY_MS = 600; // Resend limite le débit

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)
  );
const safeFromName = (s: unknown): string => String(s ?? "").replace(/[<>"\r\n]/g, "").trim() || "Vimen";
const safeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};
// Jamais de valeur encore chiffrée (« enc:v1:... ») dans un email
const ok = (v: unknown): string =>
  typeof v === "string" && v.trim() !== "" && !v.startsWith("enc:v1:") ? v.trim() : "";

type Action = "remind_client" | "alert_pro" | "none";

// Que faire pour cette réservation, à cet instant ?
export function classify(b: Row, now: number): Action {
  if (!b.deposit_due_at) return "none";
  const hoursLeft = (new Date(b.deposit_due_at).getTime() - now) / HOUR_MS;
  if (Number.isNaN(hoursLeft)) return "none";
  if (hoursLeft <= 0) return b.deposit_overdue_notified_at ? "none" : "alert_pro";
  if (hoursLeft <= REMIND_WINDOW_HOURS) return b.deposit_reminder_sent_at ? "none" : "remind_client";
  return "none";
}

const fmtDue = (iso: string, locale: string): string =>
  new Date(iso).toLocaleString(locale, {
    weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris",
  });

const reference = (bookingId: string): string => `ACOMPTE-${bookingId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

type Bank = { holder: string; iban: string; bic: string; show: boolean };
type Lang = "fr" | "en";
// Langue des emails : celle du compte du professionnel (comme les factures, les devis et les confirmations)
const langOf = (profile: Row): Lang => (profile?.language === "en" ? "en" : "fr");
const moneyFor = (n: number, lang: Lang): string => (lang === "fr" ? `${n.toFixed(2)} €` : `€${n.toFixed(2)}`);

// Bloc « comment payer » : lien Stripe, sinon virement, sinon contacter le professionnel
function paymentBlock(b: Row, profile: Row, bank: Bank | null, amount: string, lang: Lang): string {
  const L = (fr: string, en: string) => (lang === "fr" ? fr : en);
  if (b.stripe_payment_link_url) {
    return `<a style="display:block;background:#E8500A;color:#fff;text-decoration:none;padding:15px 28px;border-radius:10px;font-size:16px;font-weight:700;text-align:center;margin:22px 0 6px" href="${esc(b.stripe_payment_link_url)}">${L(`Régler l'acompte de ${esc(amount)}`, `Pay the ${esc(amount)} deposit`)}</a>`;
  }
  if (bank && bank.show && bank.iban) {
    const grouped = bank.iban.replace(/(.{4})/g, "$1 ").trim();
    return `<div style="background:#f8f7f5;border-radius:10px;padding:16px 18px;margin:20px 0;font-size:14px;line-height:1.8">
      <div style="font-weight:700;margin-bottom:6px">${L("Régler l'acompte par virement bancaire", "Pay the deposit by bank transfer")}</div>
      <div><b>${L("Montant :", "Amount:")}</b> ${esc(amount)}</div>
      ${bank.holder ? `<div><b>${L("Titulaire :", "Account holder:")}</b> ${esc(bank.holder)}</div>` : ""}
      <div><b>IBAN :</b> ${esc(grouped)}</div>
      ${bank.bic ? `<div><b>BIC :</b> ${esc(bank.bic)}</div>` : ""}
      <div><b>${L("Référence à indiquer :", "Reference to include:")}</b> ${esc(reference(String(b.id)))}</div>
    </div>`;
  }
  const contact = [profile.email, profile.phone].filter(Boolean).join(" · ");
  return `<p style="font-size:13px;color:#555;line-height:1.6;margin-top:6px">${L("Pour régler l'acompte, contactez", "To pay the deposit, please contact")} ${esc(profile.name ?? L("votre prestataire", "your provider"))}${contact ? ` : ${esc(contact)}` : ""}.</p>`;
}

const wrap = (inner: string, lang: Lang = "fr"): string => `<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/></head>
<body style="margin:0;padding:0;background:#f5f4f1;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#131211">
<div style="max-width:560px;margin:32px auto;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #e5e3de">
  <div style="background:#E8500A;padding:20px 32px"><div style="color:#fff;font-size:20px;font-weight:900">Vimen</div></div>
  <div style="padding:36px">${inner}</div>
  <div style="text-align:center;padding:18px;font-size:12px;color:#aaa;border-top:1px solid #eee">${lang === "fr" ? "Envoyé via" : "Sent via"} <a href="https://vimen.app" style="color:#E8500A;text-decoration:none">Vimen</a></div>
</div></body></html>`;

export function buildClientReminder(b: Row, profile: Row, bank: Bank | null): { subject: string; html: string } {
  const lang = langOf(profile);
  const L = (fr: string, en: string) => (lang === "fr" ? fr : en);
  const amount = moneyFor(Number(b.deposit_amount), lang);
  const due = fmtDue(b.deposit_due_at, lang === "fr" ? "fr-FR" : "en-GB");
  const service = b.service?.name ? String(b.service.name) : "";
  const provider = esc(profile.name ?? L("votre prestataire", "your provider"));
  const forService = service ? ` (<strong>${esc(service)}</strong>)` : "";
  const html = wrap(`
    <p style="font-size:15px;margin-bottom:16px">${L("Bonjour", "Hello")} ${esc(b.customer_name)},</p>
    <p style="font-size:14px;color:#555;line-height:1.6">${L(
      `Petit rappel : pour confirmer votre créneau${forService} avec ${provider}, l'acompte de <strong>${esc(amount)}</strong> doit être réglé <strong>avant le ${esc(due)}</strong>. Sans règlement dans ce délai, la réservation pourra être annulée.`,
      `A quick reminder: to confirm your slot${forService} with ${provider}, the <strong>${esc(amount)}</strong> deposit must be paid <strong>before ${esc(due)}</strong>. If it is not paid by then, the booking may be cancelled.`,
    )}</p>
    ${paymentBlock(b, profile, bank, amount, lang)}
    <p style="font-size:12px;color:#999;margin-top:18px">${L("Si vous avez déjà effectué le règlement, ignorez simplement ce message.", "If you have already paid, please ignore this message.")}</p>`, lang);
  const base = L("Rappel : acompte à régler", "Reminder: deposit due");
  return { subject: `${base}${service ? ` — ${service.replace(/[\r\n]/g, " ")}` : ""}`, html };
}

export function buildProAlert(b: Row, profile: Row): { subject: string; html: string } {
  const en = profile.language === "en";
  const amount = `${Number(b.deposit_amount).toFixed(2)} €`;
  const due = fmtDue(b.deposit_due_at, en ? "en-GB" : "fr-FR");
  const service = b.service?.name ? String(b.service.name) : "";
  const T = en
    ? {
        subject: `Deposit not received — ${b.customer_name ?? ""}`,
        intro: `The deposit for <strong>${esc(b.customer_name)}</strong>${service ? ` (${esc(service)})` : ""} has not been marked as received and the deadline has passed.`,
        amount: "Deposit", due: "Deadline was", ref: "Transfer reference",
        todo: "Open Vimen to mark it as received if the payment arrived, or to cancel the booking. Nothing is cancelled automatically.",
        cta: "Open Vimen",
      }
    : {
        subject: `Acompte non reçu — ${b.customer_name ?? ""}`,
        intro: `L'acompte de <strong>${esc(b.customer_name)}</strong>${service ? ` (${esc(service)})` : ""} n'est pas marqué comme reçu et le délai est dépassé.`,
        amount: "Acompte", due: "Date limite", ref: "Référence du virement",
        todo: "Ouvre Vimen pour le marquer comme reçu si le paiement est arrivé, ou pour annuler la réservation. Rien n'est annulé automatiquement.",
        cta: "Ouvrir Vimen",
      };
  const html = wrap(`
    <p style="font-size:14px;color:#555;line-height:1.6">${T.intro}</p>
    <div style="background:#f8f7f5;border-radius:10px;padding:16px 18px;margin:20px 0;font-size:14px;line-height:1.8">
      <div><b>${T.amount} :</b> ${esc(amount)}</div>
      <div><b>${T.due} :</b> ${esc(due)}</div>
      <div><b>${T.ref} :</b> ${esc(reference(String(b.id)))}</div>
    </div>
    <p style="font-size:13px;color:#555;line-height:1.6">${T.todo}</p>
    <a href="${esc(APP_URL)}" style="display:block;background:#E8500A;color:#fff;text-decoration:none;padding:14px 26px;border-radius:10px;font-size:15px;font-weight:700;text-align:center;margin:20px 0 4px">${T.cta}</a>`, en ? "en" : "fr");
  return { subject: T.subject.replace(/[<>\r\n]/g, " ").trim(), html };
}

async function sendEmail(args: { fromName: string; replyTo?: string; to: string; subject: string; html: string }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: `${safeFromName(args.fromName)} <${FROM_EMAIL}>`,
      to: [args.to],
      ...(args.replyTo ? { reply_to: args.replyTo } : {}),
      subject: args.subject,
      html: args.html,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Resend ${res.status}: ${JSON.stringify(err)}`);
  }
}

// Coordonnées bancaires déchiffrées ; null si illisibles (l'email renvoie alors vers le professionnel)
async function readBank(profileId: string): Promise<Bank | null> {
  try {
    const { data, error } = await supabase
      .from("profiles_decrypted")
      .select("bank_account_holder, iban, bic, show_iban_on_documents")
      .eq("id", profileId)
      .single();
    if (error) throw error;
    return {
      holder: ok(data?.bank_account_holder),
      iban: ok(data?.iban).replace(/\s+/g, "").toUpperCase(),
      bic: ok(data?.bic),
      show: data?.show_iban_on_documents !== false,
    };
  } catch (e) {
    console.error("send-deposit-reminders: coordonnées bancaires illisibles:", e instanceof Error ? e.message : e);
    return null;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!CRON_SECRET || !safeEqual(req.headers.get("Authorization") ?? "", `Bearer ${CRON_SECRET}`)) {
    return json({ error: "unauthorized" }, 401);
  }
  if (!RESEND_API_KEY) return json({ error: "RESEND_API_KEY non configuré" }, 500);

  let dryRun = false;
  try { dryRun = (await req.json())?.dryRun === true; } catch { /* corps vide */ }

  try {
    const now = Date.now();
    const { data: bookings, error } = await supabase
      .from("booking_requests")
      .select(
        "id, profile_id, customer_name, customer_email, deposit_amount, deposit_due_at, " +
          "deposit_reminder_sent_at, deposit_overdue_notified_at, stripe_payment_link_url, service:services(name)",
      )
      .eq("status", "accepted")
      .gt("deposit_amount", 0)
      .not("deposit_due_at", "is", null)
      .or("deposit_paid.is.null,deposit_paid.eq.false")
      .limit(300);
    if (error) throw error;

    const todo = ((bookings ?? []) as Row[])
      .map((b) => ({ b, action: classify(b, now) }))
      .filter((x) => x.action !== "none");

    const profileIds = [...new Set(todo.map((x) => String(x.b.profile_id)))];
    const profiles = new Map<string, Row>();
    if (profileIds.length) {
      const { data: ps, error: pErr } = await supabase
        .from("profiles").select("id, name, email, phone, language").in("id", profileIds);
      if (pErr) throw pErr;
      for (const p of (ps ?? []) as Row[]) profiles.set(String(p.id), p);
    }
    const banks = new Map<string, Bank | null>();

    let clientReminders = 0, proAlerts = 0, failed = 0, handled = 0;
    const details: Record<string, unknown>[] = [];

    for (const { b, action } of todo) {
      if (handled >= MAX_PER_RUN) break;
      const profile = profiles.get(String(b.profile_id));
      if (!profile) continue;

      try {
        if (action === "remind_client") {
          if (!b.customer_email) continue;
          if (!banks.has(profile.id)) banks.set(profile.id, b.stripe_payment_link_url ? null : await readBank(profile.id));
          const mail = buildClientReminder(b, profile, banks.get(profile.id) ?? null);
          if (!dryRun) {
            await sendEmail({ fromName: profile.name, replyTo: profile.email || undefined, to: b.customer_email, ...mail });
            await supabase.from("booking_requests").update({ deposit_reminder_sent_at: new Date().toISOString() }).eq("id", b.id);
            await sleep(SEND_DELAY_MS);
          }
          clientReminders++; handled++;
          details.push({ action, booking: b.id, to: b.customer_email });
        } else if (action === "alert_pro") {
          if (!profile.email) continue;
          const mail = buildProAlert(b, profile);
          if (!dryRun) {
            await sendEmail({ fromName: "Vimen", to: profile.email, ...mail });
            await supabase.from("booking_requests").update({ deposit_overdue_notified_at: new Date().toISOString() }).eq("id", b.id);
            await sleep(SEND_DELAY_MS);
          }
          proAlerts++; handled++;
          details.push({ action, booking: b.id, to: profile.email });
        }
      } catch (err) {
        failed++;
        console.error("send-deposit-reminders: échec", b.id, err instanceof Error ? err.message : err);
      }
    }

    console.log(`send-deposit-reminders: clientReminders=${clientReminders} proAlerts=${proAlerts} failed=${failed} dryRun=${dryRun}`);
    return json({ clientReminders, proAlerts, failed, dryRun, details });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("send-deposit-reminders error:", message);
    return json({ error: message }, 500);
  }
});