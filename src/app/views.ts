/**
 * Block Kit for the Home tab, the trip messages and the modals.
 * Only place names, dates, evidence labels and the person's own words appear.
 */
import { option } from "./emoji.ts";
import type { Person, Preset, TripRecord } from "../core/person.ts";
import type { Rule } from "../core/rules.ts";
import type { Stop, Trip } from "../core/trips.ts";
import { render, stopStatus } from "../core/wording.ts";
import { matchRule } from "../core/rules.ts";

type Block = Record<string, unknown>;
const txt = (text: string) => ({ type: "mrkdwn", text });
const plain = (text: string) => ({ type: "plain_text", text, emoji: true });
const section = (text: string, accessory?: Block): Block => ({ type: "section", text: txt(text), ...(accessory ? { accessory } : {}) });
const context = (...items: string[]): Block => ({ type: "context", elements: items.map(txt) });
const button = (text: string, action_id: string, value = "", style?: "primary" | "danger", extra: Block = {}): Block =>
  ({ type: "button", text: plain(text), action_id, ...(value ? { value } : {}), ...(style ? { style } : {}), ...extra });
const actions = (...elements: Block[]): Block => ({ type: "actions", elements });
const divider: Block = { type: "divider" };
const header = (t: string): Block => ({ type: "header", text: plain(t) });
/** Slack mrkdwn: escape the three characters it treats as markup. */
export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function dates(start: number, end: number, tz: string | null): string {
  const f = (ms: number) => new Date(ms).toLocaleDateString("en-US", { timeZone: tz ?? "UTC", month: "short", day: "numeric" });
  const a = f(start);
  const b = f(end - 1);
  return a === b ? a : `${a} – ${b}`;
}

function proposals(person: Person, stops: Stop[], rec: TripRecord | null, today: string): { emoji: string; text: string }[] {
  return stops.map((s, i) => {
    const own = rec?.wording[String(i)];
    return own ? stopStatus(s, own, null, person.tz) : stopStatus(s, person, matchRule(s, person.rules, today), person.tz);
  });
}

function tripLines(person: Person, stops: Stop[], rec: TripRecord | null, today: string): string[] {
  const p = proposals(person, stops, rec, today);
  return stops.map((s, i) => `*${esc(s.place.label)}* · ${dates(s.start, s.end, person.tz)}\n${p[i].emoji} ${esc(p[i].text)}`);
}

// ---------- Trip messages ----------

export function suggestion(person: Person, trip: Trip, changed: boolean, today: string): { text: string; blocks: Block[] } {
  const where = trip.stops.map((s) => s.place.city).join(", ") || "a trip";
  const intro = changed ? `Your trip changed. New status for ${esc(where)}?` : `Status for your trip to ${esc(where)}?`;
  const lines = tripLines(person, trip.stops, null, today);
  return {
    text: intro,
    blocks: [
      section(`${intro}\n${dates(trip.start, trip.end, person.tz)}`),
      ...lines.map((l) => section(l)),
      context(...(trip.evidence.length ? [trip.evidence.map(esc).join(" · ")] : ["Found on your calendar"])),
      actions(
        button("Accept", "trip_accept", trip.key, "primary"),
        button("Always for trips like this", "trip_always", trip.key),
        button("Edit", "trip_edit", trip.key),
        button("Skip", "trip_skip", trip.key),
      ),
    ],
  };
}

export function answered(person: Person, rec: TripRecord, how: string, today: string, undoKey?: string): { text: string; blocks: Block[] } {
  const lines = rec.status === "accepted" ? tripLines(person, rec.stops, rec, today) : [];
  return {
    text: how,
    blocks: [
      section(`${how} · ${dates(rec.start, rec.end, person.tz)}`),
      ...lines.map((l) => section(l)),
      ...(undoKey ? [actions(button("Undo", "trip_undo", undoKey))] : []),
    ],
  };
}

export function applied(person: Person, trip: Trip, rule: Rule, today: string): { text: string; blocks: Block[] } {
  const rec = { stops: trip.stops, wording: {} } as unknown as TripRecord;
  return {
    text: `Applied your rule to the trip to ${trip.stops.map((s) => s.place.city).join(", ")}`,
    blocks: [
      section(`Applied your rule *${esc(ruleName(rule))}* · ${dates(trip.start, trip.end, person.tz)}`),
      ...tripLines(person, trip.stops, rec, today).map((l) => section(l)),
      actions(button("Undo", "trip_undo", trip.key)),
    ],
  };
}

export function offerRule(trip: Trip, stopIndex: number, emoji: string, text: string): { text: string; blocks: Block[] } {
  const place = trip.stops[stopIndex]?.place.city ?? "here";
  const ask = `Keep ${emoji} ${esc(text)} for trips near ${esc(place)}?`;
  const value = JSON.stringify({ k: trip.key, i: stopIndex, e: emoji, t: text });
  return { text: ask, blocks: [section(ask), actions(button("Make a rule", "rule_make", value, "primary"), button("No thanks", "rule_no", trip.key))] };
}

// ---------- Rules ----------

export function filterLabels(r: Rule): string[] {
  const out: string[] = [];
  if (r.near) out.push(`near ${r.near.label} (${Math.round(r.near.radiusKm / 1.609344)} mi)`);
  if (r.hasHotel !== null) out.push(r.hasHotel ? "has a hotel" : "no hotel");
  if (r.hasFlight !== null) out.push(r.hasFlight ? "by air" : "not by air");
  if (r.expires) out.push(`until ${r.expires}`);
  return out.length ? out : ["any trip"];
}

export const ruleName = (r: Rule) => filterLabels(r).join(" · ");

// ---------- Home tab ----------

export interface HomeContext {
  base: string;
  connectUrl: string;
  hookUrl: string | null;
  today: string;
  /** the look back at setup is under way */
  lookBack?: "loading";
}

export function home(person: Person | null, ctx: HomeContext): Block {
  const blocks: Block[] = [header("Status Setter")];
  if (!person?.tokenEnc) {
    blocks.push(
      section("Status Setter suggests a Slack status for each trip on your calendar, and sets it once you accept. It never sets one you have not accepted, and never replaces a status you set yourself."),
      actions(button("Turn on", "connect", "", "primary", { url: ctx.connectUrl })),
      context("Turning on asks Slack to let Status Setter read and set your own status."),
    );
    return { type: "home", blocks };
  }
  if (!person.feedsEnc) {
    blocks.push(section("One step left: give Status Setter your calendar link."), actions(button("Add your calendar", "open_settings", "", "primary")));
    return { type: "home", blocks };
  }

  if (person.problem) blocks.push(section(`:warning: ${esc(person.problem)}`));
  const now = person.lastSet ? `${person.lastSet.emoji} ${esc(person.lastSet.text)}` : "Nothing set by Status Setter";
  const paused = person.pausedUntil ? ` · paused until ${dates(person.pausedUntil, person.pausedUntil + 1, person.tz)}` : "";
  blocks.push(section(`*Now:* ${now}${paused}`, button("Check now", "refresh")));

  if (ctx.lookBack === "loading") {
    blocks.push(divider, section("*Trips found in the past 60 days*"), context("Looking back…"));
  } else if (person.pastTrips) {
    blocks.push(divider, section("*Trips found in the past 60 days*", button("Hide", "past_hide")));
    if (!person.pastTrips.length) blocks.push(context("None found. Status Setter looks for flights (airport codes such as PDX → SFO), hotel or all-day events with a city in the location, and titles such as \"In Boston\" or \"Trip to Denver\"."));
    for (const t of person.pastTrips) blocks.push(section(`${dates(t.start, t.end, person.tz)} · *${esc(t.places)}*`), context(t.evidence.map(esc).join(" · ") || "—"));
  }

  const upcoming = Object.entries(person.trips).sort((a, b) => a[1].start - b[1].start).slice(0, 8);
  blocks.push(divider, section("*Trips*"));
  if (!upcoming.length) blocks.push(context("Nothing in the next 36 hours. Suggestions arrive as a message here."));
  for (const [, r] of upcoming) {
    const label = r.stops.map((s) => s.place.city).join(", ");
    blocks.push(context(`${dates(r.start, r.end, person.tz)} · ${esc(label)} · ${r.status}${r.rule ? " by rule" : ""}`));
  }

  blocks.push(divider, section(`*Rules* · ${person.rules.length}`));
  if (!person.rules.length) blocks.push(context("None yet. Choose \"Always for trips like this\" on a suggestion to make one."));
  for (const r of person.rules) {
    const options = [
      ...(r.near ? [{ text: plain("Remove: near"), value: `${r.id}|near` }] : []),
      ...(r.hasHotel !== null ? [{ text: plain("Remove: hotel"), value: `${r.id}|hotel` }] : []),
      ...(r.hasFlight !== null ? [{ text: plain("Remove: by air"), value: `${r.id}|flight` }] : []),
      { text: plain("Delete rule"), value: `${r.id}|delete` },
    ];
    // An overflow menu needs two options; a rule with no filters gets a Delete button.
    const menu = options.length > 1 ? { type: "overflow", action_id: "rule_menu", options } : button("Delete", "rule_menu", `${r.id}|delete`);
    blocks.push(section(`${r.emoji} ${esc(render(r.text, "{place}"))}\n${filterLabels(r).map((l) => `\`${esc(l)}\``).join(" ")}`, menu));
  }

  blocks.push(divider, section("*Webhook*\nA private URL that sets your status from a script, a phone shortcut or an automation."));
  if (ctx.hookUrl) {
    blocks.push(section(`\`${ctx.hookUrl}\``), context("POST JSON to it: `{\"emoji\": \":house:\", \"text\": \"Working from home\", \"minutes\": 120}`, `{\"preset\": \"name\"}` or `{\"clear\": true}`. Keep it private."));
    blocks.push(actions(button("Replace URL", "hook_new", "", undefined, { confirm: confirm("Replace the webhook URL?", "The old URL stops working at once.", "Replace") })));
    blocks.push(section(`*Presets* · ${person.presets.length}\nSaved statuses the webhook sets by name: \`{\"preset\": \"gym\"}\` sets your \`gym\` preset's emoji, text and time limit.`, button("Add preset", "preset_add")));
    for (const p of person.presets) blocks.push(section(`\`${esc(p.name)}\` ${p.emoji} ${esc(p.text)}${p.minutes ? ` · clears after ${p.minutes} min` : ""}`, button("Delete", "preset_delete", p.name)));
  } else {
    blocks.push(actions(button("Create webhook URL", "hook_new")));
  }

  blocks.push(divider, section(`*Settings*\nHome: ${esc(person.home || "not set")} · Default: ${person.emoji} ${esc(person.text)}\nFlight statuses ${person.flightStatuses ? "on" : "off"} · Places from titles ${person.titlePlaces ? "on" : "off"}`));
  blocks.push(actions(
    button("Edit settings", "open_settings"),
    button("Turn off", "turn_off", "", "danger", { confirm: confirm("Turn off Status Setter?", "This deletes your calendar link, rules and webhook, and clears any status Status Setter set.", "Turn off") }),
  ));
  return { type: "home", blocks: blocks.slice(0, 100) };
}

const confirm = (title: string, text: string, ok: string) => ({ title: plain(title), text: plain(text), confirm: plain(ok), deny: plain("Cancel") });

// ---------- Modals ----------

const input = (block_id: string, label: string, initial: string, opts: Block = {}, optional = true): Block => ({
  type: "input", block_id, optional, label: plain(label),
  element: { type: "plain_text_input", action_id: "v", ...(initial ? { initial_value: initial } : {}), ...opts },
});

/** A searchable emoji menu; its options come from /slack/options. */
const emojiSelect = (block_id: string, label: string, current: string, optional = true): Block => ({
  type: "input", block_id, optional, label: plain(label),
  element: { type: "external_select", action_id: "v", min_query_length: 0, placeholder: plain("Type to search"), ...(current ? { initial_option: option(current) } : {}) },
});

const checkbox = (block_id: string, label: string, options: { label: string; value: string; on: boolean }[]): Block => {
  const opts = options.map((o) => ({ text: plain(o.label), value: o.value }));
  const initial = opts.filter((_, i) => options[i].on);
  return { type: "input", block_id, optional: true, label: plain(label), element: { type: "checkboxes", action_id: "v", options: opts, ...(initial.length ? { initial_options: initial } : {}) } };
};

export function settingsModal(person: Person, homeGuess: string): Block {
  const first = !person.feedsEnc;
  return {
    type: "modal", callback_id: "settings",
    title: plain(first ? "Set up" : "Settings"), submit: plain("Save"), close: plain("Cancel"),
    blocks: [
      input("feed", "Calendar link (ICS)", "", { placeholder: plain(first ? "https://calendar.google.com/calendar/ical/…/basic.ics" : "Leave blank to keep your current link") }, !first),
      context("In Google Calendar: Settings → your calendar → Integrate calendar → Secret address in iCal format. The link is stored encrypted."),
      input("home", "Home city or airport", person.home || homeGuess, { placeholder: plain("Portland, OR or PDX") }, false),
      input("radius", "Home radius (km)", String(person.homeRadiusKm)),
      emojiSelect("emoji", "Default emoji", person.emoji),
      input("text", "Default status ({place} is the city)", person.text, { max_length: 100 }),
      checkbox("flags", "Options", [
        { label: "Show a status while I am flying", value: "flight", on: person.flightStatuses },
        { label: "Read places from titles such as \"In Boston\"", value: "titles", on: person.titlePlaces },
      ]),
    ],
  };
}

export function editModal(person: Person, tripKey: string, rec: TripRecord, today: string): Block {
  const p = proposals(person, rec.stops, rec, today);
  const blocks: Block[] = [];
  rec.stops.slice(0, 4).forEach((s, i) => {
    blocks.push(section(`*${esc(s.place.label)}* · ${dates(s.start, s.end, person.tz)}`));
    blocks.push(emojiSelect(`emoji${i}`, "Emoji", p[i].emoji));
    blocks.push(input(`text${i}`, "Status", p[i].text, { max_length: 100 }, false));
  });
  const s0 = rec.stops[0];
  blocks.push(divider);
  blocks.push(checkbox("similar", "Rule", [{ label: "Use for similar trips (make a rule)", value: "yes", on: false }]));
  blocks.push(checkbox("filters", "Rule applies to trips", [
    ...(s0?.place.lat !== null && s0?.place.lat !== undefined ? [{ label: "Near the same place", value: "near", on: true }] : []),
    ...(rec.stops.some((s) => s.hotel) ? [{ label: "Has a hotel", value: "hotel", on: true }] : []),
    ...(rec.stops.some((s) => s.byAir) ? [{ label: "Arrived by air", value: "flight", on: false }] : []),
  ]));
  blocks.push(input("radius", "Within (miles)", "50"));
  return {
    type: "modal", callback_id: "edit", private_metadata: tripKey,
    title: plain("Edit status"), submit: plain("Accept"), close: plain("Cancel"), blocks,
  };
}

export function presetModal(): Block {
  return {
    type: "modal", callback_id: "preset", title: plain("Webhook preset"), submit: plain("Save"), close: plain("Cancel"),
    blocks: [
      context("The webhook sets this status when it receives `{\"preset\": \"<name>\"}`."),
      input("name", "Name", "", { placeholder: plain("focus") }, false),
      emojiSelect("emoji", "Emoji", ":lock:", false),
      input("text", "Status", "", { max_length: 100 }, false),
      input("minutes", "Clears after (minutes, blank for never)", ""),
    ],
  };
}

export type { Preset };
