import { test } from "node:test";
import assert from "node:assert/strict";
import { parseIcs } from "../src/core/ics.ts";
import { plan, preview, whereAt, withDefaults, type Config } from "../src/core/engine.ts";
import { statusFor } from "../src/core/status.ts";
import { alaska, ics, type Ev } from "./helpers.ts";

const PT = "America/Los_Angeles";
const config: Config = withDefaults({ home: "PDX", timezone: PT });
const at = (events: Ev[], when: string, c: Config = config) => {
  const { events: parsed } = parseIcs(ics(events), { from: Date.parse("2026-01-01T00:00:00Z"), to: Date.parse("2027-01-01T00:00:00Z"), defaultZone: PT });
  return statusFor(whereAt(plan(parsed, c), Date.parse(when)), c.templates)?.text ?? null;
};

// A four-night trip: hotel Mon-Thu (checkout Thu), out Mon morning, back Thu night.
const trip: Ev[] = [
  { summary: "Reservation at Example Inn", location: "100 El Camino Real  Sunnyvale", start: "2026-09-07", end: "2026-09-11" },
  { summary: "UA 101 PDX to SFO", start: "2026-09-07T09:00:00-07:00", end: "2026-09-07T10:56:00-07:00" },
  { summary: "UA 102 SFO to PDX", start: "2026-09-10T20:50:00-07:00", end: "2026-09-10T22:45:00-07:00" },
];

test("a trip: before, in the air, there, flying home, home", () => {
  assert.equal(at(trip, "2026-09-07T08:00:00-07:00"), null, "hotel day starts, but the flight has not left");
  assert.equal(at(trip, "2026-09-07T10:00:00-07:00"), "Flying PDX → SFO");
  assert.equal(at(trip, "2026-09-07T12:00:00-07:00"), "In Sunnyvale, CA");
  assert.equal(at(trip, "2026-09-09T03:00:00-07:00"), "In Sunnyvale, CA");
  assert.equal(at(trip, "2026-09-10T18:00:00-07:00"), "In Sunnyvale, CA", "checkout day, before the flight");
  assert.equal(at(trip, "2026-09-10T21:00:00-07:00"), "Flying SFO → PDX");
  assert.equal(at(trip, "2026-09-10T23:00:00-07:00"), null, "landed home, though the hotel's last day runs to midnight");
});

test("overlapping stays: the flight between them decides", () => {
  const evs: Ev[] = [
    { location: "200 W El Camino Real  Mountain View", start: "2026-06-22", end: "2026-06-26" },
    { location: "500 Water St SW, Washington, DC 20024", start: "2026-06-25", end: "2026-06-27" },
    { summary: "UA 104 SFO to DCA", start: "2026-06-25T14:18:00-07:00", end: "2026-06-25T22:30:00-04:00" },
    { summary: "Your Itinerary: DCA-PDX, XYZ123", start: "2026-06-26T18:59:00-04:00", end: "2026-06-26T23:18:00-07:00" },
  ];
  assert.equal(at(evs, "2026-06-23T12:00:00-07:00"), "In Mountain View, CA", "drove in: no flight, the stay still counts");
  assert.equal(at(evs, "2026-06-25T10:00:00-07:00"), "In Mountain View, CA", "DC hotel day has begun, flight not yet");
  assert.equal(at(evs, "2026-06-25T23:00:00-04:00"), "In Washington, DC");
  assert.equal(at(evs, "2026-06-26T12:00:00-04:00"), "In Washington, DC");
  assert.equal(at(evs, "2026-06-27T03:00:00-04:00"), null, "landed home");
});

test("landed with no hotel: the arrival city until the flight out of it", () => {
  const evs: Ev[] = [
    { summary: "Alaska Airlines Itinerary", description: alaska("Monday, March 2", "Portland, OR (PDX) at 10:42 AM", "San Francisco, CA (SFO) at 12:39 PM"), start: "2026-07-20T10:42:00-07:00", end: "2026-07-20T12:39:00-07:00" },
    { summary: "Flight: AA 105 from SFO to LAX", start: "2026-07-23T20:11:00-07:00", end: "2026-07-23T21:49:00-07:00" },
  ];
  assert.equal(at(evs, "2026-07-22T12:00:00-07:00"), "In San Francisco, CA");
  assert.equal(at(evs, "2026-07-23T23:00:00-07:00"), "In Los Angeles, CA", "just landed, held for 12 hours");
  assert.equal(at(evs, "2026-07-24T12:00:00-07:00"), null, "hold over, nothing else known");
});

test("a timed visit beats the all-day stay it sits in", () => {
  const evs: Ev[] = [
    { location: "700 West Olympic Boulevard  Los Angeles", start: "2026-07-23", end: "2026-07-25" },
    { summary: "Meeting", location: "1 Ocean Ave, Santa Monica, CA 90401", start: "2026-07-24T09:00:00-07:00", end: "2026-07-24T16:30:00-07:00" },
  ];
  assert.equal(at(evs, "2026-07-24T10:00:00-07:00"), "In Santa Monica, CA");
  assert.equal(at(evs, "2026-07-24T18:00:00-07:00"), "In Los Angeles, CA");
});

test("near home is home: no status", () => {
  assert.equal(at([{ location: "100 SW Main St, Beaverton, OR 97005", start: "2026-05-01", end: "2026-05-03" }], "2026-05-01T12:00:00-07:00"), null);
});

test("an all-day stay starts at midnight where the hotel is", () => {
  const evs: Ev[] = [{ location: "1 Main St, New York, NY 10001", start: "2026-05-01", end: "2026-05-03" }];
  assert.equal(at(evs, "2026-05-01T00:30:00-04:00"), "In New York, NY");
  assert.equal(at(evs, "2026-04-30T23:30:00-04:00"), null);
});

test("Zoom meetings on the travel calendar change nothing", () => {
  const evs: Ev[] = [...trip, { summary: "Confidential: client call", location: "https://example.zoom.us/j/1", start: "2026-09-08T11:00:00-07:00", end: "2026-09-08T12:00:00-07:00" }];
  assert.equal(at(evs, "2026-09-08T11:30:00-07:00"), "In Sunnyvale, CA");
});

test("templates", () => {
  const c = withDefaults({ ...config, templates: { flightText: "✈ {fromCity} to {toCity}", flightEmoji: ":airplane_departure:", placeText: "Working from {city}", placeEmoji: ":house_with_garden:" } });
  assert.equal(at(trip, "2026-09-07T10:00:00-07:00", c), "✈ Portland, OR to San Francisco, CA");
  assert.equal(at(trip, "2026-09-08T10:00:00-07:00", c), "Working from Sunnyvale");
});

test("a flight with no known origin", () => {
  assert.equal(at([{ summary: "Flight to DEN", start: "2026-03-01T10:00:00-07:00", end: "2026-03-01T12:00:00-07:00" }], "2026-03-01T11:00:00-07:00"), "Flying to DEN");
});

test("the status expires when the flight lands or the stay ends", () => {
  const { events } = parseIcs(ics(trip), { from: Date.parse("2026-01-01T00:00:00Z"), to: Date.parse("2027-01-01T00:00:00Z"), defaultZone: PT });
  const p = plan(events, config);
  const flying = statusFor(whereAt(p, Date.parse("2026-09-07T10:00:00-07:00")))!;
  assert.equal(flying.expiration, Date.parse("2026-09-07T10:56:00-07:00") / 1000);
  const there = statusFor(whereAt(p, Date.parse("2026-09-08T10:00:00-07:00")))!;
  assert.equal(there.expiration, Date.parse("2026-09-10T20:50:00-07:00") / 1000, "ends at the flight home, before the checkout day ends");
});

test("preview lists each change once", () => {
  const { events } = parseIcs(ics(trip), { from: Date.parse("2026-01-01T00:00:00Z"), to: Date.parse("2027-01-01T00:00:00Z"), defaultZone: PT });
  const segs = preview(plan(events, config), config, Date.parse("2026-09-06T00:00:00-07:00"), Date.parse("2026-09-12T00:00:00-07:00"));
  assert.deepEqual(segs.map((s) => s.status?.text ?? null), [null, "Flying PDX → SFO", "In Sunnyvale, CA", "Flying SFO → PDX", null]);
});

// Granularity: the hotel is in Sunnyvale, the daily meetings are in Cupertino.
const officeDays: Ev[] = [
  ...trip,
  { summary: "work", location: "Office, 1200 Example St, Cupertino, CA", start: "2026-09-08T09:00:00-07:00", end: "2026-09-08T17:00:00-07:00" },
  { summary: "work", location: "Office, 1200 Example St, Cupertino, CA", start: "2026-09-09T09:00:00-07:00", end: "2026-09-09T17:00:00-07:00" },
];
const statuses = (g: Config["granularity"]) => {
  const c = withDefaults({ ...config, granularity: g });
  const { events } = parseIcs(ics(officeDays), { from: Date.parse("2026-01-01T00:00:00Z"), to: Date.parse("2027-01-01T00:00:00Z"), defaultZone: PT });
  return preview(plan(events, c), c, Date.parse("2026-09-06T00:00:00-07:00"), Date.parse("2026-09-12T00:00:00-07:00")).map((s) => s.status?.text ?? null);
};

test("stay granularity follows each meeting", () => {
  assert.deepEqual(statuses("stay"), [null, "Flying PDX → SFO", "In Sunnyvale, CA", "In Cupertino, CA", "In Sunnyvale, CA", "In Cupertino, CA", "In Sunnyvale, CA", "Flying SFO → PDX", null]);
});

test("trip granularity holds one place between flights: where you spend most of the time", () => {
  assert.deepEqual(statuses("trip"), [null, "Flying PDX → SFO", "In Sunnyvale, CA", "Flying SFO → PDX", null]);
});

test("airport granularity names the arrival airport's city", () => {
  assert.deepEqual(statuses("airport"), [null, "Flying PDX → SFO", "In San Francisco, CA", "Flying SFO → PDX", null]);
});

test("runOnce uses the configured granularity, and the status lasts the whole stretch", async () => {
  const { whereNow } = await import("../src/core/engine.ts");
  const c = withDefaults({ ...config, granularity: "trip" });
  const { events } = parseIcs(ics(officeDays), { from: Date.parse("2026-01-01T00:00:00Z"), to: Date.parse("2027-01-01T00:00:00Z"), defaultZone: PT });
  const s = statusFor(whereNow(plan(events, c), c, Date.parse("2026-09-08T10:00:00-07:00")), c.templates)!;
  assert.equal(s.text, "In Sunnyvale, CA");
  assert.equal(s.expiration, Date.parse("2026-09-10T20:50:00-07:00") / 1000);
});

test("a hotel exported as one timed event, check-in to checkout, is a stay", () => {
  const evs: Ev[] = [{ summary: "Hotel", location: "100 El Camino Real  Sunnyvale", start: "2026-09-07T16:00:00-07:00", end: "2026-09-08T11:00:00-07:00" }];
  assert.equal(at(evs, "2026-09-07T22:00:00-07:00"), "In Sunnyvale, CA");
});
