# Handoff: state of Status Setter

Status Setter is an alpha Slack app on Cloudflare Workers. It suggests a travel status from a person's calendar feed and sets it once they accept; each person can also set their status through a private webhook. Version `0.1.0-alpha.1` plus the fixes on `main` is deployed and in use by one team. The first live user has installed it, added a calendar and created a webhook. Trip suggestions, Accept, flight statuses, the emoji menu and limit alerts have only run against the fake Slack in the tests, not live.

Read in this order: [README.md](../README.md) for what it does and how to set it up, [the design spec](superpowers/specs/2026-12-18-status-setter-design.md) for intent and decisions, then this file for what changed since the spec, what is known to be weak, and what is open. [The build plan](superpowers/plans/2026-12-19-status-setter.md) is historical.

## Contents

1. [Code map](#code-map)
2. [How a run works](#how-a-run-works)
3. [Changes since the design spec](#changes-since-the-design-spec)
4. [Decisions and their cost if wrong](#decisions-and-their-cost-if-wrong)
5. [Known weaknesses](#known-weaknesses)
6. [Open work](#open-work)
7. [Operating it](#operating-it)
8. [Rules for contributors](#rules-for-contributors)

## Code map

| Path | What it holds |
|---|---|
| `src/core/ics.ts` | iCalendar parsing and recurrence expansion (ical.js). Per-event errors are collected, not thrown. |
| `src/core/classify.ts` | One event to a flight, a stay or a visit. Places come only from the bundled city and airport tables. |
| `src/core/engine.ts`, `resolve.ts`, `status.ts` | The timeline: smoothing, home detection, same-named cities. Older code that the trip model builds on. |
| `src/core/trips.ts` | Groups the timeline into trips (`Trip`, `Stop`, `Leg`). A trip key is `startDate/endDate/city-slugs`. |
| `src/core/rules.ts`, `wording.ts` | Rules (near a place, has a hotel, arrived by air) and status wording, including the time-zone suffix. |
| `src/core/decide.ts` | The decision for one person at one moment. Pure, no I/O. The order of precedence is at the top of the file. |
| `src/core/person.ts` | The per-person record kept in KV. |
| `src/app/run.ts` | One person's run, `dispatch` (a run in its own invocation through the `SELF` binding), and the onboarding look back. |
| `src/app/handlers.ts` | HTTP: OAuth, Slack events, buttons and forms, the slash command, the emoji menu options, the webhook, internal run endpoints. |
| `src/app/views.ts` | Every Block Kit surface: Home tab, messages, forms. |
| `src/app/emoji.ts` | The searchable emoji menu: bundled standard names plus the workspace's custom emoji. |
| `src/app/alerts.ts` | Limit alerts to the admin, and the six-hourly usage check. |
| `src/app/store.ts` | KV access. Writes only when a record changed. |
| `src/cloudflare/worker.ts` | The Worker entry: `fetch` and the 15-minute cron. |
| `assets/icon.svg`, `icon.png` | The app icon: an Irish setter watching a paper plane. The SVG is the source, traced with `vtracer` from a generated image. Slack takes only PNG, JPG or GIF, so upload the PNG in the app's Basic Information; rebuild it from the SVG with headless Chrome at 1024 px. |
| `src/data/*.ts` | Generated tables. Rebuild with `npm run build:places` and `npm run build:emoji`; never edit by hand. |
| `test/*.test.ts` | Unit tests (`npm test`). `test/e2e/e2e.ts` runs the real Worker under `wrangler dev` against a fake Slack. |

## How a run works

```mermaid
sequenceDiagram
  participant Cron as Cron (every 15 min)
  participant W as Worker
  participant Self as Worker via SELF
  participant KV
  participant Cal as Calendar feed
  participant Slack
  Cron->>W: scheduled
  W->>KV: list p: keys (up to 30 people per tick)
  W->>Self: POST /internal/run/<id> (one invocation each)
  Self->>KV: read record
  Self->>Cal: fetch ICS, 21 days back, 15 ahead
  Self->>KV: read record again (it may have changed meanwhile)
  Self->>Slack: users.profile.get
  Self->>Self: decide() — pure
  Self->>Slack: set or clear status, send messages
  Self->>KV: write only if changed, and only if the record still exists
```

Each person's run is a separate Worker invocation so that it gets its own 10 ms CPU allowance on the free plan. Button and form handlers do the same through `dispatch`, so that Slack's 3-second answer is never held up by a calendar parse. Without the `SELF` binding (in unit tests), `dispatch` runs inline.

KV keys: `p:<user id>` (the person), `h:<sha256 of webhook secret>` (webhook owner), `bot` (encrypted bot token), `admin` (installer's user id), `base` (the Worker's public address, from the last request), `alert:<kind>` (one-day marker so an alert is sent once a day).

## Changes since the design spec

- **Limit alerts.** Added at the maintainer's request: the installer (or `ADMIN_SLACK_ID`) gets a Slack DM, at most one per kind of problem per day. Early warnings at 80% of the free plan need the optional `CF_API_TOKEN` (Account Analytics Read) and `CF_ACCOUNT_ID` secrets.
- **Review fixes.** A whole-branch review before release led to these fixes, each with a test:
  - only places from the bundled tables are used, so LOCATION text can never become a status;
  - runs read 21 days back, so a trip keeps its key to the end;
  - one unreadable event is skipped, not treated as a failed feed;
  - a run re-reads the record after the feed loads and does not recreate a record turned off during the run;
  - people are listed from KV keys, not from a shared list;
  - unsent suggestions are sent again;
  - a cleared flight status stays cleared;
  - our own status put back by another app is recognized as ours again;
  - the time-zone suffix is added once;
  - no empty button values or one-option overflow menus.
- **First minute after turning on.** KV can answer "not found" for about a minute after a record is written. In that minute "Add your calendar" still opens the form, Save asks to try again rather than write a record without the sign-in, and the slash command says to try again shortly.
- **Slash command name.** The spec's `/travel` is now `/setter` (`/status` is a Slack built-in and cannot be used). Help and usage text use the name Slack sends, so the command can be renamed in the Slack app without a code change; `/setter` is only the manifest's default and the fallback when Slack sends no name.
- **Past trips kept.** The trips found in the 60-day look back are stored (dates, city labels, evidence labels; no event text) and stay on the Home tab until the person presses Hide. The spec said they were not stored; they disappeared on the next Home tab refresh.
- **Emoji menus.** Every emoji field is a searchable menu (`external_select` fed by `/slack/options`): about 1,900 standard names from emoji-datasource, plus the workspace's custom emoji through `emoji.list`. Slack has no emoji picker for forms. This needs the `emoji:read` scope and `message_menu_options_url` in the manifest.
- **Presets explained.** The Home tab says what the webhook and presets are for.
- **Storage provisioning.** `wrangler.jsonc` has no KV id; Wrangler or a Workers Build creates the namespace on first deploy and keeps it linked.
- **One workspace per deployment.** The Worker stores one bot token. Another workspace deploys its own copy.

## Decisions and their cost if wrong

Each line: what was decided, why, and what it costs if wrong.

- A trip needs a flight or an overnight stay. A lunch in another city would otherwise be suggested. Cost: day trips by car with only timed events are missed.
- An edit is offered as a rule only when it replaces a status this tool set. A status set before the trip is the person's own. Cost: an edit made before the first status is set is not offered.
- The webhook secret is also stored encrypted, beside its hash, so the Home tab can show the URL again. Cost: a KV leak plus the encryption key reveals webhook URLs, the same exposure as the tokens; the URL is also sent to Slack each time the Home tab is drawn.
- Each trip record keeps its stops and evidence labels (places, dates; no event text), so buttons and rules work without refetching the feed. Cost: larger records.
- Home is guessed from where flights start (a flight with no flight in the three days before it). Cost: one trip to Settings if the guess is wrong.
- Handler tests were written after the handlers. Cost: those tests were never seen failing; the e2e test covers the same paths.
- Webhook limits: 30 calls an hour per isolate in memory, plus the Rate Limiting binding at 5 a minute. Cost: a leaked URL spread over many isolates can exceed 30 an hour.
- The admin is whoever installed the app. Cost: without the optional analytics token, only failures are reported, not approaching limits; the 100,000-request limit cannot be reported from inside a Worker that is no longer running.
- Race handling stops at re-reading the record. A per-person Durable Object would remove the remaining sub-second window. Cost: a button press or webhook call that lands between a run's re-read and its write can be lost.
- A run reads 21 days back. Cost: trips longer than three weeks can still be re-keyed partway through, which sends a false "trip changed" message.

## Known weaknesses

- **CPU.** The free plan allows 10 ms of CPU per invocation. The first day live showed a median of about 0.8 ms and a 99th percentile of about 25 ms, with no errors. The slow invocations are probably the setup look back (a 60-day parse) or a cold first parse. Cloudflare tolerates occasional overruns; frequent ones are killed. Watch for `exceededResources` and the admin alerts. Profile the look back first if this becomes a problem.
- **Untested live.** Suggestion DMs, Accept, Always, Edit, Undo, flight statuses, the emoji menu (needs the updated manifest and a reinstall), and limit alerts have not run against real Slack. The fake Slack in the e2e test does not validate Block Kit.
- **Deferred minor problems** found in review:
  - The Settings form requires Home, though setup treats it as optional.
  - Edit opens nothing for a trip with no filter options. This should be rare now that only known cities are used.
  - Pausing does not clear the status while the feed is failing or a changed trip awaits an answer.
  - An old suggestion message is not updated when its trip is re-keyed.
  - `lastSet.for` stores `leg:` plus the ICS UID in KV; some calendars put confirmation codes in UIDs. Hash it.
  - OAuth failures (a reused code, the app not installed) return a bare 500, not the error page.
  - A Slack failure during a webhook call returns a non-JSON 500.
  - The webhook's emoji check refuses skin-tone codes.
  - A double click on "Always" saves the rule twice.
  - The `how` text and rule names in answered messages are not escaped.
  - Accept, Always, Edit, Undo and Turn off have no unit tests.
  - No `tokens_revoked` or `app_uninstalled` events, so people who revoked access are still run every 15 minutes.
  - `person.tz` is read only at sign-in.
- **Google out-of-office events** have not been checked against a real feed.

## Open work

- Connect Workers Builds to the GitHub repo (dashboard: the Worker, then Settings, Build, Connect; build command `npm ci`, deploy command `npx wrangler deploy`). After the first build, confirm the custom domain and the KV binding are still attached.
- Live-test the paths listed under "Untested live", starting with a trip in the next 36 hours.
- The repository folder on the maintainer's machine is still named `slack-travel-status`; the GitHub repo is `status-setter`.
- Possible later features, not started:
  - several workspaces from one deployment (a token per team, public distribution);
  - a Durable Object per person to close the remaining races;
  - statuses beyond travel.

## Operating it

**Deploy by hand.** `npx wrangler deploy` from the repo root (after `npx wrangler login`). A deploy from the config leaves a custom domain added in the dashboard in place; this was checked.

**Secrets.** Set with `npx wrangler secret put NAME`, never committed and never passed through an assistant: `SLACK_SIGNING_SECRET`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `ENCRYPTION_KEY` (32 random bytes, base64; changing it makes every stored token unreadable). Optional: `ADMIN_SLACK_ID`, `CF_API_TOKEN`, `CF_ACCOUNT_ID`.

**Manifest changes.** When `slack-app-manifest.yaml` changes (a scope, a URL), paste the new manifest into the Slack app's App Manifest page with the real Worker address in place of `WORKER_URL`, then open `<worker>/slack/install` again so the bot token carries the new scopes. The emoji menu change of 2026-12-22 is such a change.

**Custom domain.** Add it in the Cloudflare dashboard (the Worker, then Settings, Domains & Routes), not in `wrangler.jsonc`, so the public repo carries no deployment's domain. Install and use the app at that address: the Worker remembers the address of the last request and uses it for links it sends from the cron.

**Logs.** Workers observability is on. Recent requests and errors can be read in the dashboard or through the API (`POST /accounts/<id>/workers/observability/telemetry/query`, filter `$metadata.service = status-setter`).

**Usage.** GraphQL datasets `workersInvocationsAdaptive` (requests, errors, CPU quantiles) and `kvOperationsAdaptiveGroups` (reads, writes, lists). Per person, each day takes about 192 Worker requests (cron plus the per-person invocation), about 290 KV reads (three per run), one list per tick shared by all, and KV writes only on change. The free plan's 100,000 requests and 100,000 KV reads a day therefore cap one deployment at roughly 300 people before other traffic. Beyond 30 people, each person is run less often than every 15 minutes, because a tick dispatches at most 30.

## Rules for contributors

- No event text in Slack, logs or the repo: titles, descriptions, addresses, confirmation codes, client or case names. Status text is built only from bundled place names and the person's own words.
- No real calendar data in the repo. `.cache/` is ignored; keep private feeds and scratch scripts there. Test feeds use invented events.
- Examples in docs and tests use neutral places and wording.
- The public history starts at `0.1.0-alpha.1`; earlier development history is not published.
- Every behavior change gets a test that fails first. `npm test`, `npx tsc -p .` and `npm run e2e` pass before a push.
