/**
 * Where you are at a given instant, from classified events.
 *
 * Rules, in order:
 * 1. In the air: a flight whose departure has passed and arrival has not.
 * 2. At a place: stays and visits that cover the instant, less two kinds:
 *    - one you have flown away from: it began before your last landing and
 *      is far from where that flight landed;
 *    - one you have not reached yet: a flight still to come lands near it
 *      and leaves before the stay ends (the hotel booked for the night you
 *      fly in), unless you already landed near it after it began.
 *    Of what is left, a timed visit beats an all-day stay, then the one
 *    that began latest wins.
 * 3. Landed away: no stay, but your last flight landed away from home.
 *    You are in the arrival city until your next flight if it leaves from
 *    there; with no such flight, for the hold window only.
 * 4. Otherwise nowhere: no status.
 * A result within the home radius is no status.
 */
import type { Flight, Stay } from "./classify.ts";
import { midnight } from "./ics.ts";
import { distanceKm, placeOfAirport, type Place } from "./places.ts";

export interface ResolveOptions {
  home: Place | null;
  homeRadiusKm: number;
  /** how far from an airport a stay still counts as "where that flight went" */
  metroRadiusKm: number;
  /** after landing away with no stay on the calendar, keep the arrival city this long */
  arrivalHoldMs: number;
  /** zone for all-day stays whose place has no known zone */
  defaultZone: string;
}

export const DEFAULTS: Omit<ResolveOptions, "home"> = {
  homeRadiusKm: 60,
  metroRadiusKm: 120,
  arrivalHoldMs: 12 * 3600_000,
  defaultZone: "UTC",
};

export type Where =
  | { kind: "flight"; flight: Flight; until: number }
  | { kind: "place"; place: Place; source: "stay" | "visit" | "landed"; until: number }
  | { kind: "home"; until: number | null }
  | { kind: "none"; until: number | null };

export interface Span {
  start: number;
  end: number;
}

/** A stay's interval: all-day dates become midnights in the place's zone. */
export function spanOf(s: Stay, defaultZone: string): Span {
  if (!s.allDay) return { start: s.start, end: s.end };
  const zone = s.place.tz ?? defaultZone;
  return { start: midnight(s.startDate!, zone), end: midnight(s.endDate!, zone) };
}

const near = (a: Place, b: { lat: number | null; lon: number | null }, km: number) => distanceKm(a, b) <= km;

export function resolve(now: number, flights: Flight[], stays: Stay[], opt: ResolveOptions): Where {
  const atHome = (p: Place) => !!opt.home && near(p, opt.home, opt.homeRadiusKm);
  const nextFlightAfter = (t: number) => flights.filter((f) => f.dep > t).sort((a, b) => a.dep - b.dep)[0] ?? null;

  // 1. In the air
  const airborne = flights.filter((f) => f.dep <= now && now < f.arr).sort((a, b) => b.dep - a.dep)[0];
  if (airborne) return { kind: "flight", flight: airborne, until: airborne.arr };

  // The last landing before now (any age: it only matters against stays that began before it)
  const landed = flights.filter((f) => f.arr <= now).sort((a, b) => b.arr - a.arr)[0] ?? null;
  const next = nextFlightAfter(now);

  // 2. At a place
  const candidates: { stay: Stay; span: Span }[] = [];
  for (const stay of stays) {
    const span = spanOf(stay, opt.defaultZone);
    if (!(span.start <= now && now < span.end)) continue;
    if (landed && span.start <= landed.arr && !near(stay.place, landed.to, opt.metroRadiusKm)) continue;
    const arrivedAlready = !!landed && landed.arr >= span.start && near(stay.place, landed.to, opt.metroRadiusKm);
    const notYet = !arrivedAlready && flights.some(
      (f) => f.dep > now && f.dep < span.end && near(stay.place, f.to, opt.metroRadiusKm),
    );
    if (notYet) continue;
    candidates.push({ stay, span });
  }
  candidates.sort((a, b) => {
    if (a.stay.kind !== b.stay.kind) return a.stay.kind === "visit" ? -1 : 1;
    return b.span.start - a.span.start;
  });
  const chosen = candidates[0];
  if (chosen) {
    const until = Math.min(chosen.span.end, next?.dep ?? Infinity);
    if (atHome(chosen.stay.place)) return { kind: "home", until };
    return { kind: "place", place: chosen.stay.place, source: chosen.stay.kind, until };
  }

  // 3. Landed away, no stay on the calendar. You are taken to be in the
  //    arrival city until your next flight if that flight leaves from the
  //    same area (a trip with no hotel on the calendar), else for the hold.
  if (landed) {
    const place = placeOfAirport(landed.to);
    const leavesFromHere = !!next && !!next.from && near(place, next.from, opt.metroRadiusKm) &&
      next.dep - landed.arr < 30 * 86_400_000;
    if (leavesFromHere || now - landed.arr < opt.arrivalHoldMs) {
      if (atHome(place)) return { kind: "home", until: next?.dep ?? null };
      const until = leavesFromHere ? next!.dep : Math.min(landed.arr + opt.arrivalHoldMs, next?.dep ?? Infinity);
      return { kind: "place", place, source: "landed", until };
    }
  }

  // 4. Nowhere in particular
  return { kind: "none", until: next?.dep ?? null };
}
