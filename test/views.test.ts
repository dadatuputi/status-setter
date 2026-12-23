import { test } from "node:test";
import assert from "node:assert/strict";
import { newPerson } from "../src/core/person.ts";
import { home } from "../src/app/views.ts";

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
