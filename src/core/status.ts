/** Turns a resolved position into Slack status text, emoji and expiry. */
import type { Where } from "./resolve.ts";
import { placeOfAirport } from "./places.ts";

export interface StatusTemplates {
  /** {from} {to} are airport codes; {fromCity} {toCity} are city labels */
  flightText: string;
  flightEmoji: string;
  /** {place} is "Sunnyvale, CA"; {city} is "Sunnyvale" */
  placeText: string;
  placeEmoji: string;
}

export const DEFAULT_TEMPLATES: StatusTemplates = {
  flightText: "Flying {from} → {to}",
  flightEmoji: ":airplane:",
  placeText: "In {place}",
  placeEmoji: ":round_pushpin:",
};

export interface Status {
  text: string;
  emoji: string;
  /** unix seconds; 0 = never */
  expiration: number;
}

const SLACK_TEXT_MAX = 100;

function fill(tpl: string, vars: Record<string, string>): string {
  const out = tpl.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "").replace(/\s{2,}/g, " ").trim();
  return out.length > SLACK_TEXT_MAX ? out.slice(0, SLACK_TEXT_MAX - 1) + "…" : out;
}

export function statusFor(where: Where, t: StatusTemplates = DEFAULT_TEMPLATES): Status | null {
  const secs = (ms: number | null) => (ms && Number.isFinite(ms) ? Math.floor(ms / 1000) : 0);
  if (where.kind === "flight") {
    const f = where.flight;
    const to = placeOfAirport(f.to);
    const from = f.from ? placeOfAirport(f.from) : null;
    const text = f.from
      ? fill(t.flightText, { from: f.from.code, to: f.to.code, fromCity: from!.label, toCity: to.label })
      : fill(t.flightText.replace(/\{from\}\s*→\s*/, "to ").replace(/\{fromCity\}\s*→\s*/, "to "), {
          from: "", to: f.to.code, fromCity: "", toCity: to.label,
        });
    return { text, emoji: t.flightEmoji, expiration: secs(where.until) };
  }
  if (where.kind === "place") {
    const text = fill(t.placeText, { place: where.place.label, city: where.place.city });
    return { text, emoji: t.placeEmoji, expiration: secs(where.until) };
  }
  return null;
}
