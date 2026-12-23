/**
 * The Cloudflare Worker. HTTP goes to the handlers; the cron runs each
 * opted-in person in an invocation of their own (through the SELF service
 * binding), so each run gets the free plan's full CPU allowance.
 */
import { handle } from "../app/handlers.ts";
import type { Env } from "../app/env.ts";
import { dispatch } from "../app/run.ts";
import { Store } from "../app/store.ts";
import { alertAdmin, alertOnError, checkUsage, kindOf } from "../app/alerts.ts";
import { setApiBase } from "../core/slack.ts";

/** A request may make at most 32 Worker invocations through bindings; keep a margin. */
const PER_TICK = 30;

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handle(req, env, ctx);
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    setApiBase(env.SLACK_API_BASE);
    const ids = await new Store(env.STATE).people();
    // More people than one tick can dispatch: take turns, a slice per tick.
    const slices = Math.max(1, Math.ceil(ids.length / PER_TICK));
    const turn = Math.floor(event.scheduledTime / (15 * 60_000)) % slices;
    const mine = ids.slice(turn * PER_TICK, (turn + 1) * PER_TICK);
    const now = Date.now();
    ctx.waitUntil(Promise.allSettled(mine.map((id) => runOne(env, id, now))));
    // Every six hours, compare today's usage with the free plan's limits.
    const at = new Date(event.scheduledTime);
    if (at.getUTCHours() % 6 === 0 && at.getUTCMinutes() < 15) ctx.waitUntil(checkUsage(env, now));
  },
} satisfies ExportedHandler<Env>;

/** One person's run; a run that fails (over the CPU limit, say) is reported to the admin. */
async function runOne(env: Env, id: string, now: number): Promise<void> {
  try {
    await dispatch(env, "run", id, now);
  } catch (e) {
    await failed(env, (e as Error).message, now);
  }
}

async function failed(env: Env, message: string, now: number): Promise<void> {
  if (kindOf(message)) return alertOnError(env, message, now);
  return alertAdmin(env, "run-failed", `A scheduled run failed: "${message.slice(0, 200)}". Check the Worker's logs in the Cloudflare dashboard.`, now);
}
