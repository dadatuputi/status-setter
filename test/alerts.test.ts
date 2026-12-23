import { test } from "node:test";
import assert from "node:assert/strict";
import { alertAdmin, kindOf, usageAlerts } from "../src/app/alerts.ts";
import type { Env } from "../src/app/env.ts";
import { fakeFetch, fakeKV } from "./helpers.ts";

test("usage over 80% of a free-plan limit raises an alert; under it does not", () => {
  assert.deepEqual(usageAlerts({ requests: 10_000, kvReads: 5_000, kvWrites: 200, exceeded: 0 }), []);
  const a = usageAlerts({ requests: 85_000, kvReads: 5_000, kvWrites: 900, exceeded: 3 });
  assert.deepEqual(a.map((x) => x.kind), ["requests", "kv-writes", "cpu"]);
  assert.match(a[1].text, /900 of 1,000/);
});

test("errors are sorted into limit kinds", () => {
  assert.equal(kindOf("Worker exceeded resource limits"), "cpu");
  assert.equal(kindOf("KV put() limit exceeded for the day."), "kv-writes");
  assert.equal(kindOf("Too many subrequests."), "subrequests");
  assert.equal(kindOf("Slack rate limit on chat.postMessage; retry after 30 s"), "slack-rate");
  assert.equal(kindOf("calendar feed answered HTTP 404"), null);
});

test("the admin gets one message per kind, not one per failure", async () => {
  const kv = fakeKV();
  await kv.put("admin", "UADMIN");
  const env = { STATE: kv, SLACK_BOT_TOKEN: "xoxb" } as unknown as Env;
  const { fetch, calls } = fakeFetch({}, { status: { text: "", emoji: "", expiration: 0 } });
  const now = Date.parse("2026-12-19T12:00:00Z");
  await alertAdmin(env, "cpu", "runs are over the CPU limit", now, fetch);
  await alertAdmin(env, "cpu", "runs are over the CPU limit", now + 60_000, fetch);
  await alertAdmin(env, "kv-writes", "writes", now + 60_000, fetch);
  const posts = calls.filter((c) => c.method === "chat.postMessage");
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.channel, "D1");
  assert.match(posts[0].body.text, /CPU/);
});
