import { test } from "node:test";
import assert from "node:assert/strict";
import { encrypt } from "../src/core/crypto.ts";
import { newPerson } from "../src/core/person.ts";
import { configFor, dispatch, feedFailures, guessHome, runPerson, tripsNow } from "../src/app/run.ts";
import { Store } from "../src/app/store.ts";
import type { Env } from "../src/app/env.ts";
import { airport } from "../src/core/places.ts";
import { fakeFetch, fakeKV, ics } from "./helpers.ts";

const KEY = Buffer.alloc(32, 3).toString("base64");
const FEED = "https://calendar.example.com/secret/basic.ics";
const T = (s: string) => Date.parse(s);
const feed = ics([
  { summary: "UA 101 PDX to SFO", start: "2026-09-07T09:00:00-07:00", end: "2026-09-07T10:56:00-07:00" },
  { summary: "Courtyard Sunnyvale", location: "100 Example Rd, Sunnyvale, CA 94086", start: "2026-09-07", end: "2026-09-10" },
  { summary: "UA 102 SFO to PDX", start: "2026-09-10T20:50:00-07:00", end: "2026-09-10T22:45:00-07:00" },
]);

async function setup() {
  const kv = fakeKV();
  const env = { STATE: kv, ENCRYPTION_KEY: KEY, SLACK_BOT_TOKEN: "xoxb-test" } as unknown as Env;
  const p = { ...newPerson("U1"), home: "PDX", tz: "America/Los_Angeles", tokenEnc: await encrypt(KEY, "xoxp-u1"), feedsEnc: await encrypt(KEY, JSON.stringify([FEED])) };
  await kv.put("p:U1", JSON.stringify(p));
  kv.writes = 0;
  return { kv, env };
}

test("a run sends one suggestion, writes once, and a second run writes nothing", async () => {
  const { kv, env } = await setup();
  const slack = { status: { text: "", emoji: "", expiration: 0 } };
  const { fetch, calls } = fakeFetch({ [FEED]: feed }, slack);
  await runPerson(env, "U1", T("2026-09-06T09:00:00-07:00"), fetch);
  const posts = calls.filter((c) => c.method === "chat.postMessage");
  assert.equal(posts.length, 1);
  assert.match(JSON.stringify(posts[0].body.blocks), /Travel to Sunnyvale/);
  assert.doesNotMatch(JSON.stringify(posts[0].body), /Courtyard|Example Rd|UA 101/, "no event text reaches Slack");
  assert.equal(kv.writes, 1);
  const p = JSON.parse(kv.data.get("p:U1")!);
  assert.equal(Object.values<any>(p.trips)[0].ts, "3.000");
  assert.equal(slack.status.text, "", "nothing set before it is accepted");

  await runPerson(env, "U1", T("2026-09-06T09:15:00-07:00"), fetch);
  assert.equal(kv.writes, 1);
  assert.equal(calls.filter((c) => c.method === "chat.postMessage").length, 1);
});

test("a feed that cannot be read is reported on the record, and nothing is cleared", async () => {
  const { kv, env } = await setup();
  const { fetch, calls } = fakeFetch({}, { status: { text: "", emoji: "", expiration: 0 } });
  await runPerson(env, "U1", T("2026-09-06T09:00:00-07:00"), fetch);
  assert.match(JSON.parse(kv.data.get("p:U1")!).problem, /could not be read/);
  assert.equal(calls.filter((c) => c.method === "users.profile.set").length, 0);
});

test("home is guessed from where trips start", () => {
  const f = (from: string, to: string, day: number) => ({ kind: "flight" as const, key: `${from}${day}`, from: airport(from), to: airport(to)!, dep: day * 864e5, arr: day * 864e5 + 7200e3 });
  assert.equal(guessHome([f("PDX", "SFO", 1), f("SFO", "PDX", 4), f("PDX", "DCA", 20), f("DCA", "PDX", 23)], null), "Portland, OR");
  assert.equal(guessHome([], "America/Los_Angeles"), "Los Angeles");
});

const LONG = "https://calendar.example.com/secret/long.ics";
const longFeed = ics([
  { summary: "UA 1 PDX to SFO", start: "2026-09-01T09:00:00-07:00", end: "2026-09-01T11:00:00-07:00" },
  { summary: "Hotel", location: "100 Example Rd, Sunnyvale, CA 94086", start: "2026-09-01", end: "2026-09-04" },
  { summary: "UA 2 SFO to JFK", start: "2026-09-04T08:00:00-07:00", end: "2026-09-04T16:30:00-04:00" },
  { summary: "Hotel", location: "1 Example Ave, New York, NY 10001", start: "2026-09-04", end: "2026-09-09" },
  { summary: "UA 3 JFK to PDX", start: "2026-09-09T18:00:00-04:00", end: "2026-09-09T21:00:00-07:00" },
]);

test("a long trip keeps its key to the end", async () => {
  const p = { ...newPerson("U1"), home: "PDX", tz: "America/Los_Angeles" };
  const { fetch } = fakeFetch({ [LONG]: longFeed }, { status: { text: "", emoji: "", expiration: 0 } });
  const cfg = configFor(p, [{ name: "Calendar 1", url: LONG, enabled: true }]);
  const early = await tripsNow(cfg, T("2026-09-02T12:00:00-07:00"), fetch);
  const late = await tripsNow(cfg, T("2026-09-08T12:00:00-07:00"), fetch);
  assert.equal(late.trips.find((t) => t.end > T("2026-09-08T12:00:00-07:00"))?.key, early.trips[0].key);
});

test("one unreadable event is not a failed feed, and its UID is never shown", () => {
  assert.deepEqual(feedFailures(["Calendar 1: event abc123@x: bad date", "Calendar 1: recurring event q@x: more than 2000 occurrences", "Calendar 1: HTTP 404"]), ["Calendar 1: HTTP 404"]);
});

async function acceptedAndSet() {
  const { kv, env } = await setup();
  const slack = { status: { text: "", emoji: "", expiration: 0 } };
  const ff = fakeFetch({ [FEED]: feed }, slack);
  await runPerson(env, "U1", T("2026-09-06T09:00:00-07:00"), ff.fetch);
  const p = JSON.parse(kv.data.get("p:U1")!);
  for (const r of Object.values<any>(p.trips)) r.status = "accepted";
  await kv.put("p:U1", JSON.stringify(p));
  await runPerson(env, "U1", T("2026-09-08T12:00:00-07:00"), ff.fetch);
  assert.match(slack.status.text, /Sunnyvale/);
  return { kv, env, slack, ff };
}

test("a webhook call during a run is not taken for someone else's status", async () => {
  const { kv, env, slack, ff } = await acceptedAndSet();
  const posts = ff.calls.filter((c) => c.method === "chat.postMessage").length;
  const during = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === FEED) {
      slack.status = { text: "Working from home", emoji: ":house:", expiration: 0 };
      const p = JSON.parse(kv.data.get("p:U1")!);
      p.lastSet = { ...slack.status, source: "webhook", for: null };
      kv.data.set("p:U1", JSON.stringify(p));
    }
    return ff.fetch(input, init);
  }) as typeof fetch;
  await runPerson(env, "U1", T("2026-09-08T12:15:00-07:00"), during);
  assert.equal(ff.calls.filter((c) => c.method === "chat.postMessage").length, posts, "no offer to make a rule");
  assert.equal(JSON.parse(kv.data.get("p:U1")!).lastSet.source, "webhook");
});

test("turning off during a run is not undone by the run", async () => {
  const { kv, env } = await setup();
  const { fetch } = fakeFetch({ [FEED]: feed }, { status: { text: "", emoji: "", expiration: 0 } });
  const during = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === FEED) kv.data.delete("p:U1");
    return fetch(input, init);
  }) as typeof fetch;
  await runPerson(env, "U1", T("2026-09-06T09:00:00-07:00"), during);
  assert.equal(kv.data.has("p:U1"), false);
});

test("the people to run are listed from the records, not from a list two writers can race on", async () => {
  const kv = fakeKV();
  await kv.put("p:U1", "{}");
  await kv.put("p:U2", "{}");
  assert.deepEqual((await new Store(kv as any).people()).sort(), ["U1", "U2"]);
});

test("with the SELF binding, a run goes to an invocation of its own", async () => {
  const { env } = await setup();
  const seen: string[] = [];
  (env as any).SELF = { fetch: async (url: string, init: RequestInit) => { seen.push(`${url} ${(init.headers as any)["x-internal-key"] ? "key" : "nokey"}`); return new Response(null, { status: 204 }); } };
  const { fetch, calls } = fakeFetch({ [FEED]: feed }, { status: { text: "", emoji: "", expiration: 0 } });
  await dispatch(env, "run", "U1", T("2026-09-06T09:00:00-07:00"), fetch);
  assert.deepEqual(seen, ["https://self/internal/run/U1 key"]);
  assert.equal(calls.length, 0);
});
