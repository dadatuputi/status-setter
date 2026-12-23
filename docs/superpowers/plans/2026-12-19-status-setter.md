# Status Setter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the single-user travel-status Worker into Status Setter: a per-person, opt-in Slack app that suggests trip statuses from a calendar, learns rules, and accepts webhook calls.

**Architecture:** `src/core` stays host-neutral and pure: detection (existing), trips, rules, wording, and one `decide()` function that maps a person's record, their trips and their current Slack status to Slack actions, messages and an updated record. `src/app` holds the Slack app: KV store, Block Kit views, handlers and the per-person run. `src/cloudflare/worker.ts` only routes, verifies and dispatches (cron fans out one invocation per person through a self service binding).

**Tech Stack:** TypeScript run natively by Node 26 (`node --test`), Cloudflare Workers + KV + Rate Limiting binding, Slack Web API (bot token + per-person user tokens), WebCrypto, ical.js.

**Spec:** `docs/superpowers/specs/2026-12-18-status-setter-design.md`

## Global Constraints

- Free plan: 10 ms CPU per invocation, 50 external subrequests, KV 1,000 writes/day. Write a person's record only when it changed.
- Event titles, descriptions and addresses never reach Slack or KV. Status text holds only a bundled place label or the person's own words.
- Never set a calendar status the person has not accepted (directly or by rule). Never overwrite a status Status Setter did not set.
- Status text ≤ 100 characters; webhook text over 100 is refused with 400.
- Suggest when a trip starts within 36 h or has started. Default wording `:airplane:` "Travel to {place}". Rule radius default 50 mi (80.47 km). Home radius default 60 km.
- Flight statuses: "Flying to {city}", "Flying home"; on by default; never pause notifications.
- Webhook: POST JSON only; wrong secret → 404; ~30 calls/hour/person.
- Every Slack request verified with the signing secret (v0 HMAC, 5-minute window).
- Worker name and package name `status-setter`.

## Review Focus

1. A Slack request with a stale timestamp or a bad signature → 401, no state change. (Task 7 test.)
2. Feed fetch fails mid-trip → status kept, no clear, no new suggestion. (Task 5 test.)
3. Another app's short status ("In a meeting", 30 min) during a trip → left alone, no rule offer, calendar status back after it ends. (Task 5 test.)
4. Webhook status during a trip → calendar does not overwrite it until expiry, and never offers a rule from it. (Task 5 test.)
5. Trip edited after acceptance (dates move) → new suggestion, existing status left until answered. (Task 5 test.)

---

### Task 1: Detection extras (hotel vocabulary, places from titles)

**Files:** Modify `src/core/classify.ts`; Test `test/classify.test.ts`

**Interfaces:**
- Produces: `Stay.hotel: boolean`, `Stay.fromTitle: boolean`; `ClassifyOptions.titlePlaces?: boolean` (default true); `PlanOptions` passes it through `plan(events, config)` via `config.titlePlaces`.

- [ ] Tests: `"Courtyard Sunnyvale" location + all-day → hotel true`; `"In Boston" all-day title, no location → stay in Boston, fromTitle true`; `"OOO - Denver"` → Denver; `"Trip to Narnia"` → ignored (not in city list); `titlePlaces:false` → ignored; a raw "City, ST" fallback with null coordinates from a title is rejected.
- [ ] Implement: `HOTEL` regex (hotel, stay, reservation, inn, suites, resort, airbnb, vrbo, check-in, marriott, courtyard, residence inn, hilton, hyatt, westin) tested on summary+location. Title patterns `^(?:in|travel to|trip to|ooo\s*[-–:]?)\s+(.+)$` and `^(.+?)\s+trip$`; accept only a `findCity` hit with lat ≠ null. Title places apply only to all-day or ≥12 h events.
- [ ] Run `npm test`, commit.

### Task 2: Trips

**Files:** Create `src/core/trips.ts`; Test `test/trips.test.ts`

**Interfaces:**
- Consumes: `plan`, `timeline`, `smooth` from `engine.ts`; `Flight`, `Stay`.
- Produces:
  ```ts
  interface Stop { place: Place; start: number; end: number; hotel: boolean; byAir: boolean; evidence: string[] }
  interface Leg { key: string; from: string | null; to: string; toPlace: Place; dep: number; arr: number; direction: "outbound" | "between" | "home" }
  interface Trip { key: string; start: number; end: number; stops: Stop[]; legs: Leg[]; evidence: string[] }
  function tripsFrom(p: Plan, config: Config, from: number, to: number): Trip[]
  ```
- [ ] Tests: PDX→SFO + Sunnyvale hotel + SFO→PDX = one trip, one stop "Sunnyvale, CA", legs outbound/home, evidence `["Flight PDX→SFO", "Hotel in Sunnyvale", "Flight SFO→PDX"]`; PDX→SFO→JFK→PDX = one trip, two stops, legs outbound/between/home; stays-only trip (no flights) = one trip; key is stable across two calls and changes when a date moves.
- [ ] Implement: walk smoothed spans ("trip" granularity); a trip is a maximal run of flight/place spans, bridging `none` gaps under 36 h. Key = `${startDate}/${endDate}/${stop city slugs joined by +}` in UTC dates.
- [ ] Commit.

### Task 3: Rules and wording

**Files:** Create `src/core/rules.ts`, `src/core/wording.ts`; Test `test/rules.test.ts`

**Interfaces:**
- Produces:
  ```ts
  interface Rule { id: string; near: { label: string; lat: number; lon: number; radiusKm: number } | null; hasHotel: boolean | null; hasFlight: boolean | null; emoji: string; text: string; expires: string | null; created: number }
  function matchRule(stop: Stop, rules: Rule[], today: string): Rule | null   // smallest radius, then newest
  function templatize(text: string, place: Place): string                     // place label or city → {place}
  function ruleFromStop(stop: Stop, emoji: string, text: string, now: number, radiusKm?: number): Rule
  function stopStatus(stop: Stop, s: { emoji: string; text: string }, rule: Rule | null, personTz: string | null): { emoji: string; text: string }
  function legStatus(leg: Leg): { emoji: string; text: string }
  function zoneName(tz: string): string   // "America/New_York" → "Eastern"
  ```
- [ ] Tests: "Travel to San Francisco" templatized then rendered for San Jose → "Travel to San Jose"; "Travel for work" kept; a rule 50 mi from Sunnyvale matches a Cupertino stop, not Boston; smallest radius wins; expired rule ignored; stop in New York for a Pacific person → "… · Eastern"; same zone → no suffix; legStatus home → "Flying home".
- [ ] Commit.

### Task 4: Person record, crypto, Slack client

**Files:** Create `src/core/person.ts`, `src/core/crypto.ts`; Modify `src/core/slack.ts`; Test `test/crypto.test.ts`

**Interfaces:**
- Produces:
  ```ts
  interface LastSet { text: string; emoji: string; expiration: number; source: "calendar" | "webhook"; stopKey: string | null }
  interface TripRecord { status: "suggested" | "accepted" | "skipped"; start: number; end: number; rule: string | null; held: Record<string, "edited" | "cleared">; offered: string[]; messageTs: string | null }
  interface Person { id: string; tokenEnc: string; feedsEnc: string; home: string; homeRadiusKm: number; tz: string | null; emoji: string; text: string; flightStatuses: boolean; titlePlaces: boolean; pausedUntil: number | null; rules: Rule[]; trips: Record<string, TripRecord>; lastSet: LastSet | null; hookHash: string | null; presets: Preset[]; dm: string | null }
  interface Preset { name: string; emoji: string; text: string; minutes: number | null }
  function newPerson(id: string): Person
  encrypt(keyB64: string, plain: string): Promise<string>; decrypt(keyB64, enc): Promise<string>
  sha256Hex(s: string): Promise<string>; randomToken(bytes?: number): string
  verifySlack(secret: string, ts: string, body: string, sig: string, nowSec: number): Promise<boolean>
  slack.api(token, method, body?, fetcher?) ; setApiBase(url)  // for e2e
  ```
- [ ] Tests: encrypt/decrypt round trip, wrong key throws; verifySlack accepts a computed signature, rejects a 6-minute-old timestamp and a changed body.
- [ ] Commit.

### Task 5: decide()

**Files:** Create `src/core/decide.ts`; Test `test/decide.test.ts`

**Interfaces:**
- Consumes: Tasks 2-4.
- Produces:
  ```ts
  type Msg = { kind: "suggest"; trip: Trip; changed: boolean } | { kind: "applied"; trip: Trip; rule: Rule } | { kind: "offerRule"; trip: Trip; stop: Stop; emoji: string; text: string }
  interface Decision { person: Person; slack: { set: { text: string; emoji: string; expiration: number } } | { clear: true } | null; messages: Msg[] }
  function decide(person: Person, trips: Trip[], current: SlackStatus, now: number, feedOk: boolean): Decision
  function desiredFor(person: Person, trip: Trip, now: number): { text; emoji; expiration; stopKey } | null
  ```
- [ ] Tests (each one scenario): suggestion sent 30 h before start, not at 40 h, sent once; accepted trip sets status at start with expiry at stop end; flight in the air → "Flying to San Francisco", off when `flightStatuses` false; rule-matched trip auto-accepted with an `applied` message; skipped trip never sets; manual status left; other app's 30-minute status left, then calendar status resumes after it; long edit during a trip → one `offerRule`, stop held "edited"; person clears status → stop held "cleared", not re-set; webhook `lastSet` active → no calendar change; webhook expired → calendar resumes; paused → calendar status cleared, no suggestions; `feedOk=false` → no clear, no suggestion; accepted trip whose dates move → `suggest` with `changed: true`, status kept; expired rule removed.
- [ ] Commit.

### Task 6: Store, views, per-person run

**Files:** Create `src/app/store.ts`, `src/app/views.ts`, `src/app/run.ts`; Modify `src/core/engine.ts` (drop `runOnce`, `reconcile`, `State`, snooze, dryRun, overrideManualStatus; add `titlePlaces`), `src/node/cli.ts` (preview only), `test/engine.test.ts`

**Interfaces:**
- Produces:
  ```ts
  class Store { constructor(kv: KVNamespace); get(id): Promise<Person|null>; put(p: Person, before: string|null): Promise<boolean> /* skips identical */; del(id); people(): Promise<string[]>; hookUser(hash): Promise<string|null>; setHook(id, oldHash, newHash) }
  interface Env { STATE: KVNamespace; SLACK_BOT_TOKEN: string; SLACK_SIGNING_SECRET: string; SLACK_CLIENT_ID: string; SLACK_CLIENT_SECRET: string; ENCRYPTION_KEY: string; INTERNAL_KEY: string; SLACK_API_BASE?: string; HOOK_LIMIT?: RateLimit; SELF?: Fetcher }
  runPerson(env: Env, id: string, now: number, fetcher?: typeof fetch): Promise<void>
  previewTrips(env, person, now): Promise<Trip[]>  // past 60 days
  views: homeView(person, ctx), setupModal(home), suggestionBlocks(trip, proposals, changed), appliedBlocks(trip, rule), offerRuleBlocks(...), editModal(tripKey, stopIdx, emoji, text, filters)
  ```
- [ ] Engine tests updated to `plan`/`whereNow`/`preview`; run test against a fake KV + fakeFetch: first run sends a DM suggestion, records it, writes once; a second identical run writes nothing.
- [ ] Commit.

### Task 7: Worker, handlers, webhook, e2e

**Files:** Create `src/app/handlers.ts`; Rewrite `src/cloudflare/worker.ts`; Delete `src/cloudflare/ui.ts`; Modify `wrangler.jsonc`, `slack-app-manifest.yaml`, `package.json`, `README.md`; Create `test/e2e/e2e.ts`, `test/e2e/fake-slack.ts`

**Interfaces:** routes `GET /health`, `GET /slack/install` (bot install), `GET /slack/oauth` (callback for both), `POST /slack/events`, `POST /slack/interactive`, `POST /slack/commands`, `POST /hook/:secret`, `POST /internal/run/:id` (header `x-internal-key`); `scheduled` dispatches via `env.SELF` or direct call.
- [ ] Handler tests: bad signature → 401; old timestamp → 401; `/travel pause 3` → pausedUntil set; webhook bad secret 404, text 101 chars 400, preset sets status, clear clears.
- [ ] e2e (`npm run e2e`): start fake Slack + feed server, `wrangler dev --test-scheduled` with `SLACK_API_BASE` pointing at it; walk opt-in → setup modal → cron → suggestion DM → Accept → status set → webhook overrides → cron leaves it → `/travel off` clears and deletes.
- [ ] Commit.

### Task 8: Review

- [ ] One fresh reviewer (opus) reads the whole branch diff against the spec and the Review Focus; fix confirmed findings; commit.
