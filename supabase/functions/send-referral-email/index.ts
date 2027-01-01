// supabase/functions/send-referral-email/index.ts
//
// Envoie l'email d'invitation de parrainage via Resend.
//
// Déploiement (dépôt web) :
//   npx supabase functions deploy send-referral-email --project-ref <ref>

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const APP_URL = (Deno.env.get("APP_URL") ?? "https://vimen.app").replace(/\/+$/, "");
const FROM_EMAIL = Deno.env.get("FROM_EMAIL") ?? Deno.env.get("REFERRAL_FROM_EMAIL") ?? "noreply@vimen.app";
const FROM_NAME = Deno.env.get("FROM_NAME") ?? "Vimen";

const MAX_BODY_BYTES = 2 * 1024;
const DAILY_LIMIT = 20;

// ── CORS (l'app mobile n'envoie pas d'Origin ; seuls les navigateurs sont concernés) ──
const ALLOWED_ORIGINS = ["https://vimen.app", "https://www.vimen.app", "http://localhost:5173"];

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "";
  const allowed = ALLOWED_ORIGINS.includes(origin) || /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin);
  return {
    "Access-Control-Allow-Origin": allowed ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

// Lit le body en coupant court au-delà de maxBytes (ne se fie pas à Content-Length).
async function readJsonWithLimit(req: Request, maxBytes: number): Promise<{ data: unknown; error: string | null }> {
  if (!req.body) return { data: null, error: "empty_body" };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel();
      return { data: null, error: "payload_too_large" };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { data: JSON.parse(new TextDecoder().decode(bytes)), error: null };
  } catch {
    return { data: null, error: "invalid_json" };
  }
}

// ── Helpers ──────────────────────────────────────────────────────────
// Protège les caractères spéciaux de LIKE (« _ » est très courant dans une adresse email).
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Nom affiché dans le champ "From" : on retire ce qui pourrait casser l'en-tête.
function safeDisplayName(value: string): string {
  return value.replace(/[<>"\r\n]/g, "").trim().slice(0, 60) || "Vimen";
}

const COPY = {
  fr: {
    subject: (name: string) => `${name} vous invite à essayer Vimen`,
    hello: (name: string) => (name ? `Bonjour ${name},` : "Bonjour,"),
    intro: (referrer: string) =>
      `${referrer} utilise Vimen pour gérer ses clients, ses devis, ses factures et ses rendez-vous, et pense que cela pourrait aussi vous être utile.`,
    free: "C'est gratuit et cela ne prend que quelques minutes.",
    button: "Créer mon compte",
    fallback: "Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :",
    footer: (referrer: string) =>
      `Vous recevez cet email parce que ${referrer} vous a invité. Si vous ne le connaissez pas, ignorez simplement ce message.`,
  },
  en: {
    subject: (name: string) => `${name} invites you to try Vimen`,
    hello: (name: string) => (name ? `Hi ${name},` : "Hi,"),
    intro: (referrer: string) =>
      `${referrer} uses Vimen to manage clients, quotes, invoices and appointments, and thinks it could be useful to you too.`,
    free: "It's free and only takes a few minutes.",
    button: "Create my account",
    fallback: "If the button doesn't work, copy this link into your browser:",
    footer: (referrer: string) =>
      `You are receiving this email because ${referrer} invited you. If you don't know them, you can simply ignore this message.`,
  },
};

function buildHtml(c: typeof COPY.fr, args: { referredName: string; referrerName: string; url: string }): string {
  const url = esc(args.url);
  return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background:#f5f4f1;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#131211;">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;padding:32px;">
    <div style="font-size:22px;font-weight:800;color:#e8500a;margin-bottom:20px;">vimen</div>
    <p style="font-size:16px;line-height:1.6;margin:0 0 14px;">${esc(c.hello(args.referredName))}</p>
    <p style="font-size:16px;line-height:1.6;margin:0 0 14px;">${esc(c.intro(args.referrerName))}</p>
    <p style="font-size:16px;line-height:1.6;margin:0 0 24px;">${esc(c.free)}</p>
    <p style="margin:0 0 24px;">
      <a href="${url}" style="display:inline-block;background:#e8500a;color:#ffffff;text-decoration:none;font-weight:700;font-size:16px;padding:14px 28px;border-radius:999px;">${esc(c.button)}</a>
    </p>
    <p style="font-size:13px;line-height:1.6;color:#6b6460;margin:0 0 6px;">${esc(c.fallback)}</p>
    <p style="font-size:13px;line-height:1.6;margin:0 0 24px;word-break:break-all;"><a href="${url}" style="color:#e8500a;">${url}</a></p>
    <p style="font-size:12px;line-height:1.6;color:#8a847f;margin:0;border-top:1px solid #e5e3de;padding-top:16px;">${esc(c.footer(args.referrerName))}</p>
  </div>
</body>
</html>`;
}

type ReferralRow = {
  id: string;
  referrer_id: string;
  referral_code: string;
  referred_email: string | null;
  referred_name: string | null;
  status: string;
};

type ProfileRow = { name: string | null; email: string | null; language: string | null };

// ── Handler ──────────────────────────────────────────────────────────
Deno.serve(async (req: Request) => {
  const cors = corsHeaders(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });

  const json = (body: Record<string, unknown>, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, "Content-Type": "application/json" },
    });

  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    if (!RESEND_API_KEY) {
      return json({ error: "Envoi d'emails non configuré (secret RESEND_API_KEY manquant)" }, 503);
    }

    // 1. Qui appelle ? Sans jeton, rien ne passe.
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!/^Bearer\s+\S+/i.test(authHeader)) {
      return json({ error: "Non authentifié" }, 401);
    }

    // 2. Quelle invitation ? C'est le seul champ accepté du client.
    const { data: raw, error: bodyError } = await readJsonWithLimit(req, MAX_BODY_BYTES);
    if (bodyError) return json({ error: bodyError }, bodyError === "payload_too_large" ? 413 : 400);
    const code = (raw as { referralCode?: unknown } | null)?.referralCode;
    if (typeof code !== "string" || !/^[A-Za-z0-9-]{4,32}$/.test(code)) {
      return json({ error: "Code d'invitation invalide" }, 400);
    }

    // 3. Relecture avec le jeton de l'utilisateur : RLS ne renvoie l'invitation
    //    que si elle appartient bien à l'appelant.
    const db = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false },
    });
    const { data: refData, error: refError } = await db
      .from("referrals")
      .select("id, referrer_id, referral_code, referred_email, referred_name, status")
      .eq("referral_code", code)
      .single();
    if (refError || !refData) return json({ error: "Invitation introuvable" }, 404);
    const referral = refData as ReferralRow;

    const to = referral.referred_email?.trim() ?? "";
    if (!to) return json({ error: "Cette invitation n'a pas d'adresse email" }, 400);
    if (referral.status !== "pending") return json({ error: "Cette personne est déjà inscrite" }, 409);

    const { data: profData } = await db
      .from("profiles")
      .select("name, email, language")
      .eq("id", referral.referrer_id)
      .single();
    const profile = (profData ?? null) as ProfileRow | null;

    // 4. Plafond quotidien par professionnel.
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
    const bucket = `referral_email:${referral.referrer_id}`;
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count } = await admin
      .from("rate_limit_events")
      .select("*", { count: "exact", head: true })
      .eq("bucket_key", bucket)
      .gte("created_at", since);
    if ((count ?? 0) >= DAILY_LIMIT) {
      return json({ error: "Limite quotidienne d'invitations atteinte, réessayez demain" }, 429);
    }

    // 5. Cette adresse a-t-elle déjà un compte ? Si oui, on n'envoie rien (inutile et
    //    importun), mais la réponse est identique à un envoi réussi. Chaque appel est compté
    //    dans la limite quotidienne, même si rien n'est envoyé.
    await admin.from("rate_limit_events").insert({ bucket_key: bucket, action: "send_referral_email" });
    const { count: accounts } = await admin
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .ilike("email", escapeLike(to));
    if ((accounts ?? 0) > 0) {
      // Délai comparable à un vrai envoi, pour ne pas trahir la différence par le temps de réponse.
      await new Promise((resolve) => setTimeout(resolve, 400 + Math.random() * 500));
      return json({ success: true }, 200);
    }

    // 6. Composition : tout vient de la base, rien du body.
    const c = profile?.language === "fr" ? COPY.fr : COPY.en;
    const referrerName = profile?.name?.trim() || "Un professionnel";
    const url = `${APP_URL}/?signup=1&ref=${encodeURIComponent(referral.referral_code)}`;
    const html = buildHtml(c, {
      referredName: referral.referred_name?.trim() ?? "",
      referrerName,
      url,
    });

    const replyTo = profile?.email?.trim();
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: `${safeDisplayName(referrerName)} via ${safeDisplayName(FROM_NAME)} <${FROM_EMAIL}>`,
        to: [to],
        ...(replyTo ? { reply_to: replyTo } : {}),
        subject: c.subject(referrerName.replace(/[\r\n]/g, " ")),
        html,
      }),
    });

    if (!res.ok) {
      const detail = await res.json().catch(() => ({}));
      const message = (detail as { message?: string }).message ?? `Resend ${res.status}`;
      console.error("send-referral-email: Resend error:", message);
      return json({ error: `Envoi impossible : ${message}` }, 502);
    }

    return json({ success: true }, 200);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("send-referral-email error:", message);
    return json({ error: message }, 500);
  }
});