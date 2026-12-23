import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, type Flight, type Stay } from "../src/core/classify.ts";
import type { CalEvent } from "../src/core/ics.ts";
import { alaska } from "./helpers.ts";

const t = (s: string) => Date.parse(s);
function ev(p: Partial<CalEvent>): CalEvent {
  return { key: "k", summary: "", location: "", description: "", cancelled: false, attendees: 0, allDay: false, start: t("2026-09-07T16:00:00Z"), end: t("2026-09-07T18:00:00Z"), startDate: null, endDate: null, ...p };
}

test("flights from titles", () => {
  for (const [summary, from, to] of [
    ["United Airlines Flight UA 103 PDX to SFO at 19:26 PM", "PDX", "SFO"],
    ["Your Itinerary: DCA-PDX, XYZ789", "DCA", "PDX"],
    ["Flight: AA 105 from SFO to LAX", "SFO", "LAX"],
    ["SEA → JFK", "SEA", "JFK"],
    ["Flight 1 of 2 | UA 107 | SEA to ORD", "SEA", "ORD"],
    ["Flight AS 108 | SFO to SEA", "SFO", "SEA"],
    ["Flight Reservation: PDX-BOS, Alaska", "PDX", "BOS"],
    ["SEA - DEN United flight 109", "SEA", "DEN"],
  ]) {
    const c = classify(ev({ summary })) as Flight;
    assert.equal(c.kind, "flight", summary);
    assert.equal(c.from?.code, from);
    assert.equal(c.to.code, to);
  }
});

test("a flight from Depart/Arrive lines in the description", () => {
  const c = classify(ev({ summary: "Alaska Airlines Itinerary", description: alaska("Monday, March 2", "Portland, OR (PDX) at 10:40 AM", "San Francisco, CA (SFO) at 12:41 PM") })) as Flight;
  assert.equal(c.kind, "flight");
  assert.equal(c.from?.code, "PDX");
  assert.equal(c.to.code, "SFO");
});

test("\"Flying to\" with one code", () => {
  const c = classify(ev({ summary: "Flying to AUS" })) as Flight;
  assert.equal(c.to.code, "AUS");
});

test("a meeting with three or more attendees is not travel, whatever its title", () => {
  assert.deepEqual(classify(ev({ summary: "SEA - LAX sync", attendees: 4 })), { key: "k", reason: "meeting with others" });
  assert.equal((classify(ev({ summary: "UA 1 PDX to SFO", attendees: 2 })) as Flight).kind, "flight", "two attendees: a booking shared from a personal calendar");
});

test("a flight with one code and a flight word", () => {
  const c = classify(ev({ summary: "Flight to DEN" })) as Flight;
  assert.equal(c.kind, "flight");
  assert.equal(c.from, null);
  assert.equal(c.to.code, "DEN");
});

test("online meetings are ignored, whatever the title", () => {
  assert.deepEqual(classify(ev({ summary: "Confidential: strategy", location: "https://example.zoom.us/j/123" })), { key: "k", reason: "online meeting" });
  assert.deepEqual(classify(ev({ summary: "Call", location: "Microsoft Teams Meeting" })), { key: "k", reason: "online meeting" });
});

test("a hotel stay from an all-day event's location", () => {
  const c = classify(ev({ allDay: true, startDate: "2026-09-07", endDate: "2026-09-11", summary: "Reservation at Some Hotel", location: "100 El Camino Real  Sunnyvale" })) as Stay;
  assert.equal(c.kind, "stay");
  assert.equal(c.place.label, "Sunnyvale, CA");
});

test("a timed event at an address is a visit", () => {
  const c = classify(ev({ summary: "Site visit", location: "4100 Wilshire Blvd # 500, Los Angeles, CA 90010" })) as Stay;
  assert.equal(c.kind, "visit");
  assert.equal(c.place.label, "Los Angeles, CA");
});

test("titles are never read for places", () => {
  assert.deepEqual(classify(ev({ allDay: true, startDate: "2026-08-06", endDate: "2026-08-08", summary: "Travel to Denver?" })), { key: "k", reason: "no place found" });
});

test("cancelled events are ignored", () => {
  assert.deepEqual(classify(ev({ summary: "UA 1 PDX to SFO", cancelled: true })), { key: "k", reason: "cancelled" });
});

const day = (p: Partial<CalEvent>) => ev({ allDay: true, startDate: "2026-09-07", endDate: "2026-09-10", start: t("2026-09-07T00:00:00Z"), end: t("2026-09-10T00:00:00Z"), ...p });

test("hotel vocabulary marks a stay as a hotel", () => {
  const s = classify(day({ summary: "Courtyard Sunnyvale", location: "100 Example Rd, Sunnyvale, CA 94086" })) as Stay;
  assert.equal(s.kind, "stay");
  assert.equal(s.hotel, true);
  const plain = classify(day({ summary: "Offsite", location: "Sunnyvale, CA" })) as Stay;
  assert.equal(plain.hotel, false);
});

test("places from titles, only for known cities", () => {
  for (const [summary, city] of [["In Boston", "Boston"], ["OOO - Denver", "Denver"], ["Travel to Chicago", "Chicago"], ["Trip to Seattle", "Seattle"], ["Austin Trip", "Austin"]]) {
    const s = classify(day({ summary })) as Stay;
    assert.equal(s.kind, "stay", summary);
    assert.equal(s.place.city, city, summary);
    assert.equal(s.fromTitle, true, summary);
  }
  assert.ok(!("kind" in classify(day({ summary: "Trip to Narnia" }))));
  assert.ok(!("kind" in classify(day({ summary: "In Boston" }), { titlePlaces: false })));
  // a short timed event is never read from its title
  assert.ok(!("kind" in classify(ev({ summary: "In Boston" }))));
});

test("a place the bundled list does not know is never used, so no other text can reach a status", () => {
  const c = classify(ev({ allDay: true, startDate: "2026-09-07", endDate: "2026-09-10", summary: "Offsite", location: "Acme Holdings, CA" }));
  assert.ok("reason" in c, "ignored");
});
