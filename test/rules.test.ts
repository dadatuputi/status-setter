import { test } from "node:test";
import assert from "node:assert/strict";
import { findCity, placeOfAirport, airport, type Place } from "../src/core/places.ts";
import { matchRule, ruleFromStop, templatize, type Rule } from "../src/core/rules.ts";
import { legStatus, stopStatus, zoneName } from "../src/core/wording.ts";
import type { Leg, Stop } from "../src/core/trips.ts";

const city = (s: string) => findCity(s)!;
const stop = (place: Place, hotel = true, byAir = true): Stop => ({ place, start: 0, end: 1, hotel, byAir, evidence: [] });
const DEFAULT = { emoji: ":airplane:", text: "Travel to {place}" };

test("rule wording keeps the place up to date", () => {
  assert.equal(templatize("Travel to San Francisco", city("San Francisco, CA")), "Travel to {place}");
  assert.equal(templatize("Travel for work", city("Sunnyvale, CA")), "Travel for work");
  const r = ruleFromStop(stop(city("San Francisco, CA")), ":airplane:", "Travel to San Francisco", 1000);
  assert.equal(stopStatus(stop(city("San Jose, CA")), DEFAULT, r, "America/Los_Angeles").text, "Travel to San Jose");
});

test("a rule near a place matches within its radius only", () => {
  const r = ruleFromStop(stop(city("Sunnyvale, CA")), ":briefcase:", "Travel for work", 1000);
  assert.equal(r.near!.radiusKm, 80.47);
  assert.equal(r.hasHotel, true);
  assert.equal(r.hasFlight, null);
  assert.equal(matchRule(stop(city("Cupertino, CA")), [r], "2026-09-01")?.id, r.id);
  assert.equal(matchRule(stop(city("Boston, MA")), [r], "2026-09-01"), null);
  assert.equal(matchRule(stop(city("Cupertino, CA"), false), [r], "2026-09-01"), null);
});

test("the smallest radius wins, then the newest; expired rules never match", () => {
  const wide: Rule = { ...ruleFromStop(stop(city("San Jose, CA")), ":a:", "wide", 1), id: "wide" };
  wide.near!.radiusKm = 200;
  const tight: Rule = { ...ruleFromStop(stop(city("Sunnyvale, CA")), ":b:", "tight", 2), id: "tight" };
  const newer: Rule = { ...ruleFromStop(stop(city("Sunnyvale, CA")), ":c:", "newer", 3), id: "newer" };
  assert.equal(matchRule(stop(city("Cupertino, CA")), [wide, tight, newer], "2026-09-01")?.id, "newer");
  assert.equal(matchRule(stop(city("Cupertino, CA")), [wide, tight], "2026-09-01")?.id, "tight");
  assert.equal(matchRule(stop(city("Cupertino, CA")), [{ ...tight, expires: "2026-08-31" }], "2026-09-01"), null);
});

test("the time zone is named when it differs from the person's", () => {
  assert.equal(zoneName("America/New_York"), "Eastern");
  const s = stopStatus(stop(city("New York, NY")), DEFAULT, null, "America/Los_Angeles");
  assert.deepEqual(s, { emoji: ":airplane:", text: "Travel to New York · Eastern" });
  assert.equal(stopStatus(stop(city("San Jose, CA")), DEFAULT, null, "America/Los_Angeles").text, "Travel to San Jose");
});

test("flight wording says which way", () => {
  const leg = (to: string, direction: Leg["direction"]): Leg => ({ key: "k", from: "PDX", to, toPlace: placeOfAirport(airport(to)!), dep: 0, arr: 1, direction });
  assert.equal(legStatus(leg("SFO", "outbound")).text, "Flying to San Francisco");
  assert.equal(legStatus(leg("JFK", "between")).text, "Flying to New York");
  assert.equal(legStatus(leg("PDX", "home")).text, "Flying home");
});

test("the zone is added once, even to wording that already carries it", () => {
  const ny = stop(city("New York, NY"));
  assert.equal(stopStatus(ny, { emoji: ":x:", text: "Travel to New York · Eastern" }, null, "America/Los_Angeles").text, "Travel to New York · Eastern");
  assert.equal(ruleFromStop(ny, ":x:", "Travel to New York · Eastern", 1).text, "Travel to {place}");
});
