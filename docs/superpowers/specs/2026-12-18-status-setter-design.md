# Status Setter: design

Status Setter keeps each person's Slack status current from two sources. The first is their calendar: it suggests a status for each trip it finds and, once accepted, keeps that status current. The second is a private webhook: anything that can send a web request (a phone shortcut, a home automation, a script) can set the person's status directly. Each person opts in. Suggestions come as Slack direct messages, and a correction can become a rule that applies to similar trips later. It runs as one Cloudflare Worker on the free plan, with all of its screens inside Slack.

The code is organized around sources. Each source produces candidate statuses, and one shared step decides what reaches Slack. Calendar travel and the webhook are the two sources in this version; others can be added later without rework.

This replaces the single-user version in this repository: a password-protected web page, and one token per deployment. The detection engine in `src/core` stays. The ways people opt in, review and correct suggestions are new, and so is the webhook.

## Intent

People at the firm should be able to see each other's working context in Slack: where someone is, and their local time zone. The status should be right with no effort and no required calendar format. A suggestion that is wrong should be easy to fix once and stay fixed.

The status only states where you are and when. For example, a colleague who sees "✈️ Travel to Washington, DC · Eastern" knows to expect replies on Eastern time.

## Goals

- Opt in per person, from inside Slack, by giving a calendar link.
- At onboarding, show the trips that would have been found in the past 60 days, and why each one was found.
- Suggest a status for each upcoming trip with Accept, Edit, Always and Skip.
- Turn a correction into a rule tied to a location: a place plus a radius, with optional filters. Rules are listed, can be deleted, and can expire.
- Never set a calendar status the person has not accepted, either directly or through a rule.
- Give each person a private webhook URL that sets, or clears, their status on request.
- Stay within the Cloudflare Workers free plan for a firm of about 20 people.
- Remain publishable as open source that another organization can deploy.

## Non-goals (this version)

- Detecting non-travel availability from the calendar, such as "in a meeting until 5:30 PM". A person can still set such a status through the webhook.
- Sources other than the calendar and the webhook.
- A team view or `/where #channel`.
- Warnings before an @channel message, in the style of Mattermost.
- Changing a person's Slack time zone setting. No supported API was found for it, so the status text names the time zone instead.
- Calendars other than ICS feeds; there is no Google or Microsoft sign-in.
- Chat platforms other than Slack.

## Anti-goals

These would make the tool a failure even if it worked:

- **Leaking event text.** Event titles, case or client names, confirmation codes and street addresses must never reach Slack. A status holds only a place name from the bundled place list and the person's own words from a rule or an edit.
- **Unaccepted statuses.** Setting a calendar status the person never accepted. A webhook call is the person's own instruction and needs no acceptance.
- **A webhook anyone can call.** The URL is a secret per person. A guessed or leaked URL must not let someone else set the status for long: the person can replace it at once.
- **Overwriting a manual status.** Overwriting a status the person set by hand.
- **Flapping.** Changing the status back and forth on the ground. Holding one place per trip removed this in testing: 125 flips over eight months when every event was followed, 0 when the trip was held as one place.
- **Requiring a calendar format** or a separate travel calendar.
- **Costs beyond the free plan** at the firm's size.

## Constraints

**Cloudflare Workers Free** ([limits](https://developers.cloudflare.com/workers/platform/limits/), [pricing](https://developers.cloudflare.com/workers/platform/pricing/)):

- 100,000 requests a day.
- 10 ms CPU per invocation.
- 50 subrequests per invocation.
- KV: 100,000 reads and 1,000 writes a day.

One detection run on a real calendar measured about 8 to 12 ms of CPU. So each person must be processed in their own invocation, and the cron itself must do little more than dispatch.

**Slack:**

- **Statuses:**
  - A status can be given an expiry but not a start time, so the Worker sets it when the trip starts.
  - Status text is limited to 100 characters.
  - Setting a status needs the person's own user token with `users.profile:write`.
- **App surfaces:**
  - The App Home tab holds at most 100 blocks.
  - Button and modal callbacks must be acknowledged within 3 seconds.
  - Requests from Slack must be verified with the signing secret.

**Calendars:**

- Each person supplies one or more ICS links. A Google "secret address in iCal format" is the tested case.
- The link is a secret and is stored encrypted.
- Many people have no travel calendar. Travel sits on their main calendar among meetings, so detection must reject meetings tightly.

## Approaches considered

1. **Everything inside Slack. Chosen.**
   - One Worker runs a Slack app: OAuth for each person's opt-in, an App Home tab for settings, rules and the onboarding preview, direct messages with buttons for suggestions, and `/travel`.
   - Nobody signs in anywhere else, and it lives where people already are.
   - Costs: more one-time Slack app setup, and layout limited to Block Kit.
2. **A web settings page with "Sign in with Slack", plus the same direct messages.**
   - A richer preview, with corrections made in place.
   - Costs: a second place to visit and a second sign-in. It is no simpler to build, because it still needs Slack OAuth.
3. **Each person deploys their own Worker,** as the current version does.
   - Simplest to run.
   - Every person needs a Cloudflare account and a terminal, so few would opt in.

## How it works

### Installing and opting in

- **One-time setup (an admin).** The admin creates the Slack app from the manifest in the repository, deploys the Worker, and installs the app to the workspace. That installation gives a bot token, used for messages and the App Home tab.
- **Opting in (each person).**
  1. Open the app's Home tab and choose "Turn on".
  2. This runs an OAuth flow for user scopes only: `users.profile:read` and `users.profile:write`.
  3. The person's user token is stored encrypted in KV, using AES-GCM with a key held as a Worker secret.
- **Opting out.** "Turn off", or `/travel off`, deletes the person's token, calendar links, rules, webhook, presets and state, and clears any status Status Setter set.

### Onboarding

In the Home tab, after "Turn on":

1. **Calendar link.** The person pastes an ICS link into a modal. The modal explains where Google keeps the secret link.
2. **Home.** The modal also asks for a home city, prefilled with a guess: the city of the airport the person most often departs from in the past 60 days, else the city nearest their Slack time zone's main city. The person confirms or changes it. Home sets the home radius (60 km by default, adjustable) and, with the Slack time zone, the zone used for calendar times that carry none.
3. **Past 60 days.** The tab lists the trips found in that period. Each line shows the dates and the place, and the evidence as small labels: for example, "Flight PDX→SFO" and "Hotel in Sunnyvale". It never shows an event title. If nothing is found, the tab says so and explains what kinds of events it looks for.
   - **Computing it.** 60 days is about the window a normal run already reads, so it fits one invocation. It runs after the modal is acknowledged, not inside Slack's 3-second window; the tab shows "Looking back…" until it is ready. Nothing from it is stored beyond the guessed home.
4. **Default wording.** The default emoji is ✈️ and the default text is "Travel to {place}". The person can change both.

### What counts as a trip

The engine already in `src/core` does the detection, extended here.

- **Flights.** Airport codes in a title or location, or Depart/Arrive lines in the description, together with words such as flight, flying, airline, itinerary or boarding. Every flight format found in the firm survey is covered by tests.
- **Stays.** All-day or overnight events, 12 hours or longer, whose location gives a city. A hotel vocabulary is added: hotel, stay, reservation, inn, suites, resort, Airbnb, VRBO, check-in, and chains such as Marriott, Courtyard, Residence Inn, Hilton, Hyatt and Westin. A vocabulary word raises confidence, but a city is still required.
- **Places from titles.** Titles such as "In {place}", "{place} Trip", "Travel to {place}", "Trip to {place}" and "OOO - {place}" are read only if {place} is in the bundled city list. The status then shows the list's name for the place, never the title. On by default, with a per-person switch.
- **Rejected as meetings.** An event whose location is a video link, or that has three or more attendees, is never travel.
- **Trips.** A trip runs from leaving home to returning. Each stretch between flights is held as one place, chosen by the rules below. A trip whose evidence is only stays still counts.
- **Place precision.** When a hotel is known, its city wins. Otherwise the arrival airport's city is used: "Sunnyvale" when the hotel is known, else "San Francisco".
- **Time zone.** When the trip's zone differs from the person's Slack time zone (from `users.info`), the zone's short name is appended: "· Eastern".

### Suggestions

- **Unit.** One suggestion per trip. A trip with several stops (Portland to San Francisco to New York and home) lists each stop with its own place and dates, and one Accept covers every stop and the flights between them. Rules are matched per stop, so a rule near Sunnyvale can cover the San Francisco stop while the New York stop keeps the default wording. A stop added or removed later counts as a material change.
- **When.** A suggestion is sent when a trip starts within 36 hours, or has already started without one. Trips further out are not suggested, because the hotel may not be booked yet.
- **The message** shows:
  - the proposed status;
  - the dates;
  - the evidence labels;
  - buttons: **Accept** (this trip only), **Always for trips like this** (creates a rule from the evidence), **Edit**, and **Skip**.
- **Edit** opens a modal with the emoji, the text, and the rule's filters as removable labels. It also has a "Use for similar trips" checkbox, which saves the result as a rule.
- **Applying an accepted trip.** The status is set when the trip starts and expires when it ends.
- **Flight statuses (optional).** A per-person switch, on by default, so a colleague can see why someone is not answering. While a flight is in the air the status says which way it is going and expires at landing:
  - outbound, leaving home: "✈️ Flying to San Francisco";
  - between stops: "✈️ Flying to New York";
  - inbound, returning home: "✈️ Flying home".
  Slack shows the expiry, so the landing time is visible without being in the text. Flight statuses never pause notifications.
- **A trip that changes after acceptance.** If the dates or the place change materially, the person gets a new suggestion. The status already set is left as it is until they answer.
- **A trip matched by a rule** is applied without asking. The person gets a short message naming the rule, with an Undo button.

### Rules

- **Shape.** A rule is a set of filters plus an output (emoji and text).
- **Filters,** kept deliberately few:
  - **Near:** a place and a radius. Default 50 miles, adjustable.
  - **Has a hotel:** yes or no.
  - **Has a flight:** yes or no.
- **Wording is a template.** If the person's text contains the stop's place name, that name is stored as `{place}`, so "Travel to San Francisco" saved as a rule reads "Travel to San Jose" on a later San Jose trip. Text without the place ("Travel for work") is stored as written. The time-zone suffix is always appended when it applies and fits. Rules do not change the in-flight status.
- **Optional expiry date.** On that date the rule is deleted.
- **Management.** The Home tab lists every rule with its filters as labels. Deleting a label widens the rule; deleting the rule removes it.
- **Matching.** When several rules match a trip, the one with the smallest radius wins, and the newest breaks a tie.
- **Example.** A trip with a hotel near Sunnyvale gets 💼 "Travel for work". A different hotel near SFO gets another rule's wording.

### Learning from edits

Each run reads the person's current status and compares it with the last status Status Setter set, from either source, and the last status it saw. The last-seen record is written only when it changes.

- **Statuses from other apps.** A status with a short expiry (under four hours) that Status Setter did not set, such as "In a meeting" from a calendar app or a huddle status, is temporary. Status Setter steps back while it is present and resumes once it is gone. It never offers a rule from one.
- **Detecting an edit.** During a calendar trip, a status that Status Setter did not set, with no expiry or one at least as long as the trip's, is taken as the person's own edit.
- **Offering a rule.** For an edit, Status Setter sends one message: "Keep 💼 Travel for work for trips near Sunnyvale?", with Make a rule and No thanks. A wrong guess costs one dismissed message.
- **Leaving it alone.** The edited status is not touched again during that stop.
- **Cleared by the person.** If the status Status Setter set is cleared before its expiry, it stays cleared for the rest of that stop.
- **Webhook statuses** are Status Setter's own and are never read as edits. See Webhook.

### Webhook

- **The URL.** Each person's Home tab shows a private URL of the form `https://<worker>/hook/<secret>`, with a Copy hint and a **Replace URL** button. Replacing it stops the old URL at once. The secret is long and random; KV stores only its hash, mapped to the person.
- **Calls.** `POST` only, so link previews and prefetchers cannot trigger it. The body is JSON:
  - `{"emoji": ":house:", "text": "Working from home", "minutes": 120}` sets a status. `minutes` or `until` (ISO time) sets the expiry; with neither, the status does not expire.
  - `{"preset": "focus"}` sets a saved preset.
  - `{"clear": true}` clears the status.
- **Presets.** Named emoji, text and default duration, listed and edited in the Home tab. They spare a phone shortcut from carrying the wording.
- **Checks.** Text over 100 characters is refused, not cut. An unknown preset or a malformed body gets a 400 with a plain message. A wrong secret gets a 404, the same as any unknown path.
- **Feedback.** The response says what was set, so a shortcut can show it. No Slack message is sent for a webhook call.
- **Precedence over the calendar.** A webhook status is the person's own instruction. The calendar does not overwrite it until it expires or is cleared, then resumes. Each call records what it set and its expiry, one KV write per call, so the calendar can tell an expired or cleared webhook status from a status the person cleared, and never mistakes a webhook call for an edit. At the rate limit's ceiling that is 720 writes a day for one person; normal use is a handful.
- **Abuse limit.** A per-person limit on calls, for example 30 an hour, so a leaked URL in a loop cannot exhaust the Slack rate limit. The mechanism is left to the builder (see To verify).
- **Examples in the README.** An iPhone Shortcut, a `curl` line, and a Home Assistant `rest_command`.

### `/travel`

- `/travel` shows what Status Setter currently sees: the current or next trip, and its status.
- `/travel refresh` re-reads the calendar now.
- `/travel pause [days]` stops calendar statuses and suggestions until `/travel resume`, or for the given number of days. It clears a calendar status Status Setter has set. The webhook keeps working.
- `/travel off` (see Opting out).

### Scheduling and limits

- **Dispatch.** A cron runs every 15 minutes. It reads the list of opted-in people and dispatches one invocation per person through a service binding to the same Worker. Each person's run then has its own CPU allowance.
- **Write budget.**
  - Writes happen only on change: accepting a suggestion, setting a status, creating a rule, or a trip changing.
  - At 20 people, expected writes are tens a day, well under the 1,000 limit.
  - The per-person "last run" record is kept in memory or written at most hourly, not every 15 minutes.
- **Read budget.** Reads stay under 100,000 a day: 20 people × 96 runs × a few keys.
- **Calendar cache.** Each feed is fetched at most every 15 minutes. `/travel refresh` bypasses this.

### Limit alerts for the admin

Added 2026-12-19. The admin is whoever installed the app (or `ADMIN_SLACK_ID`). They get a Slack DM, at most one per kind of problem per day, when:

- **a run fails on a limit** the Worker can see: over the CPU limit, KV out of writes or reads, too many subrequests, or Slack rate limits;
- **a scheduled run fails** for any other reason;
- **today's usage passes 80%** of a free-plan limit (requests, KV reads, KV writes), or any invocation went over a resource limit. This needs an optional Cloudflare API token with Account Analytics Read (`CF_API_TOKEN`, `CF_ACCOUNT_ID`); it is checked every six hours.

The 100,000-request daily limit cannot be reported from inside the Worker once it is hit, because the Worker no longer runs; the usage check is what warns about it.

### Carried over from the current version

- **Kept as-is, fixed:** following one place per trip (the anti-flap default), the arrival hold after landing, and the metro radius. None is a per-person setting.
- **Per person:** home and home radius (see Onboarding).
- **Dropped:** "override a manual status" (never allowed now), the test mode (suggest-first replaces it), and pausing notifications during flights (it needs the `dnd:write` scope, which opt-in does not request).
- **The Node command-line runner** stays, as a local preview of what the engine finds in a feed. It no longer sets statuses.
- **No migration.** The single-user version was never deployed, so there is no KV data to carry over.

### Data kept per person (KV)

- The user token and the calendar links, encrypted.
- Settings: default emoji and text, flight status on or off, places from titles on or off.
- Rules.
- Per trip: a stable trip key, made from the dates and the place, not from event text. Against each key: suggested, accepted, skipped, or overridden by an edit.
- Home, home radius, and whether calendar statuses are paused.
- The last status set (from either source, with its expiry) and the last status seen, to tell them apart from a manual one.
- The webhook secret's hash, and the presets.

No event text is stored.

## Decisions

- **Scope.** Calendar detection covers travel only. The name is generic so it can grow later.
- **Webhook in this version.** Each person gets a durable webhook on the Worker to set their own status. The design is built around sources, the calendar being one of them.
- **Approach.** Everything inside Slack: option 1 above.
- **Opt-in.** Each person turns it on; it is off for everyone else.
- **Suggest first.** Suggest first, with accept, correct and "always". A correction becomes a rule for similar trips.
- **Rules.** Rules are tied to location and kept simple, perhaps with a radius. They show as removable filter labels, can be deleted, and can expire.
- **Defaults.** A generic airplane status, "Travel to {place}". A flight gives the airport's city, and a hotel's city is more specific.
- **Onboarding.** Onboarding previews past trips and the evidence for each.
- **No calendar format** is required. A dedicated travel calendar is supported but not required.
- **Free tier.** The Cloudflare free tier, with storage in KV.
- **Name.** Status Setter.
- **Limit alerts.** The admin is told in Slack when Worker limits are being hit.

## Calls made in drafting, open to correction

- **36-hour lead time** for suggestions.
- **Rule filters** limited to near, has-a-hotel and has-a-flight.
- **Default radius** of 50 miles.
- **Places from titles** on by default, limited to names in the bundled city list.
- **Flight statuses** on by default, worded outbound / between stops / home.
- **A rule match applies without asking,** with an Undo message.
- **A status the person edits** is left alone for the rest of that trip.
- **Time zone** shown as an appended short name, not a separate field.
- **Webhook status wins over the calendar** until it expires or is cleared.
- **Webhook is POST-only with JSON,** with presets, and sends no Slack message.
- **Webhook rate limit** of about 30 calls an hour per person.
- **Home** asked at onboarding, prefilled from the usual departure airport.
- **Onboarding preview** covers 60 days and is not stored.
- **One suggestion per trip,** listing each stop; rules matched per stop.
- **Rule wording** stores the place as `{place}` when the text names it.
- **Other apps' short statuses** (under four hours) are stepped around, never read as edits.
- **`/travel pause`** affects only the calendar, until resumed or for N days.
- **Engine settings** fixed at today's defaults except home and home radius; three settings dropped.

## To verify during the build

- **Out-of-office and working-location events in a Google ICS feed.** Do they appear, and in what form? Test with a real feed. If they are absent, places from titles covers only ordinary events.
- **Service-binding dispatch on the free plan.** Does a call to the same Worker run as a separate invocation with its own 10 ms CPU limit? If not, use Cloudflare Queues if the free plan offers them, or spread people across cron runs.
- **The free-plan cron trigger count.** Only one is needed.
- **Rate limiting the webhook on the free plan.** Check whether the Workers Rate Limiting binding is available on the free plan. If not, count calls in memory per isolate, accepting that the limit is approximate, rather than spending a KV write per call.
- **Slack time zone.** Confirm that no supported API sets a person's time zone. If one exists, reconsider showing the zone in the text.

## Left to the builder

- Block Kit layout.
- The KV key scheme.
- How the encryption key is managed.
- How a trip key is computed.
- Error messages.
- The test approach for Slack interactions, with a fake Slack that checks request signatures.
- The README and setup guide for another organization.
- Renaming the repository to `status-setter`.
