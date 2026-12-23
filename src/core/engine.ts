/**
 * Reading feeds and working out where someone is over time. Host-neutral:
 * the Worker and the Node preview both use it.
 */
import { classify, isFlight, isStay, type Flight, type Stay } from "./classify.ts";
import { fetchIcs, midnight, parseIcs, type CalEvent } from "./ics.ts";
import { distanceKm, findCity, placeFromSetting, placeOfAirport } from "./places.ts";
import { DEFAULTS, resolve, type ResolveOptions, type Where } from "./resolve.ts";
import { DEFAULT_TEMPLATES, statusFor, type Status, type StatusTemplates } from "./status.ts";

export interface Feed {
  name: string;
  url: string;
  enabled: boolean;
}

export interface Config {
  feeds: Feed[];
  /** an IATA code ("PDX") or a city ("Portland, OR"); empty = no home */
  home: string;
  homeRadiusKm: number;
  /** IANA zone for floating times and all-day stays whose place has no known zone */
  timezone: string;
  arrivalHoldHours: number;
  templates: StatusTemplates;
  /** how finely the status follows you on the ground; see Granularity */
  granularity: Granularity;
  /** read a city from titles such as "In Boston" */
  titlePlaces: boolean;
}

export const DEFAULT_CONFIG: Config = {
  feeds: [],
  home: "",
  homeRadiusKm: DEFAULTS.homeRadiusKm,
  timezone: "UTC",
  arrivalHoldHours: DEFAULTS.arrivalHoldMs / 3600_000,
  templates: DEFAULT_TEMPLATES,
  granularity: "trip",
  titlePlaces: true,
};

export function withDefaults(c: Partial<Config> | null | undefined): Config {
  return { ...DEFAULT_CONFIG, ...(c ?? {}), templates: { ...DEFAULT_TEMPLATES, ...(c?.templates ?? {}) } };
}

const DAY = 86_400_000;
export const LOOK_BACK_DAYS = 45;
export const LOOK_AHEAD_DAYS = 15;

export interface Loaded {
  events: CalEvent[];
  problems: string[];
}

export async function loadEvents(config: Config, now: number, fetcher: typeof fetch = fetch, backDays = LOOK_BACK_DAYS, aheadDays = LOOK_AHEAD_DAYS): Promise<Loaded> {
  const events: CalEvent[] = [];
  const problems: string[] = [];
  const feeds = config.feeds.filter((f) => f.enabled && f.url.trim());
  if (!feeds.length) problems.push("no calendar feed is set");
  await Promise.all(
    feeds.map(async (f) => {
      try {
        const ics = await fetchIcs(f.url, fetcher);
        const r = parseIcs(ics, { from: now - backDays * DAY, to: now + aheadDays * DAY, defaultZone: config.timezone });
        for (const e of r.events) events.push({ ...e, key: `${f.name}:${e.key}` });
        for (const s of r.skipped) problems.push(`${f.name}: ${s}`);
      } catch (e) {
        problems.push(`${f.name}: ${(e as Error).message}`);
      }
    }),
  );
  return { events, problems };
}

export interface Plan {
  flights: Flight[];
  stays: Stay[];
  ignored: Record<string, number>;
  options: ResolveOptions;
}

export function plan(events: CalEvent[], config: Config): Plan {
  const flights: Flight[] = [];
  const stays: Stay[] = [];
  const ignored: Record<string, number> = {};
  for (const ev of events) {
    const c = classify(ev, { titlePlaces: config.titlePlaces });
    if (isFlight(c)) flights.push(c);
    else if (isStay(c)) stays.push(c);
    else ignored[c.reason] = (ignored[c.reason] ?? 0) + 1;
  }
  // Same-named cities (Portland OR / Portland ME): prefer the one near a
  // flight that lands within two days of the stay starting.
  const options: ResolveOptions = {
    ...DEFAULTS,
    home: placeFromSetting(config.home),
    homeRadiusKm: config.homeRadiusKm,
    arrivalHoldMs: config.arrivalHoldHours * 3600_000,
    defaultZone: config.timezone,
  };
  const byKey = new Map(events.map((e) => [e.key, e]));
  for (let i = 0; i < stays.length; i++) {
    const s = stays[i];
    const startGuess = s.allDay ? Date.parse(s.startDate + "T12:00:00Z") : s.start;
    const f = flights
      .filter((x) => Math.abs(x.arr - startGuess) < 2 * DAY)
      .sort((a, b) => Math.abs(a.arr - startGuess) - Math.abs(b.arr - startGuess))[0];
    if (!f || distanceKm(s.place, f.to) <= options.metroRadiusKm) continue;
    const better = findCity(byKey.get(s.key)!.location, { near: f.to });
    if (better && distanceKm(better, f.to) <= options.metroRadiusKm) stays[i] = { ...s, place: better };
  }
  return { flights, stays, ignored, options };
}

export function whereAt(p: Plan, now: number): Where {
  return resolve(now, p.flights, p.stays, p.options);
}

/**
 * How finely the status follows you on the ground.
 * - "trip": one place for each stretch between flights, the place you spend
 *   most of that stretch at. A meeting in the next town over does not flip
 *   the status. The default.
 * - "airport": the city of the airport you flew into, for the whole stretch.
 *   Stretches with no flight (a drive) fall back to "trip".
 * - "stay": follow each stay and timed event as it happens.
 */
export type Granularity = "trip" | "airport" | "stay";

export interface Span {
  from: number;
  to: number;
  where: Where;
}

/** Where you are over a period, one span per change, before smoothing. */
export function timeline(p: Plan, config: Config, from: number, to: number): Span[] {
  const points = new Set<number>([from]);
  const add = (t: number) => {
    if (t > from && t < to) points.add(t);
  };
  for (const f of p.flights) {
    add(f.dep);
    add(f.arr);
    add(f.arr + p.options.arrivalHoldMs);
  }
  for (const s of p.stays) {
    const zone = s.place.tz ?? config.timezone;
    if (s.allDay) {
      add(midnight(s.startDate!, zone));
      add(midnight(s.endDate!, zone));
    } else {
      add(s.start);
      add(s.end);
    }
  }
  const sorted = [...points].sort((a, b) => a - b);
  const spans: Span[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const where = whereAt(p, sorted[i]);
    const end = sorted[i + 1] ?? to;
    const last = spans[spans.length - 1];
    if (last && sameWhere(last.where, where)) last.to = end;
    else spans.push({ from: sorted[i], to: end, where });
  }
  return spans;
}

const placeKey = (w: Where) => (w.kind === "place" ? w.place.label : w.kind === "flight" ? `flight:${w.flight.key}` : w.kind);
const sameWhere = (a: Where, b: Where) => placeKey(a) === placeKey(b);

/**
 * Gives each stretch on the ground one place. A stretch is a run of place
 * spans with no flight, home or gap inside it, cut again wherever the place
 * moves beyond the metro radius (a drive to another city).
 */
export function smooth(spans: Span[], granularity: Granularity, metroRadiusKm: number): Span[] {
  if (granularity === "stay") return spans;
  const out: Span[] = spans.map((s) => ({ ...s }));
  let i = 0;
  while (i < out.length) {
    if (out[i].where.kind !== "place") {
      i++;
      continue;
    }
    const anchor = (out[i].where as Extract<Where, { kind: "place" }>).place;
    let j = i;
    while (j + 1 < out.length && out[j + 1].where.kind === "place" &&
      distanceKm((out[j + 1].where as Extract<Where, { kind: "place" }>).place, anchor) <= metroRadiusKm) j++;
    const run = out.slice(i, j + 1);
    let chosen: Extract<Where, { kind: "place" }>["place"] | null = null;
    const before = out[i - 1];
    if (granularity === "airport" && before?.where.kind === "flight" && before.to === out[i].from) {
      chosen = placeOfAirport(before.where.flight.to);
    }
    if (!chosen) {
      const time = new Map<string, { place: typeof anchor; ms: number }>();
      for (const s of run) {
        const pl = (s.where as Extract<Where, { kind: "place" }>).place;
        const cur = time.get(pl.label) ?? { place: pl, ms: 0 };
        cur.ms += s.to - s.from;
        time.set(pl.label, cur);
      }
      chosen = [...time.values()].sort((a, b) => b.ms - a.ms)[0].place;
    }
    const merged: Span = {
      from: run[0].from,
      to: run[run.length - 1].to,
      where: { kind: "place", place: chosen, source: (run[0].where as Extract<Where, { kind: "place" }>).source, until: run[run.length - 1].to },
    };
    out.splice(i, run.length, merged);
    i++;
  }
  return out;
}

const WINDOW = 21 * DAY;

/** Where you are now, at the configured granularity. */
export function whereNow(p: Plan, config: Config, now: number): Where {
  if (config.granularity === "stay") return whereAt(p, now);
  const spans = smooth(timeline(p, config, now - WINDOW, now + WINDOW), config.granularity, p.options.metroRadiusKm);
  const hit = spans.find((s) => s.from <= now && now < s.to);
  return hit?.where ?? whereAt(p, now);
}

export interface Segment {
  from: number;
  to: number;
  status: Status | null;
}

/** The status over a period: one segment per change. */
export function preview(p: Plan, config: Config, from: number, to: number): Segment[] {
  const spans = smooth(timeline(p, config, from - WINDOW, to), config.granularity, p.options.metroRadiusKm);
  const segs: Segment[] = [];
  for (const s of spans) {
    if (s.to <= from) continue;
    const status = statusFor(s.where, config.templates);
    const start = Math.max(s.from, from);
    const last = segs[segs.length - 1];
    if (last && same(last.status, status)) last.to = s.to;
    else segs.push({ from: start, to: s.to, status });
  }
  return segs;
}

const same = (a: Status | null, b: Status | null) => (a?.text ?? "") === (b?.text ?? "") && (a?.emoji ?? "") === (b?.emoji ?? "");

export function describe(w: Where): string {
  switch (w.kind) {
    case "flight": return `in the air ${w.flight.from?.code ?? "?"} → ${w.flight.to.code}`;
    case "place": return `${w.source === "landed" ? "just landed in" : "at"} ${w.place.label}`;
    case "home": return "home";
    default: return "no travel on the calendar";
  }
}
