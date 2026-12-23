/** One person's run: read their calendar, decide, act in Slack, save. */
import { decrypt, hmacHex } from "../core/crypto.ts";
import type { Flight } from "../core/classify.ts";
import { decide, type Msg } from "../core/decide.ts";
import { loadEvents, plan, withDefaults, type Config, type Feed } from "../core/engine.ts";
import { dateIn } from "../core/ics.ts";
import type { Person } from "../core/person.ts";
import { airport, placeOfAirport } from "../core/places.ts";
import { api, getStatus, setStatus, SlackError } from "../core/slack.ts";
import { tripsFrom, type Trip } from "../core/trips.ts";
import { alertOnError } from "./alerts.ts";
import type { Env } from "./env.ts";
import { Store } from "./store.ts";
import * as V from "./views.ts";

const DAY = 86_400_000;

export function configFor(person: Person, feeds: Feed[]): Config {
  return withDefaults({ feeds, home: person.home, homeRadiusKm: person.homeRadiusKm, timezone: person.tz ?? "UTC", titlePlaces: person.titlePlaces });
}

export async function feedsOf(env: Env, person: Person): Promise<Feed[]> {
  if (!person.feedsEnc) return [];
  return (JSON.parse(await decrypt(env.ENCRYPTION_KEY, person.feedsEnc)) as string[]).map((url, i) => ({ name: `Calendar ${i + 1}`, url, enabled: true }));
}

export async function botToken(env: Env, store: Store): Promise<string> {
  if (env.SLACK_BOT_TOKEN) return env.SLACK_BOT_TOKEN;
  const enc = await store.bot();
  if (!enc) throw new Error("the app is not installed to the workspace yet: open /slack/install");
  return decrypt(env.ENCRYPTION_KEY, enc);
}

export const todayFor = (person: Person, now: number) => dateIn(now, person.tz ?? "UTC");

/** Slack errors that mean the person's sign-in no longer works. */
const SIGNED_OUT = new Set(["invalid_auth", "token_revoked", "account_inactive", "not_authed", "token_expired"]);

export async function tripsNow(config: Config, now: number, fetcher: typeof fetch): Promise<{ trips: Trip[]; feedOk: boolean; failures: string[] }> {
  // Three weeks back, so a trip under way keeps its start, and so its key, to the end.
  const loaded = await loadEvents(config, now, fetcher, BACK_DAYS, 15);
  const failures = feedFailures(loaded.problems);
  return { trips: tripsFrom(plan(loaded.events, config), config, now - BACK_DAYS * DAY, now + 15 * DAY), feedOk: failures.length === 0, failures };
}

const BACK_DAYS = 21;

/** Problems with a whole feed. One event that cannot be read is skipped, not a failed feed; its UID is never shown. */
export function feedFailures(problems: string[]): string[] {
  return problems.filter((p) => !/: (?:recurring )?event /.test(p));
}

export const internalKey = (env: Env) => hmacHex(env.ENCRYPTION_KEY, "internal-run");

/**
 * Runs a person's detection in an invocation of its own through the SELF
 * binding, so it gets the full CPU allowance; inline when there is no binding.
 */
export async function dispatch(env: Env, what: "run" | "setup", id: string, now: number, fetcher: typeof fetch = fetch): Promise<void> {
  if (!env.SELF) return what === "run" ? runPerson(env, id, now, fetcher) : setupPerson(env, id, now, fetcher);
  const res = await env.SELF.fetch(`https://self/internal/${what}/${encodeURIComponent(id)}`, { method: "POST", headers: { "x-internal-key": await internalKey(env) } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

/** Onboarding after the first calendar link: the 60-day look back, a guessed home, then a run. */
export async function setupPerson(env: Env, id: string, now: number, fetcher: typeof fetch = fetch): Promise<void> {
  const store = new Store(env.STATE);
  const got = await store.get(id);
  if (!got) return;
  await publishHome(env, store, got.person, now, { lookBack: "loading" }, fetcher);
  const found = await lookBack(env, got.person, now, fetcher);
  const fresh = await store.get(id);
  if (fresh) {
    if (!fresh.person.home && found.homeGuess) fresh.person.home = found.homeGuess;
    fresh.person.pastTrips = found.trips.slice(0, 12).map((t) => ({
      start: t.start, end: t.end,
      places: t.stops.map((s) => s.place.label).join(", ") || t.legs.map((l) => l.to).join(", "),
      evidence: t.evidence,
    }));
    await store.put(fresh.person, fresh.before);
  }
  await dispatch(env, "run", id, now, fetcher);
  const after = await store.get(id);
  if (after) await publishHome(env, store, after.person, now, {}, fetcher);
}

export async function runPerson(env: Env, id: string, now: number, fetcher: typeof fetch = fetch): Promise<void> {
  const store = new Store(env.STATE);
  const first = await store.get(id);
  if (!first || !first.person.tokenEnc || !first.person.feedsEnc) return;
  const config = configFor(first.person, await feedsOf(env, first.person));
  const { trips, feedOk, failures } = await tripsNow(config, now, fetcher);
  // Read again: a button, a webhook call or Turn off may have changed the record while the feed loaded.
  const got = await store.get(id);
  if (!got?.person.tokenEnc) return;
  const { before } = got;
  let person = got.person;
  const token = await decrypt(env.ENCRYPTION_KEY, person.tokenEnc);

  try {
    const current = await getStatus(token, fetcher);
    const d = decide(person, trips, current, now, feedOk);
    person = d.person;
    person.problem = feedOk ? null : `Your calendar could not be read: ${failures[0]}`;
    if (d.slack && "set" in d.slack) await setStatus(token, d.slack.set, fetcher);
    else if (d.slack) await setStatus(token, null, fetcher);
    if (d.messages.length) await sendMessages(env, store, person, d.messages, now, fetcher);
  } catch (e) {
    if (e instanceof SlackError && SIGNED_OUT.has(e.code)) person.problem = "Slack no longer accepts Status Setter's sign-in. Turn it on again.";
    else {
      person.problem = (e as Error).message;
      await alertOnError(env, person.problem, now, fetcher);
    }
  }
  if (!(await env.STATE.get(`p:${id}`))) return; // turned off during the run
  if (await store.put(person, before)) await publishHome(env, store, person, now, {}, fetcher).catch(() => {});
}

async function dmChannel(bot: string, person: Person, fetcher: typeof fetch): Promise<string> {
  if (!person.dm) person.dm = (await api(bot, "conversations.open", { users: person.id }, fetcher)).channel.id as string;
  return person.dm;
}

export async function sendMessages(env: Env, store: Store, person: Person, messages: Msg[], now: number, fetcher: typeof fetch): Promise<void> {
  const bot = await botToken(env, store);
  const channel = await dmChannel(bot, person, fetcher);
  const today = todayFor(person, now);
  for (const m of messages) {
    const body = m.kind === "suggest" ? V.suggestion(person, m.trip, m.changed, today)
      : m.kind === "applied" ? V.applied(person, m.trip, m.rule, today)
      : V.offerRule(m.trip, m.stopIndex, m.emoji, m.text);
    const res = await api(bot, "chat.postMessage", { channel, ...body }, fetcher);
    if (m.kind !== "offerRule" && person.trips[m.trip.key]) person.trips[m.trip.key].ts = res.ts as string;
  }
}

export async function hookUrl(env: Env, person: Person, base: string): Promise<string | null> {
  return person.hookEnc ? `${base}/hook/${await decrypt(env.ENCRYPTION_KEY, person.hookEnc)}` : null;
}

/** Where the Worker is reachable; set when a request arrives, used by the cron. */
export async function baseUrl(env: Env): Promise<string> {
  return (await env.STATE.get("base")) ?? "";
}

export async function publishHome(env: Env, store: Store, person: Person | null, now: number, extra: Partial<V.HomeContext>, fetcher: typeof fetch = fetch, userId?: string): Promise<void> {
  const base = await baseUrl(env);
  const ctx: V.HomeContext = {
    base,
    connectUrl: `${base}/slack/connect`,
    hookUrl: person ? await hookUrl(env, person, base) : null,
    today: person ? todayFor(person, now) : dateIn(now, "UTC"),
    ...extra,
  };
  await api(await botToken(env, store), "views.publish", { user_id: person?.id ?? userId, view: V.home(person, ctx) }, fetcher);
}

/** Trips over the past 60 days, for onboarding. Nothing is stored. */
export async function lookBack(env: Env, person: Person, now: number, fetcher: typeof fetch = fetch): Promise<{ trips: Trip[]; homeGuess: string }> {
  const config = configFor(person, await feedsOf(env, person));
  const loaded = await loadEvents(config, now, fetcher, 60, 0);
  const p = plan(loaded.events, config);
  return { trips: tripsFrom(p, config, now - 60 * DAY, now).reverse(), homeGuess: guessHome(p.flights, person.tz) };
}

/**
 * The city of the airport trips most often start from (a flight with no
 * flight in the three days before it), else the main city of the Slack time zone.
 */
export function guessHome(flights: Flight[], tz: string | null): string {
  const count = new Map<string, number>();
  const sorted = [...flights].sort((a, b) => a.dep - b.dep);
  sorted.forEach((f, i) => {
    const prev = sorted[i - 1];
    if (f.from && (!prev || f.dep - prev.arr > 3 * DAY)) count.set(f.from.code, (count.get(f.from.code) ?? 0) + 1);
  });
  const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const a = top ? airport(top) : null;
  if (a) return placeOfAirport(a).label;
  return tz?.split("/").pop()?.replace(/_/g, " ") ?? "";
}
