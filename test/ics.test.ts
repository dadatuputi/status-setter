import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchIcs, parseIcs } from "../src/core/ics.ts";
import { ics } from "./helpers.ts";

const W = { from: Date.parse("2026-01-01T00:00:00Z"), to: Date.parse("2027-01-01T00:00:00Z"), defaultZone: "America/Los_Angeles" };

test("all-day events keep their dates; the end date is exclusive", () => {
  const { events } = parseIcs(ics([{ start: "2026-09-07", end: "2026-09-11", location: "1 Main St  Sunnyvale" }]), W);
  assert.equal(events.length, 1);
  assert.equal(events[0].allDay, true);
  assert.equal(events[0].startDate, "2026-09-07");
  assert.equal(events[0].endDate, "2026-09-11");
});

test("a TZID wall clock becomes the right instant", () => {
  const { events } = parseIcs(ics([{ start: "2026-09-07T09:00:00", end: "2026-09-07T10:56:00", tzid: "America/Los_Angeles" }]), W);
  assert.equal(new Date(events[0].start).toISOString(), "2026-09-07T16:00:00.000Z");
});

test("a time zone across the DST change", () => {
  const { events } = parseIcs(ics([{ start: "2026-11-02T09:00:00", end: "2026-11-02T10:00:00", tzid: "America/New_York" }]), W);
  assert.equal(new Date(events[0].start).toISOString(), "2026-11-02T14:00:00.000Z");
});

test("UTC times are read as UTC", () => {
  const { events } = parseIcs(ics([{ start: "2026-09-07T16:00:00Z", end: "2026-09-07T17:56:00Z" }]), W);
  assert.equal(events[0].start, Date.parse("2026-09-07T16:00:00Z"));
});

test("a floating time uses the default zone", () => {
  const raw = ics([{ start: "2026-09-07T16:00:00Z", end: "2026-09-07T17:00:00Z" }]).replace(/DTSTART:(\d{8}T\d{6})Z/, "DTSTART:$1").replace(/DTEND:(\d{8}T\d{6})Z/, "DTEND:$1");
  const { events } = parseIcs(raw, W);
  assert.equal(new Date(events[0].start).toISOString(), "2026-09-07T23:00:00.000Z");
});

test("recurrence: EXDATE removes one, an override moves one", () => {
  const feed = ics([
    { uid: "r1", summary: "weekly", start: "2026-03-02T09:00:00", end: "2026-03-02T10:00:00", tzid: "America/Los_Angeles", rrule: "FREQ=WEEKLY;COUNT=4", exdate: "2026-03-09T09:00:00" },
    { uid: "r1", summary: "moved", start: "2026-03-17T11:00:00", end: "2026-03-17T12:00:00", tzid: "America/Los_Angeles", recurrenceId: "2026-03-16T09:00:00" },
  ]);
  const { events } = parseIcs(feed, W);
  assert.deepEqual(events.map((e) => e.summary), ["weekly", "moved", "weekly"]);
});

test("cancelled events are flagged, not dropped", () => {
  const { events } = parseIcs(ics([{ start: "2026-09-07", end: "2026-09-08", status: "CANCELLED" }]), W);
  assert.equal(events[0].cancelled, true);
});

test("events outside the window are left out", () => {
  const { events } = parseIcs(ics([{ start: "2025-01-01", end: "2025-01-02" }]), W);
  assert.equal(events.length, 0);
});

test("not iCalendar: reported, not thrown", () => {
  const r = parseIcs("<html>sign in</html>", W);
  assert.equal(r.events.length, 0);
  assert.match(r.skipped[0], /not iCalendar/);
});

test("fetchIcs refuses a sign-in page and never repeats the secret URL", async () => {
  const url = "https://calendar.example.com/private-SECRET123/basic.ics";
  const f = (async () => new Response("<html>Sign in</html>", { status: 200 })) as typeof fetch;
  await assert.rejects(fetchIcs(url, f), (e: Error) => /did not return iCalendar/.test(e.message) && !e.message.includes("SECRET123"));
  const g = (async () => { throw new Error(`connect failed for ${url}`); }) as typeof fetch;
  await assert.rejects(fetchIcs(url, g), (e: Error) => !e.message.includes("SECRET123"));
});

test("webcal:// is fetched over https", async () => {
  let seen = "";
  const f = (async (u: RequestInfo | URL) => { seen = String(u); return new Response(ics([])); }) as typeof fetch;
  await fetchIcs("webcal://calendar.example.com/x.ics", f);
  assert.equal(seen, "https://calendar.example.com/x.ics");
});
