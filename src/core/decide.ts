/**
 * The decision for one person at one moment: what to do in Slack, which
 * messages to send, and the updated record. Pure: no I/O.
 *
 * Order of precedence for the status:
 * 1. A status someone else set (another app, the person, a webhook call
 *    that is still live) is never touched.
 * 2. Paused: no calendar status.
 * 3. An accepted trip covering now: the flight in the air, or the stop.
 *    A stop the person edited or cleared is left alone.
 * 4. Otherwise, a calendar status this tool set is cleared, unless the feed
 *    failed or a moved trip is waiting for an answer.
 */
import { dateIn } from "./ics.ts";
import type { LastSet, Person, TripRecord } from "./person.ts";
import { matchRule, type Rule } from "./rules.ts";
import type { SlackStatus } from "./slack.ts";
import { stopKey, type Stop, type Trip } from "./trips.ts";
import { legStatus, stopStatus } from "./wording.ts";

export type Msg =
  | { kind: "suggest"; trip: Trip; changed: boolean }
  | { kind: "applied"; trip: Trip; rule: Rule }
  | { kind: "offerRule"; trip: Trip; stopIndex: number; emoji: string; text: string };

export interface Decision {
  person: Person;
  slack: { set: SlackStatus } | { clear: true } | null;
  messages: Msg[];
}

const HOUR = 3600_000;
export const SUGGEST_AHEAD_MS = 36 * HOUR;
/** a status from another app that ends sooner than this is waited out */
export const TEMPORARY_MS = 4 * HOUR;
const KEEP_RECORDS_MS = 7 * 24 * HOUR;

export interface Desired {
  status: SlackStatus;
  /** stop key, or "leg:" + flight key */
  for: string;
}

/** What the status should be now for an accepted trip, or "hold", or null. */
export function desiredFor(person: Person, trip: Trip, rec: TripRecord, now: number, today: string): Desired | "hold" | null {
  const secs = (ms: number) => Math.floor(ms / 1000);
  const leg = trip.legs.find((l) => l.dep <= now && now < l.arr);
  if (leg) {
    if (!person.flightStatuses) return null;
    if (rec.held[`leg:${leg.key}`]) return "hold";
    return { status: { ...legStatus(leg), expiration: secs(leg.arr) }, for: `leg:${leg.key}` };
  }
  const i = trip.stops.findIndex((s) => s.start <= now && now < s.end);
  if (i < 0) return null;
  const stop = trip.stops[i];
  const key = stopKey(trip, i);
  if (rec.held[key]) return "hold";
  const own = rec.wording[String(i)];
  const words = own ? stopStatus(stop, own, null, person.tz) : stopStatus(stop, person, matchRule(stop, person.rules, today), person.tz);
  return { status: { ...words, expiration: secs(stop.end) }, for: key };
}

function newRecord(trip: Trip, status: TripRecord["status"], rule: string | null, changed: boolean): TripRecord {
  return { status, start: trip.start, end: trip.end, rule, held: {}, offered: [], ts: null, wording: {}, changed, stops: trip.stops, evidence: trip.evidence };
}

export function decide(input: Person, trips: Trip[], current: SlackStatus, now: number, feedOk: boolean): Decision {
  const person: Person = structuredClone(input);
  const messages: Msg[] = [];
  const nowSec = Math.floor(now / 1000);
  const today = dateIn(now, person.tz ?? "UTC");
  const paused = person.pausedUntil !== null && person.pausedUntil > now;
  if (person.pausedUntil !== null && !paused) person.pausedUntil = null;

  person.rules = person.rules.filter((r) => !r.expires || r.expires >= today);
  for (const [k, r] of Object.entries(person.trips)) if (r.end < now - KEEP_RECORDS_MS) delete person.trips[k];

  const byKey = new Map(trips.map((t) => [t.key, t]));
  const recordFor = (forKey: string) => {
    const tripKey = forKey.startsWith("leg:")
      ? trips.find((t) => t.legs.some((l) => `leg:${l.key}` === forKey))?.key ?? ""
      : forKey.split("#")[0];
    return { trip: byKey.get(tripKey), rec: person.trips[tripKey] };
  };

  // 1. What is in Slack now, against what this tool last set.
  const curEmpty = (current.expiration > 0 && current.expiration <= nowSec) || (!current.text && !current.emoji);
  let last: LastSet | null = person.lastSet;
  if (last && last.expiration > 0 && last.expiration <= nowSec) last = person.lastSet = null; // expired on its own
  const ours = !!last && !curEmpty && current.text === last.text && current.emoji === last.emoji;
  const foreign = !curEmpty && !ours;

  if (last && curEmpty) {
    // The person cleared it. A cleared stop stays cleared; a cleared webhook status lets the calendar back in.
    if (last.source === "calendar" && last.for) {
      const { rec } = recordFor(last.for);
      if (rec) rec.held[last.for] = "cleared";
    }
    last = person.lastSet = null;
  } else if (last && foreign) {
    const temporary = current.expiration > 0 && (current.expiration - nowSec) * 1000 < TEMPORARY_MS;
    if (!temporary && last.source === "calendar" && last.for && !last.for.startsWith("leg:")) {
      const { trip, rec } = recordFor(last.for);
      if (rec) {
        rec.held[last.for] = "edited";
        if (trip && !rec.offered.includes(last.for)) {
          rec.offered.push(last.for);
          messages.push({ kind: "offerRule", trip, stopIndex: Number(last.for.split("#")[1]), emoji: current.emoji, text: current.text });
        }
      }
    }
    last = person.lastSet = null;
  }

  // 2. Suggestions and rule matches for trips starting soon.
  if (feedOk && !paused) {
    for (const trip of trips) {
      const had = person.trips[trip.key];
      // A suggestion whose message never went out (Slack refused it) is sent again.
      if (had?.status === "suggested" && had.ts === null && trip.end > now) messages.push({ kind: "suggest", trip, changed: had.changed });
      if (had || trip.end <= now || trip.start - now > SUGGEST_AHEAD_MS) continue;
      const changed = Object.entries(person.trips).some(([k, r]) => k !== trip.key && r.status === "accepted" && r.start < trip.end && trip.start < r.end && !byKey.has(k));
      const rules = trip.stops.map((s: Stop) => matchRule(s, person.rules, today));
      if (!changed && trip.stops.length && rules.every(Boolean)) {
        person.trips[trip.key] = newRecord(trip, "accepted", rules[0]!.id, false);
        messages.push({ kind: "applied", trip, rule: rules[0]! });
      } else {
        person.trips[trip.key] = newRecord(trip, "suggested", null, changed);
        messages.push({ kind: "suggest", trip, changed });
      }
    }
  }

  // 3. The status this tool wants now.
  let desired: Desired | "hold" | null = null;
  if (!paused) {
    for (const trip of trips) {
      const rec = person.trips[trip.key];
      if (rec?.status !== "accepted" || now < trip.start || now >= trip.end) continue;
      desired = desiredFor(person, trip, rec, now, today);
      break;
    }
  }
  const waitingOnChange = Object.values(person.trips).some((r) => r.status === "suggested" && r.changed && r.start <= now && now < r.end);

  // 4. The Slack action.
  let slack: Decision["slack"] = null;
  if (foreign && desired && desired !== "hold" && current.text === desired.status.text && current.emoji === desired.status.emoji) {
    // Our status, put back by another app (a huddle ending, say): ours again.
    person.lastSet = { ...current, source: "calendar", for: desired.for };
  } else if (foreign || (ours && last!.source === "webhook") || desired === "hold") {
    slack = null;
  } else if (desired) {
    const s = desired.status;
    const same = ours && current.text === s.text && current.emoji === s.emoji && Math.abs(current.expiration - s.expiration) < 60;
    if (!same) {
      slack = { set: s };
      person.lastSet = { ...s, source: "calendar", for: desired.for };
    } else if (person.lastSet) {
      person.lastSet.for = desired.for;
    }
  } else if (ours && last!.source === "calendar" && feedOk && !waitingOnChange) {
    slack = { clear: true };
    person.lastSet = null;
  }
  return { person, slack, messages };
}
