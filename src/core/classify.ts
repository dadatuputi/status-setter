/**
 * Sorts calendar events into flights, stays and visits. A flight comes from
 * airport codes in the title or location, or from Depart/Arrive lines in the
 * description. A stay or visit comes from the LOCATION field only: titles
 * are never shown or used for places, because a travel calendar can hold
 * meeting titles that must not reach a status.
 */
import type { CalEvent } from "./ics.ts";
import { airport, findCity, placeOfAirport, type Airport, type Place } from "./places.ts";

export interface Flight {
  kind: "flight";
  key: string;
  from: Airport | null;
  to: Airport;
  dep: number;
  arr: number;
}

export interface Stay {
  /** "stay": all-day or multi-day (a hotel). "visit": a timed event at a place. */
  kind: "stay" | "visit";
  key: string;
  place: Place;
  allDay: boolean;
  /** timed: instants. all-day: dates, resolved to instants in the place's zone later. */
  start: number;
  end: number;
  startDate: string | null;
  endDate: string | null;
  /** the title or location names a hotel, or a lodging word */
  hotel: boolean;
  /** the place came from a title such as "In Boston", not from LOCATION */
  fromTitle: boolean;
}

export type Classified = Flight | Stay;

export interface Ignored {
  key: string;
  reason: "cancelled" | "online meeting" | "meeting with others" | "no place found";
}

const MEETING = /(https?:\/\/|zoom\.us|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com|gotomeeting|whereby\.com|chime\.aws|^microsoft teams|^zoom meeting|^google meet)/i;
const FLIGHTISH = /\b(flight|flights|flying|fly|airlines?|airways|itinerary|depart|departing|boarding)\b/i;
const HOTEL = /\b(hotel|stay|reservation|inn|suites?|resort|airbnb|vrbo|check-?in|marriott|courtyard|residence inn|hilton|hyatt|westin|sheraton|hampton|holiday inn|motel|lodge)\b/i;
/** "In Boston", "Travel to Chicago", "Trip to Seattle", "OOO - Denver", "Austin Trip" */
const TITLE_PLACE = [/^\s*(?:in|travel to|trip to|ooo\s*[-–—:]?|out of office\s*[-–—:]?)\s+(.+?)\s*$/i, /^\s*(.+?)\s+trip\s*$/i];

function placeFromTitle(summary: string): Place | null {
  for (const re of TITLE_PLACE) {
    const m = summary.match(re);
    if (!m) continue;
    // Only a name in the bundled city list: the status shows the list's name, never the title.
    const p = findCity(m[1].replace(/^(?:the)\s+/i, ""));
    if (p && p.lat !== null) return p;
  }
  return null;
}
const MAX_FLIGHT_MS = 24 * 3600_000;
const STAY_MIN_MS = 12 * 3600_000;

/** "PDX to SFO", "PDX-SFO", "PDX → SFO", "from SFO to LAX", "SFO / DCA" */
const ROUTE = /\b([A-Z]{3})\s*(?:to|-|–|—|→|->|>|\/|✈)\s*([A-Z]{3})\b/g;

function routeIn(text: string): { from: Airport; to: Airport } | null {
  let found: { from: Airport; to: Airport } | null = null;
  for (const m of text.matchAll(ROUTE)) {
    const a = airport(m[1]);
    const b = airport(m[2]);
    if (a && b && a.code !== b.code) {
      if (!found) found = { from: a, to: b };
      else found = { from: found.from, to: b }; // a chain of legs: first origin, last destination
    }
  }
  return found;
}

/** A code written in parentheses, "Portland, OR (PDX)", or leading, "PDX - Portland". */
function codeInLine(line: string): Airport | null {
  const paren = [...line.matchAll(/\(([A-Z]{3})\)/g)].map((m) => airport(m[1])).find(Boolean);
  if (paren) return paren;
  const lead = line.match(/:\s*([A-Z]{3})\s*[-–—]/);
  return lead ? airport(lead[1]) : null;
}

/** Depart:/Arrive: lines (Alaska, Delta, many agencies). First departure, last arrival. */
function routeInLines(description: string): { from: Airport | null; to: Airport } | null {
  let from: Airport | null = null;
  let to: Airport | null = null;
  for (const line of description.split(/\r?\n/)) {
    if (/^\s*(depart|departs|departing|departure|from)\b[^:]*:/i.test(line)) {
      const a = codeInLine(line);
      if (a && !from) from = a;
    } else if (/^\s*(arrive|arrives|arriving|arrival|to)\b[^:]*:/i.test(line)) {
      const a = codeInLine(line);
      if (a) to = a;
    }
  }
  if (!to) return null;
  if (from && from.code === to.code) return null;
  return { from, to };
}

/** Every known airport code in text that is not part of a longer word. */
function codesIn(text: string): Airport[] {
  const out: Airport[] = [];
  for (const m of text.matchAll(/(?<![A-Za-z])([A-Z]{3})(?![A-Za-z])/g)) {
    const a = airport(m[1]);
    if (a && !out.some((x) => x.code === a.code)) out.push(a);
  }
  return out;
}

export interface ClassifyOptions {
  /** used to choose between same-named cities, e.g. Portland OR / Portland ME */
  near?: { lat: number; lon: number } | null;
  /** read a city from titles such as "In Boston" (all-day or overnight events only); default true */
  titlePlaces?: boolean;
}

export function classify(ev: CalEvent, opt: ClassifyOptions = {}): Classified | Ignored {
  if (ev.cancelled) return { key: ev.key, reason: "cancelled" };
  if (MEETING.test(ev.location.trim())) return { key: ev.key, reason: "online meeting" };
  // Three or more attendees is a meeting, even when its title holds
  // acronyms that look like airport codes ("SEA - LAX sync"). Two is
  // common for travel: a booking invited from a personal calendar.
  if (ev.attendees >= 3) return { key: ev.key, reason: "meeting with others" };

  if (!ev.allDay && ev.end - ev.start <= MAX_FLIGHT_MS) {
    const route = routeIn(`${ev.summary}\n${ev.location}`) ?? routeInLines(ev.description);
    if (route) return { kind: "flight", key: ev.key, from: route.from, to: route.to, dep: ev.start, arr: ev.end };
    if (FLIGHTISH.test(ev.summary)) {
      const codes = codesIn(`${ev.summary} ${ev.location}`);
      if (codes.length === 1) return { kind: "flight", key: ev.key, from: null, to: codes[0], dep: ev.start, arr: ev.end };
    }
  }

  if (MEETING.test(ev.description) && !ev.location) return { key: ev.key, reason: "online meeting" };

  // A hotel booking exported as one timed event, check-in to checkout,
  // runs overnight: treat any timed event of 12 hours or more as a stay.
  const multiDay = !ev.allDay && ev.end - ev.start >= STAY_MIN_MS;
  let place = findCity(ev.location, { near: opt.near ?? null });
  // Only places from the bundled list: anything else is the event's own text.
  if (place && place.lat === null) place = null;
  let fromTitle = false;
  if (!place && (opt.titlePlaces ?? true) && (ev.allDay || multiDay)) {
    place = placeFromTitle(ev.summary);
    fromTitle = !!place;
  }
  if (!place) return { key: ev.key, reason: "no place found" };
  return {
    kind: ev.allDay || multiDay ? "stay" : "visit",
    key: ev.key,
    place,
    allDay: ev.allDay,
    start: ev.start,
    end: ev.end,
    startDate: ev.startDate,
    endDate: ev.endDate,
    hotel: HOTEL.test(`${ev.summary} ${ev.location}`),
    fromTitle,
  };
}

export const isFlight = (c: Classified | Ignored): c is Flight => "kind" in c && c.kind === "flight";
export const isStay = (c: Classified | Ignored): c is Stay => "kind" in c && (c.kind === "stay" || c.kind === "visit");
export { placeOfAirport };
