import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEvents, plan, preview, withDefaults } from "../src/core/engine.ts";
import { fakeFetch, ics } from "./helpers.ts";

const FEED = "https://calendar.example.com/secret/basic.ics";
const feed = ics([
  { location: "100 El Camino Real  Sunnyvale", start: "2026-09-07", end: "2026-09-11" },
  { summary: "UA 101 PDX to SFO", start: "2026-09-07T09:00:00-07:00", end: "2026-09-07T10:56:00-07:00" },
  { summary: "UA 102 SFO to PDX", start: "2026-09-10T20:50:00-07:00", end: "2026-09-10T22:45:00-07:00" },
]);
const config = withDefaults({ feeds: [{ name: "Travel", url: FEED, enabled: true }], home: "PDX", timezone: "America/Los_Angeles" });
const T = (s: string) => Date.parse(s);
const slack = { status: { text: "", emoji: "", expiration: 0 } };

test("loads a feed and previews the trip as one place", async () => {
  const { fetch } = fakeFetch({ [FEED]: feed }, slack);
  const loaded = await loadEvents(config, T("2026-09-08T10:00:00-07:00"), fetch);
  assert.deepEqual(loaded.problems, []);
  const segs = preview(plan(loaded.events, config), config, T("2026-09-07T00:00:00-07:00"), T("2026-09-12T00:00:00-07:00"));
  assert.deepEqual(segs.filter((s) => s.status).map((s) => s.status!.text), ["Flying PDX → SFO", "In Sunnyvale, CA", "Flying SFO → PDX"]);
});

test("a feed that fails, and no feeds, are reported as problems", async () => {
  const { fetch } = fakeFetch({}, slack);
  const loaded = await loadEvents(config, T("2026-09-08T10:00:00-07:00"), fetch);
  assert.equal(loaded.problems.length, 1);
  assert.match(loaded.problems[0], /^Travel: /);
  assert.deepEqual((await loadEvents(withDefaults({}), 0, fetch)).problems, ["no calendar feed is set"]);
});
