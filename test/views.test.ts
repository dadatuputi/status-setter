import { test } from "node:test";
import assert from "node:assert/strict";
import { newPerson } from "../src/core/person.ts";
import { home, settingsModal } from "../src/app/views.ts";

test("the Home tab has no empty button values and no overflow menu with a single option", () => {
  const rule = { id: "r1", near: null, hasHotel: null, hasFlight: null, emoji: ":x:", text: "Away", expires: null, created: 1 };
  const p = { ...newPerson("U1"), tokenEnc: "t", feedsEnc: "f", rules: [rule] };
  const view = home(p, { base: "https://w", connectUrl: "https://w/slack/connect", hookUrl: "https://w/hook/x", today: "2026-09-08" });
  const all: any[] = [];
  const walk = (x: any) => { if (x && typeof x === "object") { all.push(x); Object.values(x).forEach(walk); } };
  walk(view);
  assert.equal(all.filter((x) => x.type === "button" && x.value === "").length, 0);
  assert.equal(all.filter((x) => x.type === "overflow" && x.options.length < 2).length, 0);
});

test("past trips stay on the Home tab until hidden, and presets say what they are", () => {
  const p = { ...newPerson("U1"), tokenEnc: "t", feedsEnc: "f", pastTrips: [{ start: 0, end: 864e5, places: "Sunnyvale, CA", evidence: ["Flight PDX→SFO"] }] };
  const json = JSON.stringify(home(p, { base: "https://w", connectUrl: "c", hookUrl: "https://w/hook/x", today: "2026-09-08" }));
  assert.match(json, /past 60 days/);
  assert.match(json, /Sunnyvale, CA/);
  assert.match(json, /"action_id":"past_hide"/);
  assert.match(json, /Presets/);
  assert.match(json, /by name/);
  const select = JSON.stringify(settingsModal(p, ""));
  assert.match(select, /"type":"external_select"/);
});
