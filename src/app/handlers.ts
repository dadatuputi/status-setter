/**
 * Everything that arrives over HTTP: Slack events, buttons, modals, the
 * /setter command, OAuth, the webhook and the cron's per-person runs.
 * Slack wants an answer within 3 seconds, so slow work goes to waitUntil.
 */
import { decrypt, encrypt, hmacHex, randomToken, sameString, sha256Hex, verifySlack } from "../core/crypto.ts";
import { newPerson, type Person, type Preset } from "../core/person.ts";
import { placeFromSetting } from "../core/places.ts";
import { ruleFromStop, type Rule } from "../core/rules.ts";
import { api, getStatus, setStatus, setApiBase } from "../core/slack.ts";
import { DEFAULT_WORDING, TEXT_MAX } from "../core/wording.ts";
import { alertOnError } from "./alerts.ts";
import { customEmoji, emojiOptions } from "./emoji.ts";
import type { Env } from "./env.ts";
import { botToken, dispatch, internalKey, publishHome, runPerson, setupPerson, todayFor } from "./run.ts";
import { Store } from "./store.ts";
import * as V from "./views.ts";

export interface Ctx {
  waitUntil(p: Promise<unknown>): void;
}

const DAY = 86_400_000;
const BOT_SCOPES = "chat:write,commands,im:write,users:read";
const USER_SCOPES = "users.profile:read,users.profile:write";
const EMOJI = /^:[a-z0-9_+'-]+:$/;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const ephemeral = (text: string) => json({ response_type: "ephemeral", text });


export async function handle(req: Request, env: Env, ctx: Ctx, now = Date.now(), fetcher: typeof fetch = fetch): Promise<Response> {
  setApiBase(env.SLACK_API_BASE);
  try {
    return await route(req, env, ctx, now, fetcher);
  } catch (e) {
    const message = (e as Error).message;
    console.error(message);
    ctx.waitUntil(alertOnError(env, message, now, fetcher));
    return new Response("Something went wrong.", { status: 500 });
  }
}

async function route(req: Request, env: Env, ctx: Ctx, now: number, fetcher: typeof fetch): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const store = new Store(env.STATE);
  const later = (p: Promise<unknown>) => ctx.waitUntil(p.catch((e) => {
    console.error(String(e));
    return alertOnError(env, (e as Error).message ?? String(e), now, fetcher);
  }));

  if (req.method === "GET" && path === "/health") return new Response("ok");
  if (req.method === "GET" && (path === "/slack/install" || path === "/slack/connect")) return authorize(env, store, url, path === "/slack/install", now);
  if (req.method === "GET" && path === "/slack/oauth") return oauthCallback(env, store, url, now, fetcher);

  if (req.method === "POST" && path.startsWith("/hook/")) return webhook(env, store, path.slice(6), req, now, fetcher);

  const internal = req.method === "POST" && path.match(/^\/internal\/(run|setup)\/(.+)$/);
  if (internal) {
    if (!sameString(req.headers.get("x-internal-key") ?? "", await internalKey(env))) return new Response("not found", { status: 404 });
    const id = decodeURIComponent(internal[2]);
    await (internal[1] === "run" ? runPerson(env, id, now, fetcher) : setupPerson(env, id, now, fetcher));
    return new Response(null, { status: 204 });
  }

  if (req.method === "POST" && path.startsWith("/slack/")) {
    const body = await req.text();
    const ok = await verifySlack(env.SLACK_SIGNING_SECRET, req.headers.get("x-slack-request-timestamp") ?? "", body, req.headers.get("x-slack-signature") ?? "", Math.floor(now / 1000));
    if (!ok) return new Response("bad signature", { status: 401 });
    if (path === "/slack/events") return events(env, store, JSON.parse(body), now, later, fetcher);
    const form = new URLSearchParams(body);
    if (path === "/slack/interactive") return interactive(env, store, JSON.parse(form.get("payload") ?? "{}"), now, later, fetcher);
    if (path === "/slack/commands") return command(env, store, form, now, later, fetcher);
    if (path === "/slack/options") {
      const p = JSON.parse(form.get("payload") ?? "{}");
      return json({ options: emojiOptions(String(p.value ?? ""), await customEmoji(await botToken(env, store), now, fetcher)) });
    }
  }
  return new Response("not found", { status: 404 });
}

// ---------- OAuth ----------

async function state(env: Env, now: number): Promise<string> {
  const ts = String(Math.floor(now / 1000));
  return `${ts}.${await hmacHex(env.ENCRYPTION_KEY, `oauth:${ts}`)}`;
}

async function stateOk(env: Env, s: string, now: number): Promise<boolean> {
  const [ts, mac] = s.split(".");
  if (!ts || !mac || Math.abs(now / 1000 - Number(ts)) > 600) return false;
  return sameString(mac, await hmacHex(env.ENCRYPTION_KEY, `oauth:${ts}`));
}

async function rememberBase(env: Env, origin: string): Promise<void> {
  if ((await env.STATE.get("base")) !== origin) await env.STATE.put("base", origin);
}

async function authorize(env: Env, store: Store, url: URL, bot: boolean, now: number): Promise<Response> {
  await rememberBase(env, url.origin);
  const q = new URLSearchParams({
    client_id: env.SLACK_CLIENT_ID,
    scope: bot ? BOT_SCOPES : "",
    user_scope: bot ? "" : USER_SCOPES,
    redirect_uri: `${url.origin}/slack/oauth`,
    state: await state(env, now),
  });
  return Response.redirect(`https://slack.com/oauth/v2/authorize?${q}`, 302);
}

const page = (title: string, body: string, status = 200) =>
  new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="font-size:1.4rem">${title}</h1>${body}</body>`, {
    status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });

async function oauthCallback(env: Env, store: Store, url: URL, now: number, fetcher: typeof fetch): Promise<Response> {
  const code = url.searchParams.get("code");
  if (!code || !(await stateOk(env, url.searchParams.get("state") ?? "", now))) return page("That link has expired", "<p>Start again from Slack.</p>", 400);
  const res = await api(null, "oauth.v2.access", new URLSearchParams({
    client_id: env.SLACK_CLIENT_ID, client_secret: env.SLACK_CLIENT_SECRET, code, redirect_uri: `${url.origin}/slack/oauth`,
  }), fetcher);
  const back = `https://slack.com/app_redirect?app=${encodeURIComponent(res.app_id ?? "")}&team=${encodeURIComponent(res.team?.id ?? "")}`;
  if (res.access_token && res.token_type === "bot") {
    await store.setBot(await encrypt(env.ENCRYPTION_KEY, res.access_token));
    // Whoever installs the app hears about free-plan limits.
    if (res.authed_user?.id) await env.STATE.put("admin", res.authed_user.id);
    return page("Status Setter is installed", `<p>People can now open its Home tab in Slack and turn it on.</p><p><a href="${back}">Back to Slack</a></p>`);
  }
  const user = res.authed_user;
  if (!user?.access_token || !user.id) return page("Something went wrong", "<p>Slack did not grant access. Start again from Slack.</p>", 400);
  const got = await store.get(user.id);
  const person = got?.person ?? newPerson(user.id);
  person.tokenEnc = await encrypt(env.ENCRYPTION_KEY, user.access_token);
  person.problem = null;
  const bot = await botToken(env, store);
  person.tz = (await api(bot, "users.info", new URLSearchParams({ user: user.id }), fetcher)).user?.tz ?? person.tz;
  await store.put(person, got?.before ?? null);
  await publishHome(env, store, person, now, {}, fetcher);
  return page("Status Setter is on", `<p>Next, add your calendar link on its Home tab.</p><p><a href="${back}">Back to Slack</a></p>`);
}

// ---------- Events ----------

async function events(env: Env, store: Store, ev: any, now: number, later: (p: Promise<unknown>) => void, fetcher: typeof fetch): Promise<Response> {
  if (ev.type === "url_verification") return json({ challenge: ev.challenge });
  const e = ev.event;
  if (e?.type === "app_home_opened" && e.tab === "home") {
    later((async () => {
      const got = await store.get(e.user);
      await publishHome(env, store, got?.person ?? null, now, {}, fetcher, e.user);
    })());
  }
  return new Response("");
}

// ---------- Buttons and modals ----------

async function interactive(env: Env, store: Store, p: any, now: number, later: (x: Promise<unknown>) => void, fetcher: typeof fetch): Promise<Response> {
  const userId: string = p.user?.id;
  const got = userId ? await store.get(userId) : null;
  if (!got) {
    // KV can answer "not found" for up to a minute after someone turns on. The form
    // opens anyway; Save waits for the record rather than write one without the sign-in.
    if (p.type === "block_actions" && p.actions?.[0]?.action_id === "open_settings") {
      await api(await botToken(env, store), "views.open", { trigger_id: p.trigger_id, view: V.settingsModal(newPerson(userId), "") }, fetcher);
    }
    if (p.type === "view_submission" && p.view?.callback_id === "settings") {
      return errors({ feed: "Status Setter is still finishing your sign-in. Press Save again in a minute." });
    }
    return new Response("");
  }
  const { person, before } = got;
  const today = todayFor(person, now);
  const save = () => store.put(person, before);
  const bot = () => botToken(env, store);
  const refreshHome = (extra: Partial<V.HomeContext> = {}) => publishHome(env, store, person, now, extra, fetcher);

  if (p.type === "view_submission") return submission(env, store, person, before, p.view, now, later, fetcher);
  if (p.type !== "block_actions") return new Response("");

  const a = p.actions?.[0] ?? {};
  const value: string = a.value ?? a.selected_option?.value ?? "";
  const update = async (key: string, how: string, undo = false) => {
    const rec = person.trips[key];
    if (!rec || !p.message?.ts) return;
    await api(await bot(), "chat.update", { channel: p.channel?.id ?? person.dm, ts: p.message.ts, ...V.answered(person, rec, how, today, undo ? key : undefined) }, fetcher);
  };

  switch (a.action_id) {
    case "trip_accept":
    case "trip_always":
    case "trip_skip": {
      const rec = person.trips[value];
      if (!rec) return new Response("");
      if (a.action_id === "trip_skip") rec.status = "skipped";
      else accept(person, value);
      let how = a.action_id === "trip_skip" ? "Skipped" : "Accepted";
      if (a.action_id === "trip_always") {
        const rules = rec.stops.map((s, i) => ruleFromStop(s, person.emoji, person.text, now + i));
        person.rules.push(...rules);
        how = `Accepted. Rule saved: ${rules.map(V.ruleName).join("; ")}`;
      }
      later(save().then(() => update(value, how, a.action_id !== "trip_skip")).then(() => dispatch(env, "run", userId, now, fetcher)));
      return new Response("");
    }
    case "trip_undo": {
      const rec = person.trips[value];
      if (!rec) return new Response("");
      rec.status = "skipped";
      later((async () => {
        if (person.lastSet?.source === "calendar" && rec.start <= now && now < rec.end) {
          const token = await decrypt(env.ENCRYPTION_KEY, person.tokenEnc);
          const cur = await getStatus(token, fetcher);
          if (cur.text === person.lastSet.text && cur.emoji === person.lastSet.emoji) await setStatus(token, null, fetcher);
          person.lastSet = null;
        }
        await save();
        await update(value, "Undone. No status for this trip");
      })());
      return new Response("");
    }
    case "trip_edit": {
      const rec = person.trips[value];
      if (rec) await api(await bot(), "views.open", { trigger_id: p.trigger_id, view: V.editModal(person, value, rec, today) }, fetcher);
      return new Response("");
    }
    case "rule_make": {
      const v = JSON.parse(value) as { k: string; i: number; e: string; t: string };
      const stop = person.trips[v.k]?.stops[v.i];
      if (!stop) return new Response("");
      const rule = ruleFromStop(stop, v.e, v.t, now);
      person.rules.push(rule);
      later(save().then(async () => api(await bot(), "chat.update", { channel: p.channel?.id, ts: p.message?.ts, text: "Rule saved", blocks: [{ type: "section", text: { type: "mrkdwn", text: `Rule saved: ${V.esc(V.ruleName(rule))} → ${rule.emoji} ${V.esc(rule.text)}` } }] }, fetcher)));
      return new Response("");
    }
    case "rule_no":
      later((async () => api(await bot(), "chat.update", { channel: p.channel?.id, ts: p.message?.ts, text: "No rule", blocks: [{ type: "section", text: { type: "mrkdwn", text: "OK, no rule." } }] }, fetcher))());
      return new Response("");
    case "rule_menu": {
      const [id, what] = value.split("|");
      const rule = person.rules.find((r) => r.id === id);
      if (rule) {
        if (what === "delete") person.rules = person.rules.filter((r) => r.id !== id);
        else if (what === "near") rule.near = null;
        else if (what === "hotel") rule.hasHotel = null;
        else if (what === "flight") rule.hasFlight = null;
      }
      later(save().then(() => refreshHome()));
      return new Response("");
    }
    case "open_settings":
      await api(await bot(), "views.open", { trigger_id: p.trigger_id, view: V.settingsModal(person, "") }, fetcher);
      return new Response("");
    case "preset_add":
      await api(await bot(), "views.open", { trigger_id: p.trigger_id, view: V.presetModal() }, fetcher);
      return new Response("");
    case "past_hide":
      person.pastTrips = null;
      later(save().then(() => refreshHome()));
      return new Response("");
    case "preset_delete":
      person.presets = person.presets.filter((x) => x.name !== value);
      later(save().then(() => refreshHome()));
      return new Response("");
    case "hook_new":
      later((async () => {
        const secret = randomToken();
        const hash = await sha256Hex(secret);
        await store.setHook(person.id, person.hookHash, hash);
        person.hookHash = hash;
        person.hookEnc = await encrypt(env.ENCRYPTION_KEY, secret);
        await save();
        await refreshHome();
      })());
      return new Response("");
    case "refresh":
      later(dispatch(env, "run", userId, now, fetcher).then(async () => publishHome(env, store, (await store.get(userId))?.person ?? person, now, {}, fetcher)));
      return new Response("");
    case "turn_off":
      later(turnOff(env, store, person, now, fetcher));
      return new Response("");
  }
  return new Response("");
}

/** Accepts a trip; an older accepted version of it (the dates moved) is dropped. */
function accept(person: Person, key: string): void {
  const rec = person.trips[key];
  rec.status = "accepted";
  for (const [k, r] of Object.entries(person.trips)) {
    if (k !== key && r.status === "accepted" && r.start < rec.end && rec.start < r.end) delete person.trips[k];
  }
  rec.changed = false;
}

const field = (view: any, block: string): string => {
  const v = view.state?.values?.[block]?.v;
  return (v?.selected_option?.value ?? v?.value ?? "").trim();
};
const checked = (view: any, block: string): string[] => (view.state?.values?.[block]?.v?.selected_options ?? []).map((o: any) => o.value);
const errors = (e: Record<string, string>) => json({ response_action: "errors", errors: e });

async function submission(env: Env, store: Store, person: Person, before: string, view: any, now: number, later: (x: Promise<unknown>) => void, fetcher: typeof fetch): Promise<Response> {
  const today = todayFor(person, now);
  if (view.callback_id === "settings") {
    const feed = field(view, "feed").replace(/^webcal:/i, "https:");
    const home = field(view, "home");
    const radius = Number(field(view, "radius") || 60);
    const emoji = field(view, "emoji") || DEFAULT_WORDING.emoji;
    const text = field(view, "text") || DEFAULT_WORDING.text;
    const e: Record<string, string> = {};
    if (feed && !/^https?:\/\/\S+$/i.test(feed)) e.feed = "This should be a link starting with https://";
    if (!feed && !person.feedsEnc) e.feed = "Paste your calendar's ICS link.";
    if (home && !placeFromSetting(home)) e.home = "Not a city or airport code I know. Try \"Portland, OR\" or \"PDX\".";
    if (!(radius > 0 && radius <= 500)) e.radius = "A number of kilometers, 1 to 500.";
    if (!EMOJI.test(emoji)) e.emoji = "An emoji code such as :airplane:";
    if (text.length > TEXT_MAX) e.text = `At most ${TEXT_MAX} characters.`;
    if (Object.keys(e).length) return errors(e);
    const flags = checked(view, "flags");
    const newFeed = !!feed;
    if (newFeed) person.feedsEnc = await encrypt(env.ENCRYPTION_KEY, JSON.stringify([feed]));
    Object.assign(person, { home, homeRadiusKm: radius, emoji, text, flightStatuses: flags.includes("flight"), titlePlaces: flags.includes("titles") });
    later((async () => {
      await store.put(person, before);
      if (newFeed) return dispatch(env, "setup", person.id, now, fetcher);
      await dispatch(env, "run", person.id, now, fetcher);
      await publishHome(env, store, (await store.get(person.id))?.person ?? person, now, {}, fetcher);
    })());
    return new Response("");
  }

  if (view.callback_id === "edit") {
    const key: string = view.private_metadata;
    const rec = person.trips[key];
    if (!rec) return new Response("");
    const e: Record<string, string> = {};
    const words = rec.stops.slice(0, 4).map((_, i) => {
      const emoji = field(view, `emoji${i}`) || person.emoji;
      const text = field(view, `text${i}`);
      if (!EMOJI.test(emoji)) e[`emoji${i}`] = "An emoji code such as :briefcase:";
      if (!text) e[`text${i}`] = "Write a status.";
      return { emoji, text };
    });
    const miles = Number(field(view, "radius") || 50);
    if (!(miles > 0 && miles <= 500)) e.radius = "Miles, 1 to 500.";
    if (Object.keys(e).length) return errors(e);
    words.forEach((w, i) => (rec.wording[String(i)] = w));
    accept(person, key);
    let how = "Accepted with your wording";
    if (checked(view, "similar").includes("yes")) {
      const f = checked(view, "filters");
      const rules: Rule[] = words.map((w, i) => {
        const r = ruleFromStop(rec.stops[i], w.emoji, w.text, now + i, miles * 1.609344);
        if (!f.includes("near")) r.near = null;
        r.hasHotel = f.includes("hotel") ? true : null;
        r.hasFlight = f.includes("flight") ? true : null;
        return r;
      });
      person.rules.push(...rules);
      how += `. Rule saved: ${rules.map(V.ruleName).join("; ")}`;
    }
    later((async () => {
      await store.put(person, before);
      if (rec.ts && person.dm) await api(await botToken(env, store), "chat.update", { channel: person.dm, ts: rec.ts, ...V.answered(person, rec, how, today, key) }, fetcher);
      await dispatch(env, "run", person.id, now, fetcher);
    })());
    return new Response("");
  }

  if (view.callback_id === "preset") {
    const name = field(view, "name").toLowerCase();
    const emoji = field(view, "emoji");
    const text = field(view, "text");
    const minutes = field(view, "minutes");
    const e: Record<string, string> = {};
    if (!/^[a-z0-9_-]{1,30}$/.test(name)) e.name = "Letters, digits, - and _ only.";
    if (!EMOJI.test(emoji)) e.emoji = "An emoji code such as :lock:";
    if (!text || text.length > TEXT_MAX) e.text = `1 to ${TEXT_MAX} characters.`;
    if (minutes && !(Number(minutes) > 0)) e.minutes = "Minutes, or blank.";
    if (Object.keys(e).length) return errors(e);
    const preset: Preset = { name, emoji, text, minutes: minutes ? Number(minutes) : null };
    person.presets = [...person.presets.filter((x) => x.name !== name), preset];
    later(store.put(person, before).then(() => publishHome(env, store, person, now, {}, fetcher)));
    return new Response("");
  }
  return new Response("");
}

async function turnOff(env: Env, store: Store, person: Person, now: number, fetcher: typeof fetch): Promise<void> {
  if (person.lastSet && person.tokenEnc) {
    try {
      const token = await decrypt(env.ENCRYPTION_KEY, person.tokenEnc);
      const cur = await getStatus(token, fetcher);
      if (cur.text === person.lastSet.text && cur.emoji === person.lastSet.emoji) await setStatus(token, null, fetcher);
    } catch {
      // the sign-in may already be gone; the record is deleted either way
    }
  }
  await store.remove(person);
  await publishHome(env, store, null, now, {}, fetcher, person.id);
}

// ---------- The slash command (/setter in the manifest; any name works) ----------

async function command(env: Env, store: Store, form: URLSearchParams, now: number, later: (x: Promise<unknown>) => void, fetcher: typeof fetch): Promise<Response> {
  const userId = form.get("user_id") ?? "";
  const cmd = form.get("command") || "/setter";
  const [verb = "", arg = ""] = (form.get("text") ?? "").trim().toLowerCase().split(/\s+/);
  const got = await store.get(userId);
  // KV can answer "not found" for up to a minute after someone turns on.
  if (!got) return ephemeral("Status Setter has no record of you. If you turned it on in the last minute, try again shortly; otherwise turn it on from its Home tab.");
  if (!got.person.tokenEnc) return ephemeral("Status Setter is off for you. Turn it on from its Home tab.");
  const { person, before } = got;
  const tz = person.tz ?? "UTC";
  switch (verb) {
    case "":
    case "status": {
      const now_ = person.lastSet ? `${person.lastSet.emoji} ${person.lastSet.text}` : "no status set by Status Setter";
      const next = Object.values(person.trips).filter((r) => r.end > now).sort((a, b) => a.start - b.start)[0];
      const nextLine = next ? `\nNext trip: ${next.stops.map((s) => s.place.city).join(", ")} · ${V.dates(next.start, next.end, tz)} · ${next.status}` : "\nNo trip in the next 36 hours.";
      const paused = person.pausedUntil && person.pausedUntil > now ? `\nPaused until ${V.dates(person.pausedUntil, person.pausedUntil + 1, tz)}.` : "";
      return ephemeral(`Now: ${now_}${nextLine}${paused}${person.problem ? `\n:warning: ${person.problem}` : ""}`);
    }
    case "refresh":
      later(dispatch(env, "run", userId, now, fetcher));
      return ephemeral("Checking your calendar now.");
    case "pause": {
      const days = arg ? Number(arg) : 0;
      if (arg && !(days > 0 && days <= 365)) return ephemeral(`Usage: ${cmd} pause [days], 1 to 365.`);
      person.pausedUntil = now + (days || 3650) * DAY;
      later(store.put(person, before).then(() => dispatch(env, "run", userId, now, fetcher)));
      return ephemeral(days ? `Paused for ${days} day${days === 1 ? "" : "s"}. The webhook still works.` : `Paused until ${cmd} resume. The webhook still works.`);
    }
    case "resume":
      person.pausedUntil = null;
      later(store.put(person, before).then(() => dispatch(env, "run", userId, now, fetcher)));
      return ephemeral("Resumed.");
    case "off":
      later(turnOff(env, store, person, now, fetcher));
      return ephemeral("Turned off. Your calendar link, rules and webhook are deleted.");
    default:
      return ephemeral(`${cmd} · what Status Setter sees now\n${cmd} refresh · read your calendar now\n${cmd} pause [days] · stop calendar statuses\n${cmd} resume\n${cmd} off · turn off and delete your data`);
  }
}

// ---------- Webhook ----------

const hookCalls = new Map<string, number[]>();
const HOOK_PER_HOUR = 30;

async function webhook(env: Env, store: Store, secret: string, req: Request, now: number, fetcher: typeof fetch): Promise<Response> {
  const notFound = new Response("not found", { status: 404 });
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(secret)) return notFound;
  const id = await store.hookUser(await sha256Hex(secret));
  if (!id) return notFound;
  const got = await store.get(id);
  if (!got?.person.tokenEnc) return notFound;
  const { person, before } = got;

  // Approximate limits: per isolate in memory, and the Rate Limiting binding when present.
  const recent = (hookCalls.get(id) ?? []).filter((t) => t > now - 3600_000);
  if (recent.length >= HOOK_PER_HOUR || (env.HOOK_LIMIT && !(await env.HOOK_LIMIT.limit({ key: id })).success)) {
    return json({ ok: false, error: "Too many calls. Try again later." }, 429);
  }
  hookCalls.set(id, [...recent, now]);

  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "Send a JSON body." }, 400);
  }
  if (!body || typeof body !== "object") return json({ ok: false, error: "Send a JSON object." }, 400);
  const token = await decrypt(env.ENCRYPTION_KEY, person.tokenEnc);

  if (body.clear === true) {
    await setStatus(token, null, fetcher);
    person.lastSet = null;
    await store.put(person, before);
    return json({ ok: true, status: null });
  }

  let emoji: string = body.emoji ?? "";
  let text: string = body.text ?? "";
  let minutes: number | null = body.minutes ?? null;
  if (body.preset !== undefined) {
    const preset = person.presets.find((x) => x.name === String(body.preset).toLowerCase());
    if (!preset) return json({ ok: false, error: `No preset named "${body.preset}".` }, 400);
    ({ emoji, text } = preset);
    minutes = body.minutes ?? preset.minutes;
  }
  if (typeof text !== "string" || typeof emoji !== "string") return json({ ok: false, error: "text and emoji must be strings." }, 400);
  if (!text && !emoji) return json({ ok: false, error: "Send text, emoji, a preset, or {\"clear\": true}." }, 400);
  if (text.length > TEXT_MAX) return json({ ok: false, error: `text is longer than ${TEXT_MAX} characters.` }, 400);
  if (emoji && !EMOJI.test(emoji)) return json({ ok: false, error: "emoji must look like :house:" }, 400);

  let expiration = 0;
  if (body.until !== undefined) {
    const t = Date.parse(String(body.until));
    if (!(t > now)) return json({ ok: false, error: "until must be a future ISO time." }, 400);
    expiration = Math.floor(t / 1000);
  } else if (minutes !== null) {
    if (!(typeof minutes === "number" && minutes > 0 && minutes <= 525_600)) return json({ ok: false, error: "minutes must be 1 to 525600." }, 400);
    expiration = Math.floor((now + minutes * 60_000) / 1000);
  }

  const status = { text, emoji, expiration };
  await setStatus(token, status, fetcher);
  person.lastSet = { ...status, source: "webhook", for: null };
  await store.put(person, before);
  return json({ ok: true, status });
}
