import { test } from "node:test";
import assert from "node:assert/strict";
import { parseIcs } from "../src/core/ics.ts";
import { plan, withDefaults } from "../src/core/engine.ts";
import { tripsFrom, type Trip } from "../src/core/trips.ts";
import { decide } from "../src/core/decide.ts";
import { newPerson, type Person } from "../src/core/person.ts";
import { ruleFromStop } from "../src/core/rules.ts";
import type { SlackStatus } from "../src/core/slack.ts";
import { ics, type Ev } from "./helpers.ts";

const T = (s: string) => Date.parse(s);
const H = 3600_000;
const config = withDefaults({ home: "PDX", timezone: "America/Los_Angeles" });
const sfTrip: Ev[] = [
  { summary: "UA 101 PDX to SFO", start: "2026-09-07T09:00:00-07:00", end: "2026-09-07T10:56:00-07:00" },
  { summary: "Courtyard Sunnyvale", location: "100 Example Rd, Sunnyvale, CA 94086", start: "2026-09-07", end: "2026-09-10" },
  { summary: "UA 102 SFO to PDX", start: "2026-09-10T20:50:00-07:00", end: "2026-09-10T22:45:00-07:00" },
];
function tripsOf(events: Ev[]): Trip[] {
  const { events: evs } = parseIcs(ics(events), { from: T("2026-08-01T00:00:00Z"), to: T("2026-10-30T00:00:00Z"), defaultZone: config.timezone });
  return tripsFrom(plan(evs, config), config, T("2026-08-20T00:00:00Z"), T("2026-10-01T00:00:00Z"));
}
const TRIPS = tripsOf(sfTrip);
const KEY = TRIPS[0].key;
const EMPTY: SlackStatus = { text: "", emoji: "", expiration: 0 };
const person = (p: Partial<Person> = {}): Person => ({ ...newPerson("U1"), home: "PDX", tz: "America/Los_Angeles", ...p });
const accepted = (p: Partial<Person> = {}) => person({ trips: { [KEY]: { status: "accepted", start: TRIPS[0].start, end: TRIPS[0].end, rule: null, held: {}, offered: [], ts: null, wording: {}, changed: false, stops: TRIPS[0].stops, evidence: TRIPS[0].evidence } }, ...p });
const MON_NOON = T("2026-09-08T12:00:00-07:00");

test("suggests a trip 30 hours ahead, not 40, and only once", () => {
  assert.equal(decide(person(), TRIPS, EMPTY, T("2026-09-07T09:00:00-07:00") - 40 * H, true).messages.length, 0);
  const d = decide(person(), TRIPS, EMPTY, T("2026-09-07T09:00:00-07:00") - 30 * H, true);
  assert.deepEqual(d.messages.map((m) => m.kind), ["suggest"]);
  assert.equal(d.person.trips[KEY].status, "suggested");
  assert.equal(d.slack, null);
  d.person.trips[KEY].ts = "1.000"; // as the run records once the message is sent
  assert.equal(decide(d.person, TRIPS, EMPTY, T("2026-09-07T09:00:00-07:00") - 29 * H, true).messages.length, 0);
});

test("an accepted trip sets the stop status, expiring at the stop's end", () => {
  const d = decide(accepted(), TRIPS, EMPTY, MON_NOON, true);
  assert.ok(d.slack && "set" in d.slack);
  assert.equal(d.slack.set.text, "Travel to Sunnyvale");
  assert.equal(d.slack.set.emoji, ":airplane:");
  assert.equal(d.slack.set.expiration, Math.floor(T("2026-09-10T20:50:00-07:00") / 1000));
  assert.equal(d.person.lastSet?.source, "calendar");
  // same status already there: nothing to do
  const again = decide(d.person, TRIPS, { ...d.slack.set }, MON_NOON + H, true);
  assert.equal(again.slack, null);
});

test("in the air: a flight status, unless turned off", () => {
  const inAir = T("2026-09-07T10:00:00-07:00");
  const d = decide(accepted(), TRIPS, EMPTY, inAir, true);
  assert.ok(d.slack && "set" in d.slack);
  assert.equal(d.slack.set.text, "Flying to San Francisco");
  assert.equal(d.slack.set.expiration, Math.floor(T("2026-09-07T10:56:00-07:00") / 1000));
  assert.equal(decide(accepted({ flightStatuses: false }), TRIPS, EMPTY, inAir, true).slack, null);
  const home = decide(accepted(), TRIPS, EMPTY, T("2026-09-10T21:30:00-07:00"), true);
  assert.equal(home.slack && "set" in home.slack && home.slack.set.text, "Flying home");
});

test("a trip every stop of which matches a rule is applied without asking", () => {
  const rule = ruleFromStop(TRIPS[0].stops[0], ":briefcase:", "Travel for work", 1);
  const d = decide(person({ rules: [rule] }), TRIPS, EMPTY, MON_NOON, true);
  assert.deepEqual(d.messages.map((m) => m.kind), ["applied"]);
  assert.equal(d.person.trips[KEY].status, "accepted");
  assert.ok(d.slack && "set" in d.slack);
  assert.deepEqual([d.slack.set.emoji, d.slack.set.text], [":briefcase:", "Travel for work"]);
});

test("a skipped trip never sets a status", () => {
  const p = accepted();
  p.trips[KEY].status = "skipped";
  assert.equal(decide(p, TRIPS, EMPTY, MON_NOON, true).slack, null);
});

test("a status set by hand is left alone", () => {
  const d = decide(accepted(), TRIPS, { text: "Out sick", emoji: ":face_with_thermometer:", expiration: 0 }, MON_NOON, true);
  assert.equal(d.slack, null);
  assert.equal(d.messages.length, 0);
});

test("another app's short status is waited out, never offered as a rule", () => {
  const first = decide(accepted(), TRIPS, EMPTY, MON_NOON, true);
  const nowSec = Math.floor((MON_NOON + H) / 1000);
  const meeting = { text: "In a meeting", emoji: ":spiral_calendar_pad:", expiration: nowSec + 30 * 60 };
  const during = decide(first.person, TRIPS, meeting, MON_NOON + H, true);
  assert.equal(during.slack, null);
  assert.equal(during.messages.length, 0);
  const after = decide(during.person, TRIPS, { ...meeting, expiration: nowSec - 1 }, MON_NOON + 2 * H, true);
  assert.ok(after.slack && "set" in after.slack);
  assert.equal(after.slack.set.text, "Travel to Sunnyvale");
});

test("an edit during a trip offers a rule once and holds that stop", () => {
  const first = decide(accepted(), TRIPS, EMPTY, MON_NOON, true);
  const edited = { text: "Travel for work", emoji: ":briefcase:", expiration: 0 };
  const d = decide(first.person, TRIPS, edited, MON_NOON + H, true);
  assert.deepEqual(d.messages.map((m) => m.kind), ["offerRule"]);
  assert.equal(d.slack, null);
  const later = decide(d.person, TRIPS, edited, MON_NOON + 2 * H, true);
  assert.equal(later.messages.length, 0);
  assert.equal(decide(later.person, TRIPS, EMPTY, MON_NOON + 3 * H, true).slack, null, "held: not re-set after the edit is cleared");
});

test("a status the person clears stays cleared for that stop", () => {
  const first = decide(accepted(), TRIPS, EMPTY, MON_NOON, true);
  const d = decide(first.person, TRIPS, EMPTY, MON_NOON + H, true);
  assert.equal(d.slack, null);
  assert.equal(d.person.lastSet, null);
  assert.equal(decide(d.person, TRIPS, EMPTY, MON_NOON + 2 * H, true).slack, null);
});

test("a live webhook status wins; once it expires the calendar resumes", () => {
  const exp = Math.floor((MON_NOON + 2 * H) / 1000);
  const hook = { text: "Working from home", emoji: ":house:", expiration: exp };
  const p = accepted({ lastSet: { ...hook, source: "webhook", for: null } });
  const d = decide(p, TRIPS, hook, MON_NOON, true);
  assert.equal(d.slack, null);
  assert.equal(d.messages.length, 0);
  const after = decide(d.person, TRIPS, { ...hook, expiration: exp }, MON_NOON + 3 * H, true);
  assert.ok(after.slack && "set" in after.slack);
  assert.equal(after.slack.set.text, "Travel to Sunnyvale");
});

test("paused: the calendar status is cleared and nothing is suggested", () => {
  const first = decide(accepted(), TRIPS, EMPTY, MON_NOON, true);
  const set = (first.slack as { set: SlackStatus }).set;
  const d = decide({ ...first.person, pausedUntil: MON_NOON + 48 * H }, TRIPS, set, MON_NOON + H, true);
  assert.deepEqual(d.slack, { clear: true });
  assert.equal(decide(person({ pausedUntil: MON_NOON + 48 * H }), TRIPS, EMPTY, MON_NOON, true).messages.length, 0);
});

test("a feed that failed never clears and never suggests", () => {
  const first = decide(accepted(), TRIPS, EMPTY, MON_NOON, true);
  const set = (first.slack as { set: SlackStatus }).set;
  assert.equal(decide(first.person, [], set, MON_NOON + H, false).slack, null);
  assert.equal(decide(person(), TRIPS, EMPTY, MON_NOON, false).messages.length, 0);
  // with the feed fine and the trip gone from the calendar, it is cleared
  assert.deepEqual(decide(first.person, [], set, MON_NOON + H, true).slack, { clear: true });
});

test("an accepted trip whose dates move is suggested again; the status stays meanwhile", () => {
  const first = decide(accepted(), TRIPS, EMPTY, MON_NOON, true);
  const set = (first.slack as { set: SlackStatus }).set;
  const moved = tripsOf(sfTrip.map((e, i) => (i === 2 ? { ...e, start: "2026-09-11T20:50:00-07:00", end: "2026-09-11T22:45:00-07:00" } : i === 1 ? { ...e, end: "2026-09-11" } : e)));
  const d = decide(first.person, moved, set, MON_NOON + H, true);
  assert.deepEqual(d.messages.map((m) => m.kind === "suggest" && m.changed), [true]);
  assert.equal(d.slack, null);
});

test("an expired rule is removed", () => {
  const rule = { ...ruleFromStop(TRIPS[0].stops[0], ":briefcase:", "x", 1), expires: "2026-09-01" };
  assert.equal(decide(person({ rules: [rule] }), TRIPS, EMPTY, MON_NOON, true).person.rules.length, 0);
});

test("a suggestion whose message was never sent is sent again", () => {
  const p = person({ trips: { [KEY]: { ...accepted().trips[KEY], status: "suggested" } } });
  const at = T("2026-09-07T09:00:00-07:00") - 30 * H;
  assert.deepEqual(decide(p, TRIPS, EMPTY, at, true).messages.map((m) => m.kind), ["suggest"]);
  p.trips[KEY].ts = "1.000";
  assert.equal(decide(p, TRIPS, EMPTY, at, true).messages.length, 0);
});

test("a flight status the person cleared stays cleared", () => {
  const d1 = decide(accepted(), TRIPS, EMPTY, T("2026-09-07T10:00:00-07:00"), true);
  assert.ok(d1.slack && "set" in d1.slack && /Flying/.test(d1.slack.set.text));
  const d2 = decide(d1.person, TRIPS, EMPTY, T("2026-09-07T10:15:00-07:00"), true);
  assert.equal(d2.slack, null);
});

test("our own status put back by another app is taken as ours again", () => {
  const cur: SlackStatus = { text: "Travel to Sunnyvale", emoji: ":airplane:", expiration: Math.floor(T("2026-09-10T20:50:00-07:00") / 1000) };
  const d = decide(accepted(), TRIPS, cur, MON_NOON, true);
  assert.equal(d.slack, null);
  assert.equal(d.person.lastSet?.for, `${KEY}#0`);
});
