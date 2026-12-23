/**
 * Rules: "trips like this get this wording". A rule is a few filters (near a
 * place, has a hotel, arrived by air) and an output. Matching is per stop.
 */
import { stripZone } from "./wording.ts";
import { distanceKm, type Place } from "./places.ts";
import type { Stop } from "./trips.ts";

export interface Rule {
  id: string;
  near: { label: string; lat: number; lon: number; radiusKm: number } | null;
  hasHotel: boolean | null;
  hasFlight: boolean | null;
  emoji: string;
  /** may contain {place} */
  text: string;
  /** YYYY-MM-DD; the rule stops applying after this date */
  expires: string | null;
  created: number;
}

export const DEFAULT_RADIUS_KM = 80.47; // 50 miles

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Stores the stop's own place name as {place}, so the rule reads right elsewhere. */
export function templatize(text: string, place: Place): string {
  for (const name of [place.label, place.city]) {
    if (!name) continue;
    const re = new RegExp(`(?<![\\p{L}])${escape(name)}(?![\\p{L}])`, "u");
    if (re.test(text)) return text.replace(re, "{place}");
  }
  return text;
}

export function ruleFromStop(stop: Stop, emoji: string, text: string, now: number, radiusKm = DEFAULT_RADIUS_KM): Rule {
  const p = stop.place;
  return {
    id: `r${now.toString(36)}`,
    near: p.lat !== null && p.lon !== null ? { label: p.label, lat: p.lat, lon: p.lon, radiusKm } : null,
    hasHotel: stop.hotel ? true : null,
    hasFlight: null,
    emoji,
    text: templatize(stripZone(text), p),
    expires: null,
    created: now,
  };
}

export function ruleMatches(r: Rule, stop: Stop, today: string): boolean {
  if (r.expires && r.expires < today) return false;
  if (r.near && distanceKm(stop.place, r.near) > r.near.radiusKm) return false;
  if (r.hasHotel !== null && stop.hotel !== r.hasHotel) return false;
  if (r.hasFlight !== null && stop.byAir !== r.hasFlight) return false;
  return true;
}

/** The matching rule with the smallest radius; the newest breaks a tie. */
export function matchRule(stop: Stop, rules: Rule[], today: string): Rule | null {
  const radius = (r: Rule) => r.near?.radiusKm ?? Infinity;
  return rules
    .filter((r) => ruleMatches(r, stop, today))
    .sort((a, b) => radius(a) - radius(b) || b.created - a.created)[0] ?? null;
}
