/**
 * Tells the admin (whoever installed the app) in Slack when the Worker is
 * hitting Cloudflare's free-plan limits. Two sources:
 * - errors the Worker sees itself: a run over its CPU limit, KV out of
 *   writes, too many subrequests, Slack rate limits;
 * - optionally, every six hours, today's usage from Cloudflare's GraphQL
 *   Analytics API, when CF_API_TOKEN and CF_ACCOUNT_ID are set. This warns
 *   at 80%, before anything fails.
 * One message per kind of problem per day.
 */
import { api } from "../core/slack.ts";
import type { Env } from "./env.ts";
import { botToken } from "./run.ts";
import { Store } from "./store.ts";

export type AlertKind = "cpu" | "requests" | "kv-writes" | "kv-reads" | "subrequests" | "slack-rate" | "run-failed";

export const FREE = { requests: 100_000, kvReads: 100_000, kvWrites: 1_000 };
const WARN_AT = 0.8;
const fmt = (n: number) => n.toLocaleString("en-US");
const RESET = "Free-plan counts reset at 00:00 UTC.";

export function kindOf(message: string): AlertKind | null {
  if (/exceeded (cpu|resource)|cpu time limit|error 1102/i.test(message)) return "cpu";
  if (/kv (put|write)|put\(\) limit|writes? limit/i.test(message)) return "kv-writes";
  if (/kv get|get\(\) limit|reads? limit/i.test(message)) return "kv-reads";
  if (/too many subrequests/i.test(message)) return "subrequests";
  if (/rate limit|ratelimited|\b429\b/i.test(message)) return "slack-rate";
  return null;
}

export interface Usage {
  requests: number;
  kvReads: number;
  kvWrites: number;
  /** invocations today that ended over a resource limit */
  exceeded: number;
}

export function usageAlerts(u: Usage): { kind: AlertKind; text: string }[] {
  const out: { kind: AlertKind; text: string }[] = [];
  const over = (used: number, limit: number) => used >= limit * WARN_AT;
  const pct = (used: number, limit: number) => Math.round((used / limit) * 100);
  if (over(u.requests, FREE.requests)) out.push({ kind: "requests", text: `Worker requests today: ${fmt(u.requests)} of ${fmt(FREE.requests)} (${pct(u.requests, FREE.requests)}%). At the limit, Cloudflare stops running the Worker until the reset. ${RESET}` });
  if (over(u.kvReads, FREE.kvReads)) out.push({ kind: "kv-reads", text: `KV reads today: ${fmt(u.kvReads)} of ${fmt(FREE.kvReads)} (${pct(u.kvReads, FREE.kvReads)}%). ${RESET}` });
  if (over(u.kvWrites, FREE.kvWrites)) out.push({ kind: "kv-writes", text: `KV writes today: ${fmt(u.kvWrites)} of ${fmt(FREE.kvWrites)} (${pct(u.kvWrites, FREE.kvWrites)}%). At the limit, accepts, rules and webhook calls stop being saved until the reset. ${RESET}` });
  if (u.exceeded > 0) out.push({ kind: "cpu", text: `${fmt(u.exceeded)} Worker invocation${u.exceeded === 1 ? "" : "s"} today went over a resource limit, most likely the free plan's 10 ms of CPU. Those people's statuses were not updated on those runs. The Workers Paid plan raises the limit.` });
  return out;
}

const sentHere = new Map<string, number>();
const DAY = 86_400_000;

/** DMs the admin, at most once per kind per day. Never throws. */
export async function alertAdmin(env: Env, kind: AlertKind, text: string, now: number, fetcher: typeof fetch = fetch): Promise<void> {
  try {
    if ((sentHere.get(kind) ?? 0) > now - DAY) return;
    sentHere.set(kind, now);
    const marker = `alert:${kind}`;
    if (await env.STATE.get(marker)) return;
    // KV may be out of writes: that is one of the alerts. Send anyway.
    await env.STATE.put(marker, String(now), { expirationTtl: 86_400 }).catch(() => {});
    const admin = env.ADMIN_SLACK_ID ?? (await env.STATE.get("admin"));
    if (!admin) {
      console.error(`limit alert with no admin to tell: ${text}`);
      return;
    }
    const bot = await botToken(env, new Store(env.STATE));
    const channel = (await api(bot, "conversations.open", { users: admin }, fetcher)).channel.id;
    await api(bot, "chat.postMessage", { channel, text: `:warning: Status Setter is hitting a Cloudflare limit. ${text}` }, fetcher);
  } catch (e) {
    console.error(`could not send a limit alert: ${(e as Error).message}`);
  }
}

/** Sends an alert if an error looks like a limit. */
export async function alertOnError(env: Env, message: string, now: number, fetcher: typeof fetch = fetch): Promise<void> {
  const kind = kindOf(message);
  if (kind) await alertAdmin(env, kind, `Last error: "${message.slice(0, 200)}".`, now, fetcher);
}

const QUERY = `query Usage($account: string!, $since: Time!, $day: Date!) {
  viewer { accounts(filter: { accountTag: $account }) {
    workersInvocationsAdaptive(limit: 100, filter: { datetime_geq: $since }) { sum { requests } dimensions { status } }
    kvOperationsAdaptiveGroups(limit: 100, filter: { date_geq: $day }) { sum { requests } dimensions { actionType } }
  } }
}`;

/** Today's account-wide usage from the GraphQL Analytics API (token needs Account Analytics Read). */
export async function usageToday(env: Env, now: number, fetcher: typeof fetch = fetch): Promise<Usage | null> {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return null;
  const day = new Date(now).toISOString().slice(0, 10);
  const res = await fetcher("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${env.CF_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { account: env.CF_ACCOUNT_ID, since: `${day}T00:00:00Z`, day } }),
  });
  const json = (await res.json()) as any;
  const acct = json?.data?.viewer?.accounts?.[0];
  if (!acct) throw new Error(`usage query failed: ${JSON.stringify(json?.errors ?? res.status).slice(0, 200)}`);
  const u: Usage = { requests: 0, kvReads: 0, kvWrites: 0, exceeded: 0 };
  for (const r of acct.workersInvocationsAdaptive ?? []) {
    u.requests += r.sum.requests;
    if (r.dimensions.status === "exceededResources") u.exceeded += r.sum.requests;
  }
  for (const r of acct.kvOperationsAdaptiveGroups ?? []) {
    if (r.dimensions.actionType === "read") u.kvReads += r.sum.requests;
    if (r.dimensions.actionType === "write") u.kvWrites += r.sum.requests;
  }
  return u;
}

export async function checkUsage(env: Env, now: number, fetcher: typeof fetch = fetch): Promise<void> {
  try {
    const u = await usageToday(env, now, fetcher);
    if (!u) return;
    for (const a of usageAlerts(u)) await alertAdmin(env, a.kind, a.text, now, fetcher);
  } catch (e) {
    console.error((e as Error).message);
  }
}
