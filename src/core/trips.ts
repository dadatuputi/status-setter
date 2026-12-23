/**
 * Trips: what a person is asked about. A trip runs from leaving home to
 * coming back, as one or more stops (one place per stretch on the ground,
 * from the smoothed timeline) and the flights between them.
 *
 * A trip needs a flight or an overnight stay. A short timed event in
 * another city (a lunch with a LOCATION) is not a trip on its own.
 */
import type { Flight, Stay } from "./classify.ts";
import { dateIn } from "./ics.ts";
import { distanceKm, placeFromSetting, placeOfAirport, type Place } from "./places.ts";
import { spanOf } from "./resolve.ts";
import { smooth, timeline, type Config, type Plan, type Span } from "./engine.ts";

export interface Stop {
  place: Place;
  start: number;
  end: number;
  /** an overnight stay (all-day or 12 hours or more) covers this stop */
  hotel: boolean;
  /** the stop began with a landing */
  byAir: boolean;
  evidence: string[];
}

export interface Leg {
  key: string;
  from: string | null;
  to: string;
  toPlace: Place;
  dep: number;
  arr: number;
  /** leaving home, between two stops, or returning home */
  direction: "outbound" | "between" | "home";
}

export interface Trip {
  /** dates and places, never event text: "2026-09-07/2026-09-10/sunnyvale" */
  key: string;
  start: number;
  end: number;
  stops: Stop[];
  legs: Leg[];
  /** labels such as "Flight PDX→SFO", "Hotel in Sunnyvale", in time order */
  evidence: string[];
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** a gap with nowhere on the calendar shorter than this does not end a trip */
const BRIDGE_MS = 36 * HOUR;
const WINDOW = 21 * DAY;

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\w]+/g, "-").replace(/^-|-$/g, "");

export function tripsFrom(p: Plan, config: Config, from: number, to: number): Trip[] {
  const metro = p.options.metroRadiusKm;
  const spans = smooth(timeline(p, config, from - WINDOW, to + WINDOW), "trip", metro);

  // 1. Group spans into trips.
  const groups: Span[][] = [];
  let cur: Span[] | null = null;
  for (const s of spans) {
    const k = s.where.kind;
    if (k === "flight" || k === "place") {
      if (!cur) groups.push((cur = []));
      cur.push(s);
    } else if (k === "home" || s.to - s.from >= BRIDGE_MS) {
      cur = null;
    }
  }

  const home = placeFromSetting(config.home);
  const zone = config.timezone;
  const out: Trip[] = [];
  for (const g of groups) {
    const start = g[0].from;
    const end = g[g.length - 1].to;
    if (end <= from || start >= to) continue;

    const legs: Leg[] = [];
    const stops: Stop[] = [];
    let lastWasFlight = false;
    for (const s of g) {
      const w = s.where;
      if (w.kind === "flight") {
        legs.push(legOf(w.flight, home, config.homeRadiusKm, legs.length === 0 && stops.length === 0));
        lastWasFlight = true;
      } else if (w.kind === "place") {
        const prev = stops[stops.length - 1];
        if (prev && !lastWasFlight && near(prev.place, w.place, metro)) {
          prev.end = s.to;
        } else {
          stops.push({ place: w.place, start: s.from, end: s.to, hotel: false, byAir: lastWasFlight, evidence: [] });
        }
        lastWasFlight = false;
      }
    }

    // Overnight stays that back each stop: "Hotel in Sunnyvale".
    const items: { at: number; label: string }[] = legs.map((l) => ({ at: l.dep, label: l.from ? `Flight ${l.from}→${l.to}` : `Flight to ${l.to}` }));
    let backed = legs.length > 0;
    for (const stop of stops) {
      for (const st of p.stays) {
        if (st.kind !== "stay") continue;
        const sp = spanOf(st, st.place.tz ?? zone);
        if (sp.end <= stop.start || sp.start >= stop.end || !near(st.place, stop.place, metro)) continue;
        stop.hotel = true;
        backed = true;
        const label = labelOf(st);
        if (!stop.evidence.includes(label)) stop.evidence.push(label);
        if (!items.some((i) => i.label === label)) items.push({ at: Math.max(sp.start, stop.start), label });
      }
    }
    if (!backed || !stops.length && !legs.length) continue;
    items.sort((a, b) => a.at - b.at);

    const key = `${dateIn(start, zone)}/${dateIn(end, zone)}/${stops.map((s) => slug(s.place.city)).join("+") || legs.map((l) => slug(l.to)).join("+")}`;
    out.push({ key, start, end, stops, legs, evidence: items.map((i) => i.label) });
  }
  return out;
}

function near(a: Place, b: Place, km: number): boolean {
  return a.label === b.label || distanceKm(a, b) <= km;
}

function labelOf(st: Stay): string {
  if (st.fromTitle) return `Calendar: ${st.place.city}`;
  return `${st.hotel ? "Hotel" : "Stay"} in ${st.place.city}`;
}

function legOf(f: Flight, home: Place | null, homeRadiusKm: number, first: boolean): Leg {
  const toPlace = placeOfAirport(f.to);
  const direction = home && distanceKm(toPlace, home) <= homeRadiusKm ? "home" : first ? "outbound" : "between";
  return { key: f.key, from: f.from?.code ?? null, to: f.to.code, toPlace, dep: f.dep, arr: f.arr, direction };
}

export const stopKey = (trip: Trip, i: number) => `${trip.key}#${i}`;
