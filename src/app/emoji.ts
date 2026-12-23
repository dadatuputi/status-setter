/**
 * The emoji menu in Status Setter's forms. Slack has no emoji picker for
 * forms, so this is a searchable menu: Slack's standard emoji (bundled) plus
 * the workspace's custom emoji (emoji.list, kept in memory for an hour).
 */
import { EMOJI_NAMES } from "../data/emoji.ts";
import { api } from "../core/slack.ts";

const ROWS: string[][] = EMOJI_NAMES.split("\n").map((r) => r.split(","));
const MAX = 100;

/** Shown first, before anything is typed. */
export const SUGGESTED = [
  "airplane", "house", "house_with_garden", "briefcase", "office", "hotel", "palm_tree", "beach_with_umbrella",
  "car", "train", "bus", "ship", "earth_americas", "earth_africa", "earth_asia", "mountain",
  "computer", "calendar", "lock", "headphones", "coffee", "hospital", "face_with_thermometer", "zzz",
  "no_entry", "red_circle", "large_green_circle", "speech_balloon", "spiral_note_pad", "hammer_and_wrench",
];

export const option = (code: string) => ({ text: { type: "plain_text", text: `${code} ${code.slice(1, -1)}`.slice(0, 75), emoji: true }, value: code });

let customCache: { names: string[]; at: number } | null = null;

/** The workspace's custom emoji names; none if Slack refuses (no emoji:read scope, say). */
export async function customEmoji(bot: string, now: number, fetcher: typeof fetch): Promise<string[]> {
  if (customCache && now - customCache.at < 3600_000) return customCache.names;
  try {
    const res = await api(bot, "emoji.list", {}, fetcher);
    customCache = { names: Object.keys(res.emoji ?? {}).sort(), at: now };
  } catch {
    customCache = { names: [], at: now };
  }
  return customCache.names;
}

/** Menu options for what was typed: exact name, then names starting with it, then names containing it. */
export function emojiOptions(typed: string, custom: string[]): ReturnType<typeof option>[] {
  const q = typed.trim().toLowerCase().replace(/^:|:$/g, "");
  const all: string[][] = [...custom.map((n) => [n]), ...ROWS];
  let names: string[];
  if (!q) {
    names = [...SUGGESTED, ...custom];
  } else {
    const rank = (row: string[]) => (row.includes(q) ? 0 : row.some((n) => n.startsWith(q)) ? 1 : row.some((n) => n.includes(q)) ? 2 : 3);
    names = all.map((row) => ({ row, r: rank(row) })).filter((x) => x.r < 3).sort((a, b) => a.r - b.r).map((x) => x.row[0]);
  }
  return [...new Set(names)].slice(0, MAX).map((n) => option(`:${n}:`));
}
