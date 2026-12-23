import { test } from "node:test";
import assert from "node:assert/strict";
import { encrypt, hmacHex, sha256Hex } from "../src/core/crypto.ts";
import { newPerson } from "../src/core/person.ts";
import { handle } from "../src/app/handlers.ts";
import type { Env } from "../src/app/env.ts";
import { fakeFetch, fakeKV } from "./helpers.ts";

const KEY = Buffer.alloc(32, 5).toString("base64");
const SIGNING = "signing-secret";
const NOW = Date.parse("2026-09-08T12:00:00-07:00");
const SECRET = "A".repeat(43);
const ctx = () => {
  const jobs: Promise<unknown>[] = [];
  return { waitUntil: (p: Promise<unknown>) => jobs.push(p), done: () => Promise.all(jobs) };
};

async function setup() {
  const kv = fakeKV();
  const env = { STATE: kv, ENCRYPTION_KEY: KEY, SLACK_SIGNING_SECRET: SIGNING, SLACK_BOT_TOKEN: "xoxb", SLACK_CLIENT_ID: "c", SLACK_CLIENT_SECRET: "s" } as unknown as Env;
  const hash = await sha256Hex(SECRET);
  const p = { ...newPerson("U1"), tz: "America/Los_Angeles", tokenEnc: await encrypt(KEY, "xoxp"), feedsEnc: await encrypt(KEY, "[]"), hookHash: hash, presets: [{ name: "focus", emoji: ":lock:", text: "Heads down", minutes: 60 }] };
  await kv.put("p:U1", JSON.stringify(p));
  await kv.put(`h:${hash}`, "U1");
  await kv.put("people", JSON.stringify(["U1"]));
  const slack = { status: { text: "", emoji: "", expiration: 0 } };
  return { kv, env, slack, ...fakeFetch({}, slack) };
}

async function signed(path: string, body: string, ts = Math.floor(NOW / 1000), sig?: string) {
  return new Request(`https://w.example${path}`, {
    method: "POST", body,
    headers: { "x-slack-request-timestamp": String(ts), "x-slack-signature": sig ?? `v0=${await hmacHex(SIGNING, `v0:${ts}:${body}`)}`, "content-type": "application/x-www-form-urlencoded" },
  });
}

test("Slack requests with a bad signature or an old timestamp are refused", async () => {
  const { env, fetch } = await setup();
  const body = "user_id=U1&text=pause";
  assert.equal((await handle(await signed("/slack/commands", body, undefined, "v0=bad"), env, ctx(), NOW, fetch)).status, 401);
  assert.equal((await handle(await signed("/slack/commands", body, Math.floor(NOW / 1000) - 400), env, ctx(), NOW, fetch)).status, 401);
});

test("/setter pause 3 pauses for three days", async () => {
  const { env, kv, fetch } = await setup();
  const c = ctx();
  const res = await handle(await signed("/slack/commands", "user_id=U1&text=pause%203"), env, c, NOW, fetch);
  assert.equal(res.status, 200);
  assert.match((await res.json() as any).text, /Paused for 3 days/);
  await c.done();
  assert.equal(JSON.parse(kv.data.get("p:U1")!).pausedUntil, NOW + 3 * 86_400_000);
});

const hook = (body: string, secret = SECRET) => new Request(`https://w.example/hook/${secret}`, { method: "POST", body, headers: { "content-type": "application/json" } });

test("webhook: unknown secret 404, long text 400, preset sets, clear clears", async () => {
  const { env, kv, slack, fetch } = await setup();
  assert.equal((await handle(hook("{}", "B".repeat(43)), env, ctx(), NOW, fetch)).status, 404);
  assert.equal((await handle(hook(JSON.stringify({ text: "x".repeat(101) })), env, ctx(), NOW, fetch)).status, 400);
  assert.equal((await handle(hook("not json"), env, ctx(), NOW, fetch)).status, 400);
  assert.equal((await handle(hook(JSON.stringify({ preset: "nope" })), env, ctx(), NOW, fetch)).status, 400);

  const res = await handle(hook(JSON.stringify({ preset: "focus" })), env, ctx(), NOW, fetch);
  assert.equal(res.status, 200);
  assert.deepEqual(slack.status, { text: "Heads down", emoji: ":lock:", expiration: Math.floor(NOW / 1000) + 3600 });
  assert.equal(JSON.parse(kv.data.get("p:U1")!).lastSet.source, "webhook");

  assert.equal((await handle(hook(JSON.stringify({ clear: true })), env, ctx(), NOW, fetch)).status, 200);
  assert.equal(slack.status.text, "");
  assert.equal(JSON.parse(kv.data.get("p:U1")!).lastSet, null);
});

test("GET on a webhook URL does nothing", async () => {
  const { env, fetch, calls } = await setup();
  assert.equal((await handle(new Request(`https://w.example/hook/${SECRET}`), env, ctx(), NOW, fetch)).status, 404);
  assert.equal(calls.length, 0);
});

test("help and usage name the command as the workspace named it", async () => {
  const { env, fetch } = await setup();
  const help = await handle(await signed("/slack/commands", "user_id=U1&command=%2Faway&text=help"), env, ctx(), NOW, fetch);
  const text = (await help.json() as any).text as string;
  assert.match(text, /\/away refresh/);
  assert.doesNotMatch(text, /\/setter/);
  const usage = await handle(await signed("/slack/commands", "user_id=U1&command=%2Faway&text=pause%20x"), env, ctx(), NOW, fetch);
  assert.match((await usage.json() as any).text, /Usage: \/away pause/);
});

test("help falls back to /setter when Slack sends no command name", async () => {
  const { env, fetch } = await setup();
  const help = await handle(await signed("/slack/commands", "user_id=U1&text=help"), env, ctx(), NOW, fetch);
  assert.match((await help.json() as any).text, /\/setter refresh/);
});

// Cloudflare KV can answer "not found" for up to a minute after a person turns on.
test("in the first minute after turning on, Add your calendar still opens the form, and Save asks to wait", async () => {
  const { env, kv, fetch, calls } = await setup();
  kv.data.delete("p:U1");
  const click = { type: "block_actions", user: { id: "U1" }, trigger_id: "t1", actions: [{ action_id: "open_settings" }] };
  const c = ctx();
  await handle(await signed("/slack/interactive", new URLSearchParams({ payload: JSON.stringify(click) }).toString()), env, c, NOW, fetch);
  await c.done();
  assert.equal(calls.filter((x) => x.method === "views.open").length, 1);
  const save = { type: "view_submission", user: { id: "U1" }, view: { callback_id: "settings", state: { values: { feed: { v: { value: "https://example.com/cal.ics" } } } } } };
  const res = await handle(await signed("/slack/interactive", new URLSearchParams({ payload: JSON.stringify(save) }).toString()), env, ctx(), NOW, fetch);
  const body = await res.json() as any;
  assert.equal(body.response_action, "errors");
  assert.match(body.errors.feed, /again in a minute/);
  assert.equal(kv.data.has("p:U1"), false, "nothing written without the sign-in");
});

test("/setter in the first minute after turning on says to try again shortly", async () => {
  const { env, kv, fetch } = await setup();
  kv.data.delete("p:U1");
  const res = await handle(await signed("/slack/commands", "user_id=U1&command=%2Fsetter&text="), env, ctx(), NOW, fetch);
  assert.match((await res.json() as any).text, /in the last minute/);
});

test("the emoji menu suggests travel emoji first and finds others by name, custom ones included", async () => {
  const { env, fetch: base } = await setup();
  const withCustom: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith("/emoji.list") ? Response.json({ ok: true, emoji: { "team-plane": "https://x/a.png" } }) : base(input, init)) as typeof fetch;
  const ask = async (value: string) => {
    const body = new URLSearchParams({ payload: JSON.stringify({ type: "block_suggestion", user: { id: "U1" }, action_id: "v", block_id: "emoji", value }) }).toString();
    return (await (await handle(await signed("/slack/options", body), env, ctx(), NOW, withCustom)).json() as any).options.map((o: any) => o.value);
  };
  const first = await ask("");
  assert.equal(first[0], ":airplane:");
  assert.ok(first.length <= 100);
  const plane = await ask("plane");
  assert.ok(plane.includes(":airplane:") && plane.includes(":small_airplane:") && plane.includes(":team-plane:"));
  assert.equal((await ask(":house:"))[0], ":house:");
});

test("Settings saves an emoji picked from the menu", async () => {
  const { env, kv, fetch } = await setup();
  const save = { type: "view_submission", user: { id: "U1" }, view: { callback_id: "settings", state: { values: { emoji: { v: { selected_option: { value: ":palm_tree:" } } } } } } };
  const c = ctx();
  await handle(await signed("/slack/interactive", new URLSearchParams({ payload: JSON.stringify(save) }).toString()), env, c, NOW, fetch);
  await c.done();
  assert.equal(JSON.parse(kv.data.get("p:U1")!).emoji, ":palm_tree:");
});
