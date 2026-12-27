// lib/moderation.js 
import { supabase } from "./supabase";
const BANNED = [
  "porn", "porno", "escort", "cocaine", "heroine", "cannabis", "drogue",
  "arme a feu", "firearm", "connard", "connasse", "encule", "salope", "pute",
  "nique", "fuck", "bitch", "asshole",
];

const normalize = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

export const hasBannedWords = (...texts) => {
  const all = normalize(texts.join(" "));
  return BANNED.some((w) => new RegExp(`(^|[^a-z])${w}s?([^a-z]|$)`).test(all));
};

export const getBlocks = async (profileId) => {
  const { data, error } = await supabase.from("user_blocks").select("blocked_id,blocked_email").eq("blocker_id", profileId);
  if (error) console.error("[moderation]", error.message);
  return data ?? [];
};

export const blockPoster = async (blockerId, listing) => {
  const block = {
    blocked_id: listing.profile_id ?? null,
    blocked_email: listing.contact_email?.trim().toLowerCase() || null,
  };
  const { error } = await supabase.from("user_blocks").insert({ blocker_id: blockerId, ...block });
  if (error) console.error("[moderation]", error.message);
  return { error, block };
};

export const isBlocked = (blocks, listing) =>
  blocks.some((b) =>
    (b.blocked_id && b.blocked_id === listing.profile_id) ||
    (b.blocked_email && b.blocked_email === listing.contact_email?.trim().toLowerCase()));