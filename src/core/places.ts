/**
 * Airports and cities, looked up in the bundled tables (src/data/places.ts).
 * Lookups search the table text directly instead of building a map, so a
 * cold start costs no parsing: the Worker's CPU budget is small.
 */
import { AIRPORTS, CITIES } from "../data/places.ts";

export interface Place {
  /** display name, e.g. "Sunnyvale, CA" or "Paris, France" */
  label: string;
  city: string;
  region: string;
  country: string;
  lat: number | null;
  lon: number | null;
  /** IANA zone, when known */
  tz: string | null;
}

export interface Airport {
  code: string;
  city: string;
  region: string;
  country: string;
  lat: number;
  lon: number;
}

function lineAt(table: string, key: string, from = 0): { line: string; next: number } | null {
  const i = table.indexOf("\n" + key + "\t", from);
  if (i < 0) return null;
  const end = table.indexOf("\n", i + 1);
  return { line: table.slice(i + 1, end), next: end };
}

/** Words that look like airport codes but are not, in titles and addresses. */
const NOT_CODES = new Set([
  "THE", "AND", "FOR", "VIA", "USA", "LLC", "INC", "LTD", "CEO", "CFO", "OOO", "PTO", "TBD", "ETA", "ETD",
  "PDT", "PST", "MDT", "MST", "CDT", "CST", "EDT", "EST", "AKT", "HST", "UTC", "GMT", "BST", "CET", "AST",
  "API", "FAQ", "PDF", "SMS", "APP", "MTG", "CAL", "NEW", "RES", "NON", "ONE", "TWO", "DAY", "OUT", "OFF",
  "ARR", "DEP", "AIR", "SEAT", "ROW", "REF", "CONF", "GATE", "ALL", "ANY", "YES", "NOT", "ZIP", "APT", "STE",
]);

const airportCache = new Map<string, Airport | null>();
export function airport(code: string): Airport | null {
  if (!airportCache.has(code)) airportCache.set(code, readAirport(code));
  return airportCache.get(code)!;
}

function readAirport(code: string): Airport | null {
  if (!/^[A-Z]{3}$/.test(code) || NOT_CODES.has(code)) return null;
  const hit = lineAt(AIRPORTS, code);
  if (!hit) return null;
  const [c, lat, lon, city, region, country] = hit.line.split("\t");
  return { code: c, lat: Number(lat), lon: Number(lon), city: cleanAirportCity(city), region, country };
}

/** "Paris (Roissy-en-France, Val-d'Oise)" -> "Paris"; "Arcata/Eureka" -> "Arcata". */
function cleanAirportCity(s: string): string {
  return s.replace(/\s*\(.*\)\s*/g, "").split("/")[0].split(",")[0].trim();
}

interface CityRow { name: string; admin: string; country: string; lat: number; lon: number; tz: string }

function parseCity(line: string): CityRow {
  const [name, admin, country, lat, lon, tz] = line.split("\t");
  return { name, admin, country, lat: Number(lat), lon: Number(lon), tz };
}

/** Every city with this exact name, most populous first. */
const cityCache = new Map<string, CityRow[]>();
export function citiesNamed(name: string): CityRow[] {
  let rows = cityCache.get(name);
  if (!rows) {
    rows = readCities(name);
    if (cityCache.size > 5_000) cityCache.clear();
    cityCache.set(name, rows);
  }
  return rows;
}

function readCities(name: string): CityRow[] {
  const out: CityRow[] = [];
  const table = CITIES[name.slice(0, 2).toLowerCase()];
  if (!table) return out;
  let from = 0;
  for (let hit = lineAt(table, name, from); hit; hit = lineAt(table, name, from)) {
    out.push(parseCity(hit.line));
    from = hit.next - 1;
    if (out.length > 50) break;
  }
  return out;
}

const KM_PER_RAD = 6371;
export function distanceKm(a: { lat: number | null; lon: number | null }, b: { lat: number | null; lon: number | null }): number {
  if (a.lat == null || a.lon == null || b.lat == null || b.lon == null) return Infinity;
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * KM_PER_RAD * Math.asin(Math.min(1, Math.sqrt(h)));
}

let regionNames: Intl.DisplayNames | null | undefined;
function countryName(code: string): string {
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(["en"], { type: "region" });
    } catch {
      regionNames = null;
    }
  }
  return regionNames?.of(code) ?? code;
}

/** Countries where "City, ST" is the usual way to write a place. */
const REGION_STYLE = new Set(["US", "CA", "AU"]);

export function labelFor(city: string, region: string, country: string): string {
  if (REGION_STYLE.has(country) && /^[A-Z]{2,3}$/.test(region)) return `${city}, ${region}`;
  if (country) return `${city}, ${countryName(country)}`;
  return city;
}

function placeOf(c: CityRow): Place {
  return { label: labelFor(c.name, c.admin, c.country), city: c.name, region: c.admin, country: c.country, lat: c.lat, lon: c.lon, tz: c.tz };
}

const airportPlaceCache = new Map<string, Place>();
export function placeOfAirport(a: Airport): Place {
  let p = airportPlaceCache.get(a.code);
  if (!p) airportPlaceCache.set(a.code, (p = readAirportPlace(a)));
  return p;
}

function readAirportPlace(a: Airport): Place {
  // The airport's own coordinates; the zone comes from the nearest same-named city.
  const near = citiesNamed(a.city).find((c) => c.country === a.country && distanceKm(c, a) < 80);
  return {
    label: labelFor(a.city, a.region, a.country), city: a.city, region: a.region, country: a.country,
    lat: a.lat, lon: a.lon, tz: near?.tz ?? null,
  };
}

/** Words after a name that make it a street, not a city: "Main St", "Olympic Blvd". */
const STREET_WORDS = /^(st|st\.|street|ave|ave\.|avenue|blvd|blvd\.|boulevard|rd|rd\.|road|dr|dr\.|drive|way|ln|lane|pl|place|ct|court|pkwy|parkway|hwy|highway|real|plaza|sq|square|cir|circle|ter|terrace|trl|trail|row|alley|expy|expressway|fwy|freeway|pike|loop|walk)$/i;
const US_STATE = /^(A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|P[AR]|RI|S[CD]|T[NX]|UT|V[AIT]|W[AIVY])$/;

export interface FindOptions {
  /** prefer the candidate nearest this point when a name is ambiguous */
  near?: { lat: number; lon: number } | null;
}

/**
 * The city an address or place text names, or null. Reads LOCATION text only.
 * 1. "…, City, ST 12345" (a two-letter US state part) wins.
 * 2. Otherwise the rightmost run of 1-4 words that is a known city name and
 *    is not a street ("1200 Example St") or after a house number.
 */
export function findCity(text: string, opt: FindOptions = {}): Place | null {
  if (!text) return null;
  const normalized = text.replace(/\bD\.\s?C\.?(?=\W|$)/g, "DC");
  const parts = normalized.split(/\s*(?:,|\n|;|\s[-–—|]\s)\s*/).map((p) => p.trim()).filter(Boolean);

  // 1. State part
  for (let i = parts.length - 1; i > 0; i--) {
    const m = parts[i].match(/^([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?(?:\s+(?:USA|US|United States))?$/);
    if (!m || !US_STATE.test(m[1])) continue;
    const state = m[1];
    const words = parts[i - 1].split(/\s+/);
    for (let n = Math.min(4, words.length); n >= 1; n--) {
      const name = words.slice(words.length - n).join(" ");
      // GeoNames writes some cities in full: "New York City".
      const hit = [...citiesNamed(name), ...citiesNamed(`${name} City`)].find((c) => c.country === "US" && c.admin === state);
      if (hit) return placeOf({ ...hit, name }); // keep the name as written
    }
    const raw = parts[i - 1];
    if (!/\d/.test(raw) && raw.length <= 40) {
      return { label: `${raw}, ${state}`, city: raw, region: state, country: "US", lat: null, lon: null, tz: null };
    }
  }

  // 2. Rightmost known name
  type Hit = { place: Place; at: number; len: number; dist: number };
  let best: Hit | null = null;
  let pos = 0;
  for (const part of parts) {
    const words = part.split(/\s+/);
    for (let i = 0; i < words.length; i++) {
      for (let n = Math.min(4, words.length - i); n >= 1; n--) {
        const slice = words.slice(i, i + n);
        if (!/^\p{Lu}/u.test(slice[0])) continue;
        const after = words[i + n];
        const before = words[i - 1];
        if (after && STREET_WORDS.test(after)) continue;
        if (before && /^\d/.test(before)) continue;
        if (slice.some((w) => /\d/.test(w))) continue;
        const name = slice.join(" ").replace(/[.,]+$/, "");
        const found = citiesNamed(name);
        if (!found.length) continue;
        let row = found[0];
        let dist = Infinity;
        if (opt.near) {
          for (const c of found) {
            const d = distanceKm(c, opt.near);
            if (d < dist) {
              dist = d;
              row = c;
            }
          }
        }
        const hit: Hit = { place: placeOf(row), at: pos + i, len: n, dist };
        if (!best || hit.at + hit.len > best.at + best.len || (hit.at + hit.len === best.at + best.len && hit.len > best.len)) best = hit;
        break;
      }
    }
    pos += words.length;
  }
  return best?.place ?? null;
}

/** A place written as "City" or "City, ST" or an IATA code, for settings. */
export function placeFromSetting(s: string): Place | null {
  const t = s.trim();
  if (!t) return null;
  const a = airport(t.toUpperCase());
  if (/^[A-Za-z]{3}$/.test(t) && a) return placeOfAirport(a);
  return findCity(t);
}
