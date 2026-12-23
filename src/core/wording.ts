/** Status text for a stop or a flight. Only place names and the person's own words. */
import type { Rule } from "./rules.ts";
import type { Leg, Stop } from "./trips.ts";

export const TEXT_MAX = 100;
export const DEFAULT_WORDING = { emoji: ":airplane:", text: "Travel to {place}" };

/** "America/New_York" → "Eastern"; "Europe/Paris" → "Central European". */
export function zoneName(tz: string): string {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longGeneric" })
      .formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value ?? "";
    return part.replace(/\s+Time$/, "");
  } catch {
    return "";
  }
}

const fit = (s: string) => (s.length > TEXT_MAX ? s.slice(0, TEXT_MAX - 1) + "…" : s);

export function render(template: string, city: string): string {
  return template.replace(/\{place\}/g, city).replace(/\s{2,}/g, " ").trim();
}

/** Wording without a trailing " · <zone>", which stopStatus adds itself. */
export const stripZone = (text: string) => text.replace(/\s·\s[^·]+$/, "");

export function stopStatus(stop: Stop, wording: { emoji: string; text: string }, rule: Rule | null, personTz: string | null): { emoji: string; text: string } {
  const emoji = rule?.emoji ?? wording.emoji;
  let text = render(stripZone(rule?.text ?? wording.text), stop.place.city);
  const there = stop.place.tz ? zoneName(stop.place.tz) : "";
  if (there && personTz && there !== zoneName(personTz)) {
    const withZone = `${text} · ${there}`;
    if (withZone.length <= TEXT_MAX) text = withZone;
  }
  return { emoji, text: fit(text) };
}

export function legStatus(leg: Leg): { emoji: string; text: string } {
  return { emoji: ":airplane:", text: leg.direction === "home" ? "Flying home" : fit(`Flying to ${leg.toPlace.city}`) };
}
