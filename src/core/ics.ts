/**
 * Reads an iCalendar (RFC 5545) feed into plain events. Recurring events are
 * expanded inside a window, with RECURRENCE-ID overrides and EXDATE applied.
 * Times become absolute instants (ms since epoch). An all-day event keeps its
 * dates instead, because when its day starts depends on where the place is.
 *
 * Zones: an IANA TZID (Google, iCloud, Fastmail, TripIt) is converted with
 * Intl. Any other TZID (Outlook writes Windows names) uses the feed's own
 * VTIMEZONE through ical.js. A floating time uses `defaultZone`.
 */
import ICAL from "ical.js";

export interface CalEvent {
  /** UID, or UID@RECURRENCE-ID for one instance of a recurring event */
  key: string;
  summary: string;
  location: string;
  description: string;
  cancelled: boolean;
  /** ATTENDEE lines; a meeting with others is not travel */
  attendees: number;
  allDay: boolean;
  /** timed events: instants in ms. All-day events: 0 (see the dates). */
  start: number;
  end: number;
  /** all-day events: YYYY-MM-DD; endDate is exclusive, as in the feed */
  startDate: string | null;
  endDate: string | null;
}

export interface ParseResult {
  events: CalEvent[];
  /** VEVENTs that could not be read, with the reason. Never contains text of the event. */
  skipped: string[];
}

const DAY = 86_400_000;
export const MAX_OCCURRENCES = 5_000;

type Time = InstanceType<typeof ICAL.Time>;
type Comp = InstanceType<typeof ICAL.Component>;

const pad = (n: number) => String(n).padStart(2, "0");
const dateOf = (t: Time) => `${t.year}-${pad(t.month)}-${pad(t.day)}`;

const zoneCache = new Map<string, Intl.DateTimeFormat | null>();
function formatter(zone: string): Intl.DateTimeFormat | null {
  if (!zoneCache.has(zone)) {
    try {
      zoneCache.set(
        zone,
        new Intl.DateTimeFormat("en-US", {
          timeZone: zone, hourCycle: "h23",
          year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
        }),
      );
    } catch {
      zoneCache.set(zone, null);
    }
  }
  return zoneCache.get(zone)!;
}

export const isIanaZone = (zone: string) => formatter(zone) !== null;

/** The offset of `zone` from UTC at instant `ms`, in ms. */
function offsetAt(fmt: Intl.DateTimeFormat, ms: number): number {
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(ms))) if (part.type !== "literal") p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
}

/** The instant at which the wall clock in `zone` reads the given time. */
export function wallToInstant(y: number, mo: number, d: number, h: number, mi: number, s: number, zone: string): number {
  const fmt = formatter(zone);
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  if (!fmt) return asUtc;
  // Two passes settle the offset across a DST change.
  let guess = asUtc - offsetAt(fmt, asUtc);
  guess = asUtc - offsetAt(fmt, guess);
  return guess;
}

/** Midnight at the start of a YYYY-MM-DD date in `zone`. */
export function midnight(date: string, zone: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return wallToInstant(y, m, d, 0, 0, 0, zone);
}

/** The YYYY-MM-DD date in `zone` at instant `ms`. */
export function dateIn(ms: number, zone: string): string {
  const fmt = formatter(zone);
  if (!fmt) return new Date(ms).toISOString().slice(0, 10);
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(ms))) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day}`;
}

function instantOf(t: Time, tzParam: string | null, defaultZone: string): number {
  const zone = t.zone?.tzid;
  if (zone === "UTC") return t.toUnixTime() * 1000;
  const name = tzParam ?? (zone && zone !== "floating" ? zone : null);
  if (name && isIanaZone(name)) return wallToInstant(t.year, t.month, t.day, t.hour, t.minute, t.second, name);
  if (name && zone && zone !== "floating") return t.toUnixTime() * 1000; // feed's VTIMEZONE
  return wallToInstant(t.year, t.month, t.day, t.hour, t.minute, t.second, defaultZone);
}

const text = (c: Comp, name: string) => {
  const v = c.getFirstPropertyValue(name);
  return typeof v === "string" ? v.trim() : "";
};
const tzParamOf = (c: Comp, name: string): string | null => {
  const p = c.getFirstProperty(name)?.getParameter("tzid");
  return typeof p === "string" && p ? p : null;
};

export interface ParseOptions {
  /** window, ms: an event is kept when it overlaps [from, to) */
  from: number;
  to: number;
  /** zone for floating times; also the guard zone for all-day overlap */
  defaultZone: string;
}

/** Every event in the window, ordered by start. Never throws on a bad VEVENT. */
export function parseIcs(ics: string, opt: ParseOptions): ParseResult {
  const events: CalEvent[] = [];
  const skipped: string[] = [];
  let root: Comp;
  try {
    root = new ICAL.Component(ICAL.parse(ics));
  } catch (e) {
    return { events, skipped: [`feed is not iCalendar: ${(e as Error).message}`] };
  }
  for (const tz of root.getAllSubcomponents("vtimezone")) {
    try {
      ICAL.TimezoneService.register(tz);
    } catch {
      /* an unreadable VTIMEZONE only matters if an event uses it */
    }
  }

  const vevents = root.getAllSubcomponents("vevent");
  const overrides = new Map<string, Comp[]>();
  const masters: Comp[] = [];
  for (const c of vevents) {
    if (c.hasProperty("recurrence-id")) {
      const uid = text(c, "uid");
      if (!overrides.has(uid)) overrides.set(uid, []);
      overrides.get(uid)!.push(c);
    } else masters.push(c);
  }
  const masterUids = new Set(masters.map((c) => text(c, "uid")));

  // A generous window for all-day dates: the zone of the place is not known
  // yet, so keep anything within a day either side.
  const lo = opt.from - DAY;
  const hi = opt.to + DAY;

  const emit = (c: Comp, s: Time, e: Time | null, key: string) => {
    const allDay = s.isDate;
    const base = {
      key,
      summary: text(c, "summary"),
      location: text(c, "location"),
      description: text(c, "description"),
      cancelled: text(c, "status").toUpperCase() === "CANCELLED",
      attendees: c.getAllProperties("attendee").length,
      allDay,
    };
    if (allDay) {
      const startDate = dateOf(s);
      let endDate: string;
      if (e && e.isDate && dateOf(e) > startDate) endDate = dateOf(e);
      else {
        const next = s.clone();
        next.adjust(1, 0, 0, 0);
        endDate = dateOf(next);
      }
      const a = Date.parse(startDate + "T00:00:00Z");
      const b = Date.parse(endDate + "T00:00:00Z");
      if (b > lo && a < hi) events.push({ ...base, start: 0, end: 0, startDate, endDate });
      return;
    }
    const start = instantOf(s, tzParamOf(c, "dtstart"), opt.defaultZone);
    let end = e ? instantOf(e, tzParamOf(c, "dtend") ?? tzParamOf(c, "dtstart"), opt.defaultZone) : start;
    if (end < start) end = start;
    if (end > opt.from && start < opt.to) events.push({ ...base, start, end, startDate: null, endDate: null });
    else if (end === start && start >= opt.from && start < opt.to) events.push({ ...base, start, end, startDate: null, endDate: null });
  };

  for (const c of masters) {
    const uid = text(c, "uid") || "(no uid)";
    try {
      const ev = new ICAL.Event(c);
      for (const o of overrides.get(uid) ?? []) ev.relateException(o);
      if (!ev.isRecurring()) {
        emit(c, ev.startDate, ev.endDate, uid);
        continue;
      }
      const it = ev.iterator();
      let n = 0;
      for (let next = it.next(); next; next = it.next()) {
        if (++n > MAX_OCCURRENCES) {
          skipped.push(`recurring event ${uid}: more than ${MAX_OCCURRENCES} occurrences before the window ends`);
          break;
        }
        const occStartMs = next.toUnixTime() * 1000;
        if (occStartMs > hi) break;
        const occ = ev.getOccurrenceDetails(next);
        if (occ.endDate.toUnixTime() * 1000 < lo) continue;
        const comp = occ.item.component;
        emit(comp, occ.startDate, occ.endDate, `${uid}@${next.toString()}`);
      }
    } catch (e) {
      skipped.push(`event ${uid}: ${(e as Error).message}`);
    }
  }
  // An override whose master is missing still describes a real occurrence.
  for (const [uid, list] of overrides) {
    if (masterUids.has(uid)) continue;
    for (const c of list) {
      try {
        const ev = new ICAL.Event(c);
        emit(c, ev.startDate, ev.endDate, `${uid}@${c.getFirstPropertyValue("recurrence-id")}`);
      } catch (e) {
        skipped.push(`event ${uid}: ${(e as Error).message}`);
      }
    }
  }

  const sortKey = (e: CalEvent) => (e.allDay ? Date.parse(e.startDate + "T00:00:00Z") : e.start);
  events.sort((a, b) => sortKey(a) - sortKey(b));
  return { events, skipped };
}

/** Fetches a feed. Refuses a 200 whose body is not iCalendar (a sign-in page). The URL is a secret: it never appears in an error. */
export async function fetchIcs(url: string, fetcher: typeof fetch = fetch, timeoutMs = 20_000): Promise<string> {
  const target = url.trim().replace(/^webcal:\/\//i, "https://");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetcher(target, { signal: ctrl.signal, headers: { accept: "text/calendar, */*" } });
    if (!res.ok) throw new Error(`calendar feed answered HTTP ${res.status}`);
    const body = await res.text();
    if (!/^\s*BEGIN:VCALENDAR/i.test(body)) throw new Error("calendar feed did not return iCalendar data (is the link still valid?)");
    return body;
  } catch (e) {
    const msg = (e as Error).name === "AbortError" ? "calendar feed timed out" : (e as Error).message;
    throw new Error(msg.split(target).join("<feed url>").split(url).join("<feed url>"));
  } finally {
    clearTimeout(timer);
  }
}
