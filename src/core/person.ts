/** Everything kept for one person, in one KV record. No event text. */
import type { Rule } from "./rules.ts";
import { DEFAULT_WORDING } from "./wording.ts";
import type { Stop } from "./trips.ts";

export interface LastSet {
  text: string;
  emoji: string;
  expiration: number;
  source: "calendar" | "webhook";
  /** the stop (trip key # index) or flight leg a calendar status was for */
  for: string | null;
}

export interface TripRecord {
  status: "suggested" | "accepted" | "skipped";
  start: number;
  end: number;
  /** the rule that applied it, if any */
  rule: string | null;
  /** per stop key: the person edited or cleared the status; leave that stop alone */
  held: Record<string, "edited" | "cleared">;
  /** stop keys a "make a rule?" offer was sent for */
  offered: string[];
  /** the DM about this trip, to update it in place */
  ts: string | null;
  /** per stop index: wording chosen in Edit for this trip only */
  wording: Record<string, { emoji: string; text: string }>;
  /** suggested again because an accepted trip moved; the old status stays until answered */
  changed: boolean;
  /** the trip's stops and evidence when it was recorded: places only, for buttons and rules */
  stops: Stop[];
  evidence: string[];
}

/** A trip from the look back at setup, for the Home tab: dates, places and evidence labels only. */
export interface PastTrip {
  start: number;
  end: number;
  places: string;
  evidence: string[];
}

export interface Preset {
  name: string;
  emoji: string;
  text: string;
  minutes: number | null;
}

export interface Person {
  id: string;
  tokenEnc: string;
  feedsEnc: string;
  home: string;
  homeRadiusKm: number;
  /** Slack time zone, IANA */
  tz: string | null;
  emoji: string;
  text: string;
  flightStatuses: boolean;
  titlePlaces: boolean;
  pausedUntil: number | null;
  rules: Rule[];
  trips: Record<string, TripRecord>;
  lastSet: LastSet | null;
  hookHash: string | null;
  /** the webhook secret, encrypted, so the Home tab can show the URL again */
  hookEnc: string | null;
  presets: Preset[];
  /** the DM channel with the bot */
  dm: string | null;
  /** a feed failed on the last run: shown on the Home tab */
  problem: string | null;
  /** trips found in the 60 days before setup, shown until hidden */
  pastTrips?: PastTrip[] | null;
}

export function newPerson(id: string): Person {
  return {
    id, tokenEnc: "", feedsEnc: "", home: "", homeRadiusKm: 60, tz: null,
    emoji: DEFAULT_WORDING.emoji, text: DEFAULT_WORDING.text,
    flightStatuses: true, titlePlaces: true, pausedUntil: null,
    rules: [], trips: {}, lastSet: null, hookHash: null, hookEnc: null, presets: [], dm: null, problem: null, pastTrips: null,
  };
}
