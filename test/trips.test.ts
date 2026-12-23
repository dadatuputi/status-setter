import { test } from "node:test";
import assert from "node:assert/strict";
import { parseIcs } from "../src/core/ics.ts";
import { plan, withDefaults } from "../src/core/engine.ts";
import { tripsFrom } from "../src/core/trips.ts";
import { ics, type Ev } from "./helpers.ts";

const T = (s: string) => Date.parse(s);
const config = withDefaults({ home: "PDX", timezone: "America/Los_Angeles" });
function trips(events: Ev[], from = "2026-09-01T00:00:00Z", to = "2026-09-30T00:00:00Z") {
  const { events: evs } = parseIcs(ics(events), { from: T(from) - 30 * 864e5, to: T(to) + 30 * 864e5, defaultZone: config.timezone });
  return tripsFrom(plan(evs, config), config, T(from), T(to));
}

const sfTrip: Ev[] = [
  { summary: "UA 101 PDX to SFO", start: "2026-09-07T09:00:00-07:00", end: "2026-09-07T10:56:00-07:00" },
  { summary: "Courtyard Sunnyvale", location: "100 Example Rd, Sunnyvale, CA 94086", start: "2026-09-07", end: "2026-09-10" },
  { summary: "UA 102 SFO to PDX", start: "2026-09-10T20:50:00-07:00", end: "2026-09-10T22:45:00-07:00" },
];

test("a flight out, a hotel and a flight home make one trip with one stop", () => {
  const ts = trips(sfTrip);
  assert.equal(ts.length, 1);
  const [t] = ts;
  assert.deepEqual(t.stops.map((s) => s.place.label), ["Sunnyvale, CA"]);
  assert.equal(t.stops[0].hotel, true);
  assert.equal(t.stops[0].byAir, true);
  assert.deepEqual(t.legs.map((l) => l.direction), ["outbound", "home"]);
  assert.deepEqual(t.evidence, ["Flight PDX→SFO", "Hotel in Sunnyvale", "Flight SFO→PDX"]);
  assert.equal(t.start, T("2026-09-07T09:00:00-07:00"));
  assert.equal(t.end, T("2026-09-10T22:45:00-07:00"));
});

test("two cities in one trip are two stops", () => {
  const [t, ...rest] = trips([
    { summary: "PDX to SFO", location: "Flight", start: "2026-09-07T09:00:00-07:00", end: "2026-09-07T10:56:00-07:00" },
    { summary: "Hotel", location: "Cupertino, CA", start: "2026-09-07", end: "2026-09-09" },
    { summary: "Flight SFO to JFK", start: "2026-09-09T08:00:00-07:00", end: "2026-09-09T16:30:00-04:00" },
    { summary: "Hotel", location: "New York, NY", start: "2026-09-09", end: "2026-09-12" },
    { summary: "Flight JFK to PDX", start: "2026-09-12T09:00:00-04:00", end: "2026-09-12T12:30:00-07:00" },
  ]);
  assert.equal(rest.length, 0);
  assert.deepEqual(t.stops.map((s) => s.place.city), ["Cupertino", "New York"]);
  assert.deepEqual(t.legs.map((l) => l.direction), ["outbound", "between", "home"]);
});

test("a trip with only a stay counts; a short visit alone does not", () => {
  const ts = trips([{ summary: "Retreat", location: "Bend, OR", start: "2026-09-14", end: "2026-09-16" }]);
  assert.equal(ts.length, 1);
  assert.equal(ts[0].stops[0].place.city, "Bend");
  assert.deepEqual(ts[0].evidence, ["Stay in Bend"]);
  assert.equal(trips([{ summary: "Lunch", location: "Seattle, WA", start: "2026-09-14T12:00:00-07:00", end: "2026-09-14T13:00:00-07:00" }]).length, 0);
});

test("the trip key is stable, and changes when a date moves", () => {
  const a = trips(sfTrip)[0].key;
  assert.equal(trips(sfTrip)[0].key, a);
  const moved = sfTrip.map((e, i) => (i === 2 ? { ...e, start: "2026-09-11T20:50:00-07:00", end: "2026-09-11T22:45:00-07:00" } : i === 1 ? { ...e, end: "2026-09-11" } : e));
  assert.notEqual(trips(moved)[0].key, a);
});
