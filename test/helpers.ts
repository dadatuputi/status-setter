/** Builds small iCalendar feeds for tests. All names and addresses are invented. */
export interface Ev {
  uid?: string;
  summary?: string;
  location?: string;
  description?: string;
  /** "2026-06-01" for all-day, or an ISO instant "2026-06-01T10:40:00-07:00" */
  start: string;
  end: string;
  tzid?: string;
  status?: string;
  rrule?: string;
  exdate?: string;
  recurrenceId?: string;
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");

function dt(name: string, v: string, tzid?: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return `${name};VALUE=DATE:${v.replace(/-/g, "")}`;
  if (tzid) {
    // wall clock as written, in the named zone: "2026-06-01T10:40:00"
    return `${name};TZID=${tzid}:${v.slice(0, 19).replace(/[-:]/g, "")}`;
  }
  const z = new Date(v).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return `${name}:${z}`;
}

let n = 0;
export function ics(events: Ev[], extra: string[] = []): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...extra];
  for (const e of events) {
    lines.push("BEGIN:VEVENT", `UID:${e.uid ?? `ev${++n}@test`}`);
    lines.push(dt("DTSTART", e.start, e.tzid), dt("DTEND", e.end, e.tzid));
    if (e.recurrenceId) lines.push(dt("RECURRENCE-ID", e.recurrenceId, e.tzid));
    if (e.rrule) lines.push(`RRULE:${e.rrule}`);
    if (e.exdate) lines.push(dt("EXDATE", e.exdate, e.tzid));
    if (e.summary) lines.push(`SUMMARY:${esc(e.summary)}`);
    if (e.location) lines.push(`LOCATION:${esc(e.location)}`);
    if (e.description) lines.push(`DESCRIPTION:${esc(e.description)}`);
    if (e.status) lines.push(`STATUS:${e.status}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.join("\r\n") + "\r\n";
}

export const alaska = (date: string, from: string, to: string) =>
  ` Name(s): TEST PERSON\n Confirmation Code: ABCDEF\n\n ITINERARY\n\n ${date}\n   Depart: ${from}\n   Arrive: ${to}\n   Flight: AS 100\n`;

/** A fetch that serves feeds by URL, and records Slack calls. */
export function fakeFetch(feeds: Record<string, string>, slack: { status: { text: string; emoji: string; expiration: number } }) {
  const calls: { method: string; body: any }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url in feeds) return new Response(feeds[url], { status: 200 });
    const m = url.match(/^https:\/\/slack\.com\/api\/(.+)$/);
    if (m) {
      const method = m[1];
      const raw = init?.body;
      const body = raw instanceof URLSearchParams ? Object.fromEntries(raw) : raw ? JSON.parse(String(raw)) : undefined;
      calls.push({ method, body });
      if (method === "users.profile.get") {
        return Response.json({ ok: true, profile: { status_text: slack.status.text, status_emoji: slack.status.emoji, status_expiration: slack.status.expiration } });
      }
      if (method === "users.profile.set") {
        slack.status = { text: body.profile.status_text, emoji: body.profile.status_emoji, expiration: body.profile.status_expiration };
        return Response.json({ ok: true });
      }
      if (method === "conversations.open") return Response.json({ ok: true, channel: { id: "D1" } });
      if (method === "chat.postMessage") return Response.json({ ok: true, ts: `${calls.length}.000` });
      if (method === "users.info") return Response.json({ ok: true, user: { tz: "America/Los_Angeles" } });
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetch: f, calls };
}

/** An in-memory KV namespace that counts writes. */
export function fakeKV() {
  const m = new Map<string, string>();
  const kv = {
    writes: 0,
    data: m,
    async get(k: string) { return m.get(k) ?? null; },
    async put(k: string, v: string, _opts?: unknown) { kv.writes++; m.set(k, v); },
    async delete(k: string) { m.delete(k); },
    async list(o: { prefix?: string } = {}) {
      return { keys: [...m.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
  };
  return kv;
}
