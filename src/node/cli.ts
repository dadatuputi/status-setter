#!/usr/bin/env node
/**
 * Shows what Status Setter finds in a feed, without Slack:
 *
 *   node src/node/cli.ts preview --config config.json [--days 14] [--back 60]
 *
 * config.json: { feeds: [{ name, url, enabled }], home, timezone } (see config.example.json).
 * Node 22.18 or later runs the TypeScript directly.
 */
import { readFileSync } from "node:fs";
import { loadEvents, plan, preview, withDefaults } from "../core/engine.ts";
import { tripsFrom } from "../core/trips.ts";

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
if (args[0] !== "preview") {
  console.error("usage: cli.ts preview --config config.json [--days 14] [--back 60]");
  process.exit(2);
}

const config = withDefaults(JSON.parse(readFileSync(opt("config", "config.json"), "utf8")));
const now = Date.now();
const DAY = 86_400_000;
const fmt = (ms: number) => new Date(ms).toLocaleString("en-US", { timeZone: config.timezone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const loaded = await loadEvents(config, now);
for (const p of loaded.problems) console.error(`problem: ${p}`);
const p = plan(loaded.events, config);
console.log("Trips:");
for (const t of tripsFrom(p, config, now - Number(opt("back", "60")) * DAY, now + 15 * DAY)) {
  console.log(`  ${fmt(t.start)} → ${fmt(t.end)}  ${t.stops.map((s) => s.place.label).join(", ") || "(flights only)"}  [${t.evidence.join("; ")}]`);
}
console.log("\nNext days:");
for (const s of preview(p, config, now, now + Number(opt("days", "14")) * DAY)) {
  console.log(`  ${fmt(s.from).padEnd(24)} ${fmt(s.to).padEnd(24)} ${s.status ? `${s.status.emoji} ${s.status.text}` : "(no status)"}`);
}
