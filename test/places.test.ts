import { test } from "node:test";
import assert from "node:assert/strict";
import { airport, findCity, placeFromSetting } from "../src/core/places.ts";

const label = (s: string, near?: { lat: number; lon: number }) => findCity(s, { near })?.label ?? null;

test("addresses with no state: the city at the end, not the street", () => {
  assert.equal(label("100 El Camino Real  Sunnyvale"), "Sunnyvale, CA");
  assert.equal(label("300 El Camino Real West  Mountain View"), "Mountain View, CA");
  assert.equal(label("700 West Olympic Boulevard  Los Angeles"), "Los Angeles, CA");
  assert.equal(label("900 Shoreway Road  Belmont"), "Belmont, CA");
});

test("addresses with a state part", () => {
  assert.equal(label("Acme Inc - Cupertino\n1200 Example St, Cupertino, CA"), "Cupertino, CA");
  assert.equal(label("Hotel Example, 500 Water St SW, Washington, D.C. 20024"), "Washington, DC");
  assert.equal(label("500 Main St, Springfield, IL 62701, USA"), "Springfield, IL");
});

test("a town too small for the table still reads from City, ST", () => {
  assert.equal(label("12 Oak Ln, Tinyville, OR 97000"), "Tinyville, OR");
});

test("place names in other forms", () => {
  assert.equal(label("Departing San Francisco,  CA"), "San Francisco, CA");
  assert.equal(label("Portland Intl"), "Portland, OR");
  assert.equal(label("Washington"), "Washington, DC");
  assert.equal(label("12 Rue de Rivoli, Paris"), "Paris, France");
  assert.equal(label("Shinjuku, Tokyo"), "Tokyo, Japan");
});

test("a nearby point picks between same-named cities", () => {
  const pwm = airport("PWM")!;
  assert.equal(label("Portland", pwm), "Portland, ME");
});

test("no city: null", () => {
  assert.equal(findCity("Conference Room B"), null);
  assert.equal(findCity(""), null);
});

test("airport codes: real ones only, common words refused", () => {
  assert.equal(airport("SFO")?.city, "San Francisco");
  assert.equal(airport("THE"), null);
  assert.equal(airport("USA"), null);
  assert.equal(airport("ZZZ"), null);
});

test("home setting: a code or a city", () => {
  assert.equal(placeFromSetting("PDX")?.city, "Portland");
  assert.equal(placeFromSetting("Portland, OR")?.region, "OR");
  assert.equal(placeFromSetting(""), null);
});
