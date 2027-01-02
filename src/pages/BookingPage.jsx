// src/pages/BookingPage.jsx
import { useState, useEffect, useCallback } from "react";
import { toast } from "react-hot-toast";
import { T } from "../styles/tokens";
import { getBookingRequests, updateBookingStatus, submitBookingRequest, createClient, createJob } from "../lib/db";
import { supabase } from "../lib/supabase";
import { useAuth } from "@clerk/clerk-react";
import { getTerms, getVerticalColor, getVerticalForProfession, getProfessionLabel } from "../lib/professions.js";
import { useTranslation } from "../i18n/index.js";
import {
  PageShell, Card, Btn, Badge,
  Field, SectionTitle, Avatar, Empty,
  Skeleton, Spinner, ErrorBox, Modal, Textarea
} from "../components/UI";
import { ErrorBoundary } from "../components/ErrorBoundary";
import ServiceEditor from "../components/ServiceEditor";
import { formatCurrency } from "../lib/currency.js";

const fmtDate = d => { 
  try { 
    return new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }); 
  } catch { 
    return d || ""; 
  } 
};

function copyToClipboard(text) {
  if (navigator?.clipboard?.writeText) {
    return navigator.clipboard.writeText(text);
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    document.execCommand("copy");
    document.body.removeChild(el);
    return Promise.resolve();
  } catch (err) {
    return Promise.reject(err);
  }
}

// Textes affichés tant que les clés n'existent pas dans les fichiers de langue (src/i18n/fr.js et en.js).
const FALLBACK_TEXT = {
  fr: {
    "booking.declineModalTitle": "Refuser cette demande",
    "booking.declineMessageLabel": "Message pour le client (facultatif)",
    "booking.declineMessagePlaceholder": "Ex. Je suis complet ce jour-là, n'hésitez pas à choisir un autre créneau.",
    "booking.declineMessageHint": "Le client reçoit un email avec ce message et un lien vers ta page de réservation.",
    "booking.declineNoEmail": "Ce client n'a pas laissé d'adresse email : il ne peut pas être prévenu.",
    "booking.declineSilently": "Refuser sans prévenir",
    "booking.declineAndNotify": "Refuser et prévenir le client",
    "booking.declineEmailSentToast": "Le client a été prévenu par email.",
    "booking.declineEmailNotSentToast": "Demande refusée, mais l'email n'a pas pu être envoyé au client.",
    "booking.confirmationEmailNotSentToast": "Réservation acceptée, mais l'email de confirmation n'a pas pu être envoyé au client.",
  },
  en: {
    "booking.declineModalTitle": "Decline this request",
    "booking.declineMessageLabel": "Message for the client (optional)",
    "booking.declineMessagePlaceholder": "E.g. I'm fully booked that day, feel free to pick another time.",
    "booking.declineMessageHint": "The client receives an email with this message and a link to your booking page.",
    "booking.declineNoEmail": "This client didn't leave an email address, so they can't be notified.",
    "booking.declineSilently": "Decline without notifying",
    "booking.declineAndNotify": "Decline and notify the client",
    "booking.declineEmailSentToast": "The client has been notified by email.",
    "booking.declineEmailNotSentToast": "Request declined, but the email couldn't be sent to the client.",
    "booking.confirmationEmailNotSentToast": "Booking accepted, but the confirmation email couldn't be sent to the client.",
  },
};

export default function BookingPage({ profile }) {
  const { t, lang } = useTranslation();
  // Quand une clé de traduction n'existe pas encore, t() renvoie la clé elle-même (ex. « booking.declineModalTitle »)
  // et ignore le texte de secours : tf() détecte ce cas et affiche le texte de secours à la place.
  const tf = (key, fallback) => {
    const v = t(key);
    if (v && v !== key) return v;
    return FALLBACK_TEXT[lang === "fr" ? "fr" : "en"][key] ?? fallback;
  };
  const { getToken } = useAuth();
  const fmt = n => formatCurrency(n, profile?.currency);
  const terms = getTerms(profile?.trade, t);
  const verticalColor = getVerticalColor(profile?.trade);
  const vertical = getVerticalForProfession(profile?.trade);

  const [bookings, setBookings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [declineFor, setDeclineFor] = useState(null); // demande en cours de refus
  const [declineMsg, setDeclineMsg] = useState("");   // message facultatif pour le client
  const [declining, setDeclining] = useState(false);
  const [view, setView] = useState("requests");
  const [certs, setCerts] = useState([]);
  const [previewForm, setPreviewForm] = useState({ customer_name: "", customer_email: "", customer_phone: "", preferred_date: "", notes: "" });
  const [previewDone, setPreviewDone] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const pfld = k => e => setPreviewForm(p => ({ ...p, [k]: e.target.value }));

  const load = useCallback(async () => {
    if (!profile?.id) return;
    setLoading(true);
    setError(null);
    try {
      const [{ data: b, error: bErr }, { data: c, error: cErr }] = await Promise.all([
        getBookingRequests(profile.id),
        supabase.from("certifications").select("*").eq("profile_id", profile.id).neq("status", "expired"),
      ]);

      if (bErr || cErr) throw new Error(bErr?.message || cErr?.message || "Database query failed");

      setBookings(b ?? []);
      setCerts(c ?? []);
    } catch (err) {
      console.error("[BookingPage] load error:", err);
      setError({
        what: t("booking.loadErrorWhat", "Failed to load booking requests"),
        why: t("booking.loadErrorWhy", "Could not synchronize data with the server."),
        nextAction: t("booking.loadErrorNext", "Please check your network connection and try refreshing."),
      });
    } finally {
      setLoading(false);
    }
  }, [profile?.id, t]);

  useEffect(() => { load(); }, [load]);

  async function markDepositReceived(id) {
    const { data, error } = await supabase
      .from("booking_requests")
      .update({ deposit_paid: true, deposit_paid_at: new Date().toISOString() })
      .eq("id", id)
      .select()
      .single();
    if (error) {
      console.error("[BookingPage] deposit update failed:", error);
      toast.error(tf("booking.depositMarkFailedToast", "Impossible de mettre à jour l'acompte."));
      return;
    }
    setBookings(prev => prev.map(b => b.id === id ? data : b));
    // Acompte reçu → l'intervention peut être créée (la fonction ne crée rien si elle existe déjà)
    try {
      await createJobFromBooking(data, profile.id);
      toast.success(tf("booking.depositMarkedToast", "Acompte marqué comme reçu — l'intervention est dans ton agenda"));
    } catch (err) {
      console.error("[BookingPage] job creation after deposit failed:", err);
      toast.error(tf("booking.depositMarkedNoJobToast", "Acompte enregistré, mais l'intervention n'a pas pu être créée — ajoute-la à la main."));
    }
  }

  // Réservation en cours d'annulation (bouton désactivé le temps de l'envoi)
  const [cancellingId, setCancellingId] = useState(null);

  // Annule une réservation acceptée : le serveur change son statut et prévient le client par email
  async function cancelBooking(b) {
    if (cancellingId) return;
    const warning = b.deposit_paid
      ? "\n\n" + tf("booking.cancelDepositWarning", "Un acompte a déjà été reçu : pense à le rembourser.")
      : "";
    if (!window.confirm(tf("booking.cancelConfirm", "Annuler cette réservation ? Le client sera prévenu par email.") + warning)) return;
    setCancellingId(b.id);
    try {
      const token = await getToken();
      const { data: result, error: cancelError } = await supabase.functions.invoke("send-booking-cancellation", {
        body: { bookingRequestId: b.id },
        headers: { Authorization: `Bearer ${token}` },
      });
      if (cancelError) throw cancelError;
      if (!result?.success) throw new Error(result?.error ?? "Réponse inattendue du serveur");
      // La réservation quitte la liste des acceptées, même si la réponse ne contenait pas la ligne à jour
      setBookings(prev => prev.map(x => x.id === b.id ? { ...x, ...(result.booking ?? {}), status: "declined" } : x));
      if (result?.emailSent === false) {
        toast.error(tf("booking.cancelNoEmailToast", "Réservation annulée, mais l'email n'a pas pu être envoyé au client."));
      } else {
        toast.success(tf("booking.cancelledToast", "Réservation annulée — le client a été prévenu par email."));
      }
    } catch (err) {
      console.error("[BookingPage] cancel failed:", err);
      toast.error(tf("booking.cancelFailedToast", "Impossible d'annuler la réservation."));
    } finally {
      setCancellingId(null);
    }
  }

  async function respond(id, status) {
    const { data, error } = await updateBookingStatus(id, status);
    if (error) {
      console.error("[BookingPage] update status error:", error);
      toast.error(t("booking.updateFailed"));
      return false;
    }
    setBookings(prev => prev.map(b => b.id === id ? data : b));
    toast.success(status === "accepted" ? t("booking.acceptedToast") : t("booking.declinedToast"));

    // Acceptée → on crée automatiquement le job correspondant, pré-rempli
    // avec les infos de la demande (client trouvé ou créé, date souhaitée...)
    if (status === "accepted") {
      let depositPending = false; // acompte à recevoir avant de créer l'intervention

      // Envoie la confirmation au client (+ lien de paiement d'acompte si le
      // service réservé en demande un). Non-bloquant : un échec ici ne doit
      // pas remettre en cause l'acceptation de la réservation elle-même.
      if (data.customer_email) {
        try {
          const token = await getToken();
          const { data: result, error: confirmError } = await supabase.functions.invoke(
            "send-booking-confirmation",
            { body: { bookingRequestId: id }, headers: { Authorization: `Bearer ${token}` } }
          );
          if (confirmError) {
            // FunctionsHttpError : le vrai message du serveur est dans le corps de la réponse.
            let serverMessage = "";
            try { serverMessage = (await confirmError.context.json())?.error ?? ""; } catch { /* corps illisible */ }
            console.error("[send-booking-confirmation] réponse serveur :", serverMessage || confirmError);
            throw confirmError;
          }
          depositPending = Boolean(result?.depositDue);
          if (result?.emailSent === false) {
            // Réservation acceptée mais email non parti (clé Resend absente, domaine non validé...)
            toast.error(tf("booking.confirmationEmailNotSentToast", "Réservation acceptée, mais l'email de confirmation n'a pas pu être envoyé au client."));
          } else if (result?.bankTransferShown) {
            toast.success(tf("booking.depositBankTransferSentToast", "Email envoyé au client avec les coordonnées bancaires pour régler l'acompte"));
          } else if (result?.depositDue && !result?.depositLinkCreated) {
            toast.error(tf("booking.depositNoPaymentMethodToast", "Un acompte est requis, mais le client n'a reçu aucun moyen de payer. Renseigne ton IBAN dans Paiements et autorise son affichage sur tes documents."));
          } else if (result?.depositLinkCreated) {
            toast.success(tf("booking.depositLinkSentToast", "Email de confirmation envoyé avec le lien de paiement de l'acompte"));
          } else {
            toast.success(tf("booking.confirmationEmailSentToast", "Email de confirmation envoyé au client"));
          }
        } catch (err) {
          console.error("[Booking confirmation email failed]:", err);
          // Message volontairement sans détail technique : le détail est dans la console (ci-dessus).
          toast.error(tf("booking.confirmationEmailNotSentToast", "Réservation acceptée, mais l'email de confirmation n'a pas pu être envoyé au client. Réessaie plus tard ou contacte-le directement."));
        }
      }

      // Intervention : créée tout de suite, sauf si un acompte est à recevoir d'abord. Dans ce
      // cas elle est créée quand tu marques l'acompte comme reçu : ton agenda n'est pas occupé
      // par une réservation non garantie.
      if (depositPending) {
        toast(tf("booking.jobAfterDepositToast", "L'intervention sera créée quand l'acompte sera reçu."), { icon: "⏳" });
      } else {
        try {
          await createJobFromBooking(data, profile.id);
          toast.success(tf("booking.jobCreatedToast", "Job created automatically"));
        } catch (err) {
          console.error("[Auto job creation failed]:", err);
          toast.error(tf("booking.jobCreateFailedToast", "Booking accepted, but the job could not be created automatically — add it manually."));
        }
      }
    }
    return true;
  }

  // Prévient le client par email que sa demande est refusée (message facultatif du pro).
  // Non bloquant : le refus est déjà enregistré, un échec d'envoi n'annule rien.
  async function sendDeclineEmail(id, message) {
    try {
      const token = await getToken();
      const { data: result, error: declineError } = await supabase.functions.invoke(
        "send-booking-declined",
        { body: { bookingRequestId: id, message }, headers: { Authorization: `Bearer ${token}` } }
      );
      if (declineError) {
        let serverMessage = "";
        try { serverMessage = (await declineError.context.json())?.error ?? ""; } catch { /* corps illisible */ }
        console.error("[send-booking-declined] réponse serveur :", serverMessage || declineError);
        throw declineError;
      }
      if (result?.emailSent === false) {
        toast.error(tf("booking.declineEmailNotSentToast", "Demande refusée, mais l'email n'a pas pu être envoyé au client."));
      } else {
        toast.success(tf("booking.declineEmailSentToast", "Le client a été prévenu par email."));
      }
    } catch (err) {
      console.error("[Booking decline email failed]:", err);
      toast.error(tf("booking.declineEmailNotSentToast", "Demande refusée, mais l'email n'a pas pu être envoyé au client."));
    }
  }

  async function confirmDecline(notifyClient) {
    const target = declineFor;
    if (!target || declining) return;
    setDeclining(true);
    const ok = await respond(target.id, "declined");
    if (ok && notifyClient && target.customer_email) {
      await sendDeclineEmail(target.id, declineMsg.trim());
    }
    setDeclining(false);
    setDeclineFor(null);
    setDeclineMsg("");
  }

  // Retrouve un client existant par email/téléphone, ou en crée un nouveau,
  // puis crée le job lié à cette demande de réservation.
  async function createJobFromBooking(booking, profileId) {
    // Évite un doublon si "accepter" est cliqué deux fois (double-clic, retry réseau)
    const { data: existingJob } = await supabase
      .from("jobs")
      .select("id")
      .eq("booking_request_id", booking.id)
      .maybeSingle();
    if (existingJob) return existingJob;

    let clientId = null;
    if (booking.customer_email || booking.customer_phone) {
      const orFilters = [
        booking.customer_email ? `email.eq.${booking.customer_email}` : null,
        booking.customer_phone ? `phone.eq.${booking.customer_phone}` : null,
      ].filter(Boolean).join(",");
      const { data: existingClient } = await supabase
        .from("clients")
        .select("id")
        .eq("profile_id", profileId)
        .or(orFilters)
        .limit(1)
        .maybeSingle();
      if (existingClient) clientId = existingClient.id;
    }

    if (!clientId) {
      const { data: newClient, error: clientErr } = await createClient(profileId, {
        name: booking.customer_name,
        email: booking.customer_email || "",
        phone: booking.customer_phone || "",
      });
      if (clientErr) throw clientErr;
      clientId = newClient.id;
    }

    const { data: job, error: jobErr } = await createJob(profileId, {
      client_id: clientId,
      title: booking.notes?.slice(0, 80) || tf("booking.autoJobTitle", "New booking"),
      date: booking.preferred_date || new Date().toISOString().slice(0, 10),
      time: "09:00",
      duration: 1,
      amount: 0,
      notes: booking.notes || "",
      status: "scheduled",
      booking_request_id: booking.id,
    });
    if (jobErr) throw jobErr;
    return job;
  }

  async function submitPreview(e) {
    e.preventDefault();
    if (!previewForm.customer_name || !previewForm.preferred_date) {
      toast.error(t("booking.nameAndDateRequired"));
      return;
    }
    setSubmitting(true);
    const { data, error } = await submitBookingRequest(profile.id, previewForm);
    setSubmitting(false);

    if (error) {
      console.error("[BookingPage] submit preview error:", error);
      toast.error(t("booking.submitFailed"));
      return;
    }
    setBookings(prev => [data, ...prev]);
    setPreviewDone(true);
    toast.success(t("booking.submittedToast"));
  }

  const pending = bookings.filter(b => b.status === "pending");
  const accepted = bookings.filter(b => b.status === "accepted");
  const declined = bookings.filter(b => b.status === "declined");

  const iStyle = {
    width: "100%", padding: "10px 12px", borderRadius: T.r.md,
    border: `1px solid ${T.borderMed}`, fontSize: 14,
    background: T.surface, color: T.text,
    boxSizing: "border-box", fontFamily: "inherit",
  };

  const ViewTab = ({ id, label }) => (
    <button onClick={() => setView(id)} style={{
      padding: "8px 18px", border: "none",
      borderBottom: view === id ? `2px solid ${T.brand}` : "2px solid transparent",
      background: "transparent",
      color: view === id ? T.brand : T.muted,
      fontSize: 14, fontWeight: view === id ? 700 : 400, cursor: "pointer",
    }}>
      {label}{id === "requests" && pending.length > 0 ? ` (${pending.length})` : ""}
    </button>
  );

  const requestTitleKey = vertical.id === "beauty" ? "booking.requestTitleBeauty"
    : vertical.id === "professional" ? "booking.requestTitleProfessional"
    : "booking.requestTitleTrades";
  const sendButtonKey = vertical.id === "professional" ? "booking.sendRequestProfessional" : "booking.sendRequestGeneric";

  return (
    <PageShell title={t("nav.booking")}>
      <ErrorBoundary>
        {/* Tab bar */}
        <div style={{ display: "flex", gap: 0, marginBottom: 24, borderBottom: `1px solid ${T.border}` }}>
          <ViewTab id="requests" label={t("booking.requests")} />
          <ViewTab id="preview" label={t("booking.preview")} />
          <ViewTab id="settings" label={t("booking.pageSettings")} />
        </div>

        {/* ── REQUESTS ── */}
        {view === "requests" && (
          <div>
            {loading && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <Skeleton height={80} />
                <Skeleton height={80} />
              </div>
            )}

            {!loading && error && (
              <ErrorBox
                what={error.what}
                why={error.why}
                nextAction={error.nextAction}
                onRetry={load}
              />
            )}

            {!loading && !error && bookings.length === 0 && (
              <Card>
                <Empty icon="" message={t("booking.noRequests")} />
              </Card>
            )}

            {!loading && !error && (
              <>
                {pending.length > 0 && (
                  <div style={{ marginBottom: 24 }}>
                    <div style={{ ...titleStyle, color: T.amber }}>{t("booking.newRequests", { count: pending.length })}</div>
                    {pending.map(b => (
                      <BookingCard key={b.id} b={b} t={t} onAccept={() => respond(b.id, "accepted")} onDecline={() => { setDeclineMsg(""); setDeclineFor(b); }} />
                    ))}
                  </div>
                )}
                {accepted.length > 0 && (
                  <div style={{ marginBottom: 24 }}>
                    <div style={{ ...titleStyle, color: T.green }}>{t("booking.accepted", { count: accepted.length })}</div>
                    {accepted.map(b => <BookingCard key={b.id} b={b} t={t} tf={tf} onMarkDeposit={() => markDepositReceived(b.id)} onCancel={() => cancelBooking(b)} cancelling={cancellingId === b.id} />)}
                  </div>
                )}
                {declined.length > 0 && (
                  <div>
                    <div style={{ ...titleStyle, color: T.hint }}>{t("booking.declined", { count: declined.length })}</div>
                    {declined.map(b => <BookingCard key={b.id} b={b} t={t} />)}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ── PUBLIC PAGE PREVIEW ── */}
        {view === "preview" && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 360px", gap: 20 }}>
            <Card style={{ marginBottom: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 16, paddingBottom: 20, borderBottom: `1px solid ${T.border}`, marginBottom: 20 }}>
                <Avatar name={profile?.name || "?"} size={60} src={profile?.avatar_url} />
                <div>
                  <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: -0.5 }}>{profile?.name}</div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
                    <span style={{ background: verticalColor.bg, color: verticalColor.text, borderRadius: 999, padding: "2px 10px", fontSize: 13, fontWeight: 600 }}>
                      {getProfessionLabel(profile?.trade, t)}
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: 12, marginTop: 8, fontSize: 13, color: T.muted }}>
                    <span>{vertical.id === "professional" ? t("booking.registered") : vertical.id === "beauty" ? t("booking.qualifiedInsured") : t("booking.fullyQualified")}</span>
                    <span> {profile?.reviews_count > 0 ? `${profile.reviews_count} ${t("booking.reviewsLabel")}` : ""}</span>
                  </div>
                </div>
              </div>
              <p style={{ fontSize: 14, color: T.muted, lineHeight: 1.7, marginBottom: 20 }}>{profile?.bio}</p>
              <div style={{ display: "flex", gap: 12 }}>
                <div style={{ flex: 1, background: T.surface2, borderRadius: T.r.md, padding: "14px 18px" }}>
                  <div style={{ fontSize: 11, color: T.muted, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.5px" }}>{terms.rateLabel}</div>
                  <div style={{ fontSize: 22, fontWeight: 800, color: profile?.hourly_rate > 0 ? T.brand : T.muted }}>
                    {profile?.hourly_rate > 0 ? <>{fmt(profile.hourly_rate)}<span style={{ fontSize: 13, fontWeight: 400, color: T.muted }}>{vertical.id === "beauty" ? "" : t("booking.perHourSuffix")}</span></> : ""}
                  </div>
                </div>
                <div style={{ flex: 1, background: T.surface2, borderRadius: T.r.md, padding: "14px 18px" }}>
                  <div style={{ fontSize: 11, color: T.muted, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.5px" }}>{t("booking.responseLabel")}</div>
                  <div style={{ fontSize: 22, fontWeight: 800, color: profile?.response_time ? T.text : T.muted }}>
                    {profile?.response_time || ""}
                  </div>
                </div>
              </div>

              {/* Certifications */}
              {certs.length > 0 && (
                <div style={{ marginTop: 20, paddingTop: 20, borderTop: `1px solid ${T.border}` }}>
                  <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 12 }}>{t("nav.certifications")}</div>
                  {certs.map((c, i) => (
                    <div key={i} style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "10px 12px", background: T.surface2, borderRadius: T.r.md, marginBottom: 8 }}>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: 13, fontWeight: 700 }}>{c.name}</div>
                        {c.issuing_body && <div style={{ fontSize: 12, color: T.muted, marginTop: 2 }}>{c.issuing_body}{c.cert_number ? ` · #${c.cert_number}` : ""}</div>}
                      </div>
                      <span style={{ fontSize: 11, fontWeight: 700, color: "#059669", background: "#D1FAE5", padding: "2px 8px", borderRadius: 100, flexShrink: 0 }}>Valide</span>
                    </div>
                  ))}
                </div>
              )}
            </Card>

            <Card style={{ marginBottom: 0 }}>
              {previewDone ? (
                <div style={{ textAlign: "center", padding: "40px 16px" }}>
                  <div style={{ fontSize: 17, fontWeight: 700, marginBottom: 6 }}>{t("booking.requestSentTitle")}</div>
                  <div style={{ fontSize: 14, color: T.muted, marginBottom: 20 }}>{t("booking.requestSentSub", { name: profile?.name })}</div>
                  <Btn onClick={() => { setPreviewDone(false); setPreviewForm({ customer_name: "", customer_email: "", customer_phone: "", preferred_date: "", notes: "" }); }}>
                    {t("booking.bookAnother")}
                  </Btn>
                </div>
              ) : (
                <form onSubmit={submitPreview}>
                  <div style={{ fontSize: 17, fontWeight: 700, marginBottom: 16 }}>{t(requestTitleKey)}</div>
                  <Field label={t("booking.yourName")}><input style={iStyle} value={previewForm.customer_name} onChange={pfld("customer_name")} placeholder="Sarah Mitchell" /></Field>
                  <Field label={t("booking.emailLabel")}><input type="email" style={iStyle} value={previewForm.customer_email} onChange={pfld("customer_email")} /></Field>
                  <Field label={t("booking.phoneLabel")}><input style={iStyle} value={previewForm.customer_phone} onChange={pfld("customer_phone")} /></Field>
                  <Field label={t("booking.preferredDate")}><input type="date" style={iStyle} value={previewForm.preferred_date} onChange={pfld("preferred_date")} /></Field>
                  <Field label={vertical.id === "beauty" ? t("booking.whichService") : vertical.id === "professional" ? t("booking.regarding") : t("booking.whatNeeded")}>
                    <textarea style={{ ...iStyle, height: 80, resize: "vertical" }} value={previewForm.notes} onChange={pfld("notes")} />
                  </Field>
                  <Btn fullWidth size="lg" disabled={submitting} style={{ justifyContent: "center", marginTop: 4 }}>
                    {submitting ? <Spinner size={16} color="#FFF" /> : `${t(sendButtonKey)} →`}
                  </Btn>
                </form>
              )}
            </Card>
          </div>
        )}

        {/* ── SETTINGS ── */}
        {view === "settings" && (
          <div style={{ maxWidth: 600 }}>
            <ServiceEditor profile={profile} />
            <AvailabilityEditor profile={profile} />

            <Card>
              <SectionTitle>{t("booking.urlSectionTitle")}</SectionTitle>
              <div style={{ display: "flex", gap: 8, marginBottom: 20 }}>
                <div style={{ ...iStyle, background: T.surface2, color: T.muted, flex: 1, padding: "10px 12px" }}>
                  https://Vimen.app/b/{profile?.booking_slug}
                </div>
                <Btn variant="ghost" onClick={() => {
                  const url = `https://Vimen.app/b/${profile?.booking_slug}`;
                  copyToClipboard(url)
                    .then(() => toast.success(t("booking.linkCopied")))
                    .catch(() => toast.error(tf("booking.copyError", "Impossible de copier le lien")));
                }}>{t("booking.copyLink")}</Btn>
              </div>
              <p style={{ fontSize: 13, color: T.muted, lineHeight: 1.6 }}>
                {t("booking.shareHint")}
              </p>
            </Card>
          </div>
        )}
      </ErrorBoundary>

      {declineFor && (
        <Modal
          title={tf("booking.declineModalTitle", "Refuser cette demande")}
          onClose={() => { if (!declining) setDeclineFor(null); }}
          width={470}
        >
          <p style={{ fontSize: 14, color: T.muted, margin: "0 0 14px", lineHeight: 1.5 }}>
            {declineFor.customer_name}{declineFor.customer_email ? ` (${declineFor.customer_email})` : ""}
          </p>

          {declineFor.customer_email ? (
            <div style={{ marginBottom: 16 }}>
              <label style={{ display: "block", fontSize: 13, fontWeight: 600, color: T.muted, marginBottom: 6 }}>
                {tf("booking.declineMessageLabel", "Message pour le client (facultatif)")}
              </label>
              <Textarea
                value={declineMsg}
                maxLength={500}
                onChange={(e) => setDeclineMsg(e.target.value)}
                placeholder={tf("booking.declineMessagePlaceholder", "Ex. Je suis complet ce jour-là, n'hésitez pas à choisir un autre créneau.")}
              />
              <div style={{ fontSize: 12, color: T.hint, marginTop: 6 }}>
                {tf("booking.declineMessageHint", "Le client reçoit un email avec ce message et un lien vers ta page de réservation.")}
              </div>
            </div>
          ) : (
            <p style={{ fontSize: 13, color: T.hint, margin: "0 0 16px" }}>
              {tf("booking.declineNoEmail", "Ce client n'a pas laissé d'adresse email : il ne peut pas être prévenu.")}
            </p>
          )}

          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", flexWrap: "wrap" }}>
            <Btn variant="ghost" disabled={declining} onClick={() => setDeclineFor(null)}>
              {t("common.cancel")}
            </Btn>
            <Btn variant="ghost" disabled={declining} onClick={() => confirmDecline(false)}>
              {tf("booking.declineSilently", "Refuser sans prévenir")}
            </Btn>
            {declineFor.customer_email && (
              <Btn variant="danger" disabled={declining} onClick={() => confirmDecline(true)}>
                {declining ? t("common.processing") : tf("booking.declineAndNotify", "Refuser et prévenir le client")}
              </Btn>
            )}
          </div>
        </Modal>
      )}
    </PageShell>
  );
}

const titleStyle = { fontSize: 15, fontWeight: 700, marginBottom: 10 };

function BookingCard({ b, t, tf, onAccept, onDecline, onMarkDeposit, onCancel, cancelling }) {
  const isPending = b.status === "pending";
  return (
    <Card style={{ marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
          <Avatar name={b.customer_name} size={40} />
          <div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>{b.customer_name}</div>
            <div style={{ fontSize: 13, color: T.muted }}>
              {b.customer_email}{b.customer_phone ? ` · ${b.customer_phone}` : ""}
            </div>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>
          <Badge color={b.status === "accepted" ? "green" : b.status === "declined" ? "gray" : "amber"}>
            {b.status === "accepted" ? t("booking.status.accepted") : b.status === "declined" ? t("booking.status.declined") : t("booking.status.pending")}
          </Badge>
          {isPending && <>
            <Btn size="sm" variant="success" onClick={onAccept}>{t("booking.accept")}</Btn>
            <Btn size="sm" variant="danger" onClick={onDecline}>{t("booking.decline")}</Btn>
          </>}
        </div>
      </div>
      {b.preferred_date && (
        <div style={{ fontSize: 13, color: T.muted, marginTop: 10 }}>
          {t("booking.preferredDateLabel")} <strong>{fmtDate(b.preferred_date)}</strong>
        </div>
      )}
      {b.notes && (
        <div style={{ fontSize: 13, color: T.text, marginTop: 8, padding: "10px 14px", background: T.surface2, borderRadius: T.r.md }}>
          {b.notes}
        </div>
      )}
      {b.status === "accepted" && Number(b.deposit_amount) > 0 && (
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap", marginTop: 10, padding: "10px 14px", background: T.surface2, borderRadius: T.r.md }}>
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, color: T.muted, textTransform: "uppercase", letterSpacing: 0.5 }}>{tf("booking.depositLabel", "Acompte")}</div>
            <div style={{ fontSize: 16, fontWeight: 800, color: b.deposit_paid ? T.green : T.brand }}>
              {Number(b.deposit_amount).toFixed(2)} €
              {b.deposit_paid && b.deposit_paid_at ? <span style={{ fontSize: 12, fontWeight: 500, color: T.muted }}> · {tf("booking.depositReceivedOn", "reçu le")} {fmtDate(b.deposit_paid_at)}</span> : null}
            </div>
            {!b.deposit_paid && b.deposit_due_at && (() => {
              const late = new Date(b.deposit_due_at) < new Date();
              const when = new Date(b.deposit_due_at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
              return (
                <div style={{ fontSize: 12, marginTop: 2, color: late ? (T.red ?? "#DC2626") : T.muted }}>
                  {late ? tf("booking.depositOverdue", "Acompte en retard — échéance dépassée le") : tf("booking.depositDueBefore", "En attente — à régler avant le")} {when}
                </div>
              );
            })()}
          </div>
          {b.deposit_paid
            ? <Badge color="green">{tf("booking.depositReceived", "Reçu")}</Badge>
            : <Btn size="sm" variant="success" onClick={onMarkDeposit}>{tf("booking.markDepositReceived", "Marquer comme reçu")}</Btn>}
        </div>
      )}
      {b.status === "accepted" && (
        <div style={{ marginTop: 10, display: "flex", justifyContent: "flex-end" }}>
          <Btn size="sm" variant="ghost" onClick={onCancel} disabled={cancelling}>{cancelling ? tf("booking.cancelling", "Annulation…") : tf("booking.cancelBooking", "Annuler la réservation")}</Btn>
        </div>
      )}
    </Card>
  );
}

// ── Availability Editor ────────────────────────────────
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DEFAULT_HOURS = { start_time: "09:00", end_time: "18:00" };

function AvailabilityEditor({ profile }) {
  const [avail, setAvail] = useState(null);
  const [saving, setSaving] = useState(false);
  const { t } = useTranslation();

  useEffect(() => {
    if (!profile?.id) return;
    supabase.from("availability").select("*").eq("profile_id", profile.id)
      .then(({ data }) => {
        const map = {};
        for (let i = 0; i < 7; i++) {
          const row = (data || []).find(a => a.day_of_week === i);
          map[i] = row
            ? { enabled: true, start_time: row.start_time.slice(0, 5), end_time: row.end_time.slice(0, 5), id: row.id }
            : { enabled: false, ...DEFAULT_HOURS };
        }
        setAvail(map);
      });
  }, [profile?.id]);

  function toggle(day) {
    setAvail(prev => ({ ...prev, [day]: { ...prev[day], enabled: !prev[day].enabled } }));
  }

  function setTime(day, field, value) {
    setAvail(prev => ({ ...prev, [day]: { ...prev[day], [field]: value } }));
  }

  async function save() {
    if (!avail || !profile?.id) return;
    setSaving(true);

    const { error: delErr } = await supabase
      .from("availability")
      .delete()
      .eq("profile_id", profile.id);

    if (delErr) {
      console.error("[BookingPage] availability delete error:", delErr);
      toast.error((t("booking.availabilitySaveFailed") || "Could not save availability, please try again"));
      setSaving(false);
      return;
    }

    const rows = Object.entries(avail)
      .filter(([, v]) => v.enabled)
      .map(([day, v]) => ({
        profile_id: profile.id,
        day_of_week: parseInt(day),
        start_time: v.start_time,
        end_time: v.end_time,
      }));

    if (rows.length > 0) {
      const { error: insErr } = await supabase.from("availability").insert(rows);
      if (insErr) {
        console.error("[BookingPage] availability insert error:", insErr);
        toast.error((t("booking.availabilitySaveFailed") || "Could not save availability, please try again"));
        setSaving(false);
        return;
      }
    }

    setSaving(false);
    toast.success((t("booking.availabilitySaved") || "Availability saved"));
  }

  if (!avail) return <Skeleton height={150} />;

  const isFr = t("common.save") === "Enregistrer";

  return (
    <Card style={{ marginBottom: 16 }}>
      <SectionTitle>{isFr ? "Disponibilités" : "Availability"}</SectionTitle>
      <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 18, marginTop: 12 }}>
        {DAY_NAMES.map((name, i) => {
          const frNames = ["Dimanche", "Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi"];
          const displayName = isFr ? frNames[i] : name;
          return (
            <div key={i} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 14px", borderRadius: T.r.md, background: avail[i].enabled ? T.brandLight : T.surface2, border: `1px solid ${avail[i].enabled ? T.brand : T.border}` }}>
              <button onClick={() => toggle(i)} style={{
                width: 40, height: 22, borderRadius: 11, border: "none", cursor: "pointer", flexShrink: 0, position: "relative",
                background: avail[i].enabled ? T.brand : T.border, transition: "background .2s",
              }}>
                <span style={{ position: "absolute", top: 2, left: avail[i].enabled ? 20 : 2, width: 18, height: 18, borderRadius: "50%", background: "#fff", transition: "left .2s", display: "block" }} />
              </button>
              <div style={{ width: 100, fontSize: 14, fontWeight: 600, color: avail[i].enabled ? T.brand : T.muted }}>{displayName}</div>
              {avail[i].enabled ? (
                <div style={{ display: "flex", alignItems: "center", gap: 8, flex: 1 }}>
                  <input type="time" value={avail[i].start_time} onChange={e => setTime(i, "start_time", e.target.value)}
                    style={{ padding: "6px 10px", borderRadius: T.r.sm, border: `1px solid ${T.border}`, fontSize: 13, fontFamily: "inherit" }} />
                  <span style={{ fontSize: 13, color: T.muted }}>{isFr ? "à" : "to"}</span>
                  <input type="time" value={avail[i].end_time} onChange={e => setTime(i, "end_time", e.target.value)}
                    style={{ padding: "6px 10px", borderRadius: T.r.sm, border: `1px solid ${T.border}`, fontSize: 13, fontFamily: "inherit" }} />
                </div>
              ) : (
                <div style={{ fontSize: 13, color: T.muted }}>{isFr ? "Indisponible" : "Unavailable"}</div>
              )}
            </div>
          );
        })}
      </div>
      <Btn onClick={save} disabled={saving}>
        {saving ? <Spinner size={16} color="#FFF" /> : (isFr ? "Enregistrer les disponibilités" : "Save availability")}
      </Btn>
    </Card>
  );
}