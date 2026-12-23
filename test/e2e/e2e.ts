/**
 * End to end: the real Worker under `wrangler dev`, a fake Slack that checks
 * every token, and an invented calendar dated from today.
 *
 *   npm run e2e
 *
 * Walks: install → opt in → Home tab → calendar link → 60-day look back →
 * suggestion message → Accept → status set → webhook → cron leaves the
 * webhook status alone → /setter off clears it and deletes the record.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, randomBytes } from "node:crypto";

const SIGNING = "e2e-signing-secret";
const KEY = randomBytes(32).toString("base64");
const USER = "U0E2E";
const BOT = "xoxb-e2e";
const USER_TOKEN = "xoxp-e2e";
const HOUR = 3600_000;

// ---------- the invented calendar, relative to now ----------
const now = Date.now();
const z = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const d = (ms: number) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
const ev = (uid: string, lines: string[]) => ["BEGIN:VEVENT", `UID:${uid}@e2e`, ...lines, "END:VEVENT"];
const feed = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//e2e//EN",
  ...ev("old-out", [`DTSTART:${z(now - 30 * 24 * HOUR)}`, `DTEND:${z(now - 30 * 24 * HOUR + 2 * HOUR)}`, "SUMMARY:AS 1 PDX to DEN"]),
  ...ev("old-back", [`DTSTART:${z(now - 27 * 24 * HOUR)}`, `DTEND:${z(now - 27 * 24 * HOUR + 2 * HOUR)}`, "SUMMARY:AS 2 DEN to PDX"]),
  ...ev("out", [`DTSTART:${z(now - 3 * HOUR)}`, `DTEND:${z(now - 1 * HOUR)}`, "SUMMARY:UA 101 PDX to SFO"]),
  ...ev("hotel", [`DTSTART;VALUE=DATE:${d(now - 24 * HOUR)}`, `DTEND;VALUE=DATE:${d(now + 3 * 24 * HOUR)}`, "SUMMARY:Courtyard Secret Project", "LOCATION:100 Example Rd\\, Sunnyvale\\, CA 94086"]),
  ...ev("back", [`DTSTART:${z(now + 3 * 24 * HOUR)}`, `DTEND:${z(now + 3 * 24 * HOUR + 2 * HOUR)}`, "SUMMARY:UA 102 SFO to PDX"]),
  "END:VCALENDAR", "",
].join("\r\n");

// ---------- fake Slack ----------
type Call = { method: string; auth: string; body: any };
const calls: Call[] = [];
let status = { status_text: "", status_emoji: "", status_expiration: 0 };
const fake = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  if (req.url === "/feed.ics") {
    res.writeHead(200, { "content-type": "text/calendar" }).end(feed);
    return;
  }
  const method = (req.url ?? "").replace(/^\/api\//, "");
  const body = (req.headers["content-type"] ?? "").includes("json") ? JSON.parse(raw || "{}") : Object.fromEntries(new URLSearchParams(raw));
  const auth = req.headers.authorization ?? "";
  calls.push({ method, auth, body });
  const ok = (x: object = {}) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, ...x }));
  const bad = (error: string) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error }));
  const needs = (token: string) => auth === `Bearer ${token}`;
  switch (method) {
    case "oauth.v2.access":
      if (body.client_secret !== "e2e-client-secret") return bad("invalid_client");
      if (body.code === "bot-code") return ok({ access_token: BOT, token_type: "bot", app_id: "A1", team: { id: "T1" } });
      return ok({ app_id: "A1", team: { id: "T1" }, authed_user: { id: USER, access_token: USER_TOKEN } });
    case "users.profile.get":
      return needs(USER_TOKEN) ? ok({ profile: status }) : bad("invalid_auth");
    case "users.profile.set":
      if (!needs(USER_TOKEN)) return bad("invalid_auth");
      status = body.profile;
      return ok();
    case "users.info":
    case "conversations.open":
    case "chat.postMessage":
    case "chat.update":
    case "views.publish":
    case "views.open":
      if (!needs(BOT)) return bad("invalid_auth");
      if (method === "users.info") return ok({ user: { tz: "America/Los_Angeles" } });
      if (method === "conversations.open") return ok({ channel: { id: "D1" } });
      if (method === "chat.postMessage") return ok({ ts: `${calls.length}.0001`, channel: "D1" });
      return ok();
    default:
      return bad("unknown_method");
  }
});
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
const F = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;

// ---------- the Worker ----------
const PORT = 8800 + Math.floor(Math.random() * 150);
const W = `http://127.0.0.1:${PORT}`;
const state = mkdtempSync(join(tmpdir(), "status-setter-e2e-"));
const vars = { SLACK_SIGNING_SECRET: SIGNING, SLACK_CLIENT_ID: "e2e-client", SLACK_CLIENT_SECRET: "e2e-client-secret", ENCRYPTION_KEY: KEY, SLACK_API_BASE: `${F}/api` };
const wrangler = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--test-scheduled", "--persist-to", state, ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])], { stdio: ["ignore", "pipe", "pipe"] });
let log = "";
wrangler.stdout.on("data", (b) => (log += b));
wrangler.stderr.on("data", (b) => (log += b));

let failed = false;
const step = (name: string, okay: boolean, detail = "") => {
  console.log(`${okay ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!okay) failed = true;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => T | undefined | null | false, ms = 15_000): Promise<T | null> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const v = what();
    if (v) return v as T;
  }
  return null;
}
const sign = (body: string) => {
  const ts = String(Math.floor(Date.now() / 1000));
  return { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${createHmac("sha256", SIGNING).update(`v0:${ts}:${body}`).digest("hex")}` };
};
const slackPost = (path: string, body: string, type = "application/x-www-form-urlencoded") =>
  fetch(`${W}${path}`, { method: "POST", body, headers: { "content-type": type, ...sign(body) } });
const interact = (payload: object) => slackPost("/slack/interactive", new URLSearchParams({ payload: JSON.stringify(payload) }).toString());
const oauth = async (path: string, code: string) => {
  const loc = (await fetch(`${W}${path}`, { redirect: "manual" })).headers.get("location") ?? "";
  const st = new URL(loc).searchParams.get("state") ?? "";
  return fetch(`${W}/slack/oauth?code=${code}&state=${encodeURIComponent(st)}`);
};
const since = (n: number, method: string) => calls.slice(n).filter((c) => c.method === method);

try {
  let up = false;
  for (const end = Date.now() + 60_000; !up && Date.now() < end; await sleep(500)) {
    up = await fetch(`${W}/health`).then((x) => x.ok, () => false);
  }
  step("Worker starts", up);

  let mark = calls.length;
  let r = await oauth("/slack/install", "bot-code");
  step("workspace install stores the bot token", r.ok && (await r.text()).includes("installed"));

  r = await oauth("/slack/connect", "user-code");
  step("opt-in stores the person and publishes the Home tab", r.ok && since(mark, "views.publish").length === 1, `status ${r.status}`);

  r = await slackPost("/slack/events", JSON.stringify({ type: "event_callback", event: { type: "app_home_opened", user: USER, tab: "home" } }), "application/json");
  step("Home tab opens", r.ok && !!(await until(() => since(mark, "views.publish").length >= 2)));

  step("a bad signature is refused", (await fetch(`${W}/slack/events`, { method: "POST", body: "{}", headers: { "x-slack-request-timestamp": "1", "x-slack-signature": "v0=0" } })).status === 401);

  mark = calls.length;
  const settings = { type: "view_submission", user: { id: USER }, view: { callback_id: "settings", state: { values: {
    feed: { v: { value: `${F}/feed.ics` } }, home: { v: { value: "" } }, radius: { v: { value: "60" } },
    emoji: { v: { value: ":airplane:" } }, text: { v: { value: "Travel to {place}" } },
    flags: { v: { selected_options: [{ value: "flight" }, { value: "titles" }] } },
  } } } };
  r = await interact(settings);
  step("calendar link accepted", r.ok && (await r.text()) === "");
  const look = await until(() => since(mark, "views.publish").find((c) => JSON.stringify(c.body).includes("Trips found in the past 60 days") && !JSON.stringify(c.body).includes("Looking back")));
  step("look back lists past trips with evidence", !!look && JSON.stringify(look.body).includes("Flight PDX→DEN"));
  step("home guessed from flights", !!look && JSON.stringify(look.body).includes("Home: Portland, OR"));

  const post = await until(() => since(mark, "chat.postMessage")[0]);
  const postText = JSON.stringify(post?.body ?? {});
  step("suggestion sent for the trip under way", postText.includes("Travel to Sunnyvale"));
  step("no event text in the message", !/Courtyard|Secret Project|Example Rd|UA 10/.test(postText));
  step("nothing set before Accept", status.status_text === "");

  const tripKey = post?.body.blocks.find((b: any) => b.type === "actions")?.elements[0].value;
  mark = calls.length;
  r = await interact({ type: "block_actions", user: { id: USER }, channel: { id: "D1" }, message: { ts: post?.body ? "1.0001" : "" }, actions: [{ action_id: "trip_accept", value: tripKey }] });
  const set = await until(() => since(mark, "users.profile.set")[0]);
  step("Accept sets the status", status.status_text === "Travel to Sunnyvale" && status.status_emoji === ":airplane:", JSON.stringify(set?.body?.profile));
  step("the message is updated", since(mark, "chat.update").length === 1);

  mark = calls.length;
  await interact({ type: "block_actions", user: { id: USER }, actions: [{ action_id: "hook_new", value: "" }] });
  const pub = await until(() => since(mark, "views.publish").find((c) => JSON.stringify(c.body).includes("/hook/")));
  const hookUrl = (JSON.stringify(pub?.body ?? "").match(/https?:[^`"\\]+\/hook\/[A-Za-z0-9_-]+/) ?? [""])[0];
  step("webhook URL shown", !!hookUrl, hookUrl.replace(/hook\/.*/, "hook/…"));
  const hr = await fetch(hookUrl.replace(/^https?:\/\/[^/]+/, W), { method: "POST", body: JSON.stringify({ emoji: ":house:", text: "Working from home", minutes: 60 }), headers: { "content-type": "application/json" } });
  step("webhook sets the status", hr.ok && status.status_text === "Working from home", `${hr.status}`);
  step("webhook GET is refused", (await fetch(hookUrl.replace(/^https?:\/\/[^/]+/, W))).status === 404);

  mark = calls.length;
  await fetch(`${W}/__scheduled?cron=*/15+*+*+*+*`);
  const ran = await until(() => since(mark, "users.profile.get").length > 0);
  await sleep(1000);
  step("cron runs the person", !!ran);
  step("cron leaves the webhook status alone", status.status_text === "Working from home" && since(mark, "users.profile.set").length === 0);

  mark = calls.length;
  r = await slackPost("/slack/commands", `user_id=${USER}&text=off`);
  step("/setter off answers", r.ok && (await r.text()).includes("Turned off"));
  await until(() => since(mark, "views.publish").length > 0);
  step("/setter off clears the status it set", status.status_text === "");
  const after = await slackPost("/slack/commands", `user_id=${USER}&text=`);
  step("the record is gone", (await after.text()).includes("no record of you"));
} catch (e) {
  step("no exception", false, String(e));
} finally {
  wrangler.kill("SIGINT");
  fake.close();
  rmSync(state, { recursive: true, force: true });
  if (failed) console.log("\n--- wrangler log (tail) ---\n" + log.split("\n").slice(-40).join("\n"));
  console.log(failed ? "\nE2E FAILED" : "\nE2E PASSED");
  process.exit(failed ? 1 : 0);
}
