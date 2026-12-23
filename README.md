# Status Setter

<img src="assets/icon.svg" width=400px>

> **Alpha.** In use by one small team. Expect rough edges and changes between versions.

Status Setter is a Slack app that keeps each person's Slack status current from two sources:

- **Their calendar.** It finds trips, suggests a status such as `✈️ Travel to Sunnyvale · Pacific`, and sets it only after the person accepts.
- **A private webhook.** Anything that can send a web request (a phone shortcut, Home Assistant, a script) can set the person's status directly.

It runs as one Cloudflare Worker on the free plan. Each person opts in from the app's Home tab in Slack. It is tested with Google Calendar's secret iCal link and Cloudflare Workers. Other ICS feeds (Outlook, iCloud, Fastmail, TripIt) should work, but none has been tested.

## What a person sees

1. **Turn on.** In the app's Home tab, choose Turn on. Slack asks to let Status Setter read and set that person's status, and nothing else.
2. **Calendar link and home.** Paste the calendar's ICS link and give a home city (or leave it blank to have it guessed from where trips start). The Home tab then lists the trips found over the past 60 days, with the evidence for each: `Flight PDX→SFO · Hotel in Sunnyvale`.
3. **Suggestions.** Within 36 hours of a trip, a direct message proposes a status, with four choices:
   - **Accept** this trip;
   - **Always for trips like this**, which also saves a rule;
   - **Edit** the wording, optionally saving a rule;
   - **Skip**.
4. **The status follows the trip.** While flying it reads `Flying to San Francisco`, then `Flying home` on the way back; this can be turned off. On the ground it reads the stop's wording. Each status carries a Slack expiry, so it clears on time even if a run is missed.
5. **Rules.** A rule matches a stop near a place (50 miles by default), optionally only with a hotel or only when arriving by air. Trips that match a rule are applied without asking, with an Undo button. Rules are listed on the Home tab, where a filter or the whole rule can be removed.
6. **`/setter`** shows what Status Setter sees. `/setter refresh` re-reads the calendar now, `/setter pause [days]` and `/setter resume` stop and restart calendar statuses, and `/setter off` deletes everything stored for the person.

## Guarantees

- **No status without acceptance.** A calendar status is set only for a trip the person accepted, directly or by a rule they made.
- **A status set by hand is never replaced.** A short status from another app ("In a meeting", under four hours) is waited out, and the trip's status comes back after it ends. A longer status the person sets during a trip is treated as a correction: that stop is left alone, and Status Setter offers once to make it a rule.
- **Event text never reaches Slack.** Titles, descriptions and addresses are never sent or stored. A status holds a place name from the bundled city list, or the person's own words.
- **A calendar that fails to load never clears a status.** The Home tab shows the error.
- **Secrets are encrypted.** User tokens, calendar links and webhook secrets are stored in KV with AES-GCM under a key held as a Worker secret.

## How it finds trips

Each run reads the feed and sorts events into flights and stays.

- **Flights.** Airport codes in the title (`UA 103 PDX to SFO`, `DCA-PDX`, `from SFO to LAX`), or `Depart:` and `Arrive:` lines in the description.
- **Stays.** All-day events, and timed events of 12 hours or more, whose location names a city. Hotel words (hotel, Marriott, Courtyard, Airbnb and others) mark a stay as a hotel.
- **Places from titles.** All-day titles such as `In Boston`, `Trip to Denver`, `OOO - Austin` count when the place is in the bundled city list. This can be turned off per person.
- **Meetings are ignored.** That covers an event whose location is a video link, and any event with three or more attendees.
- **A trip** runs from leaving home to returning. It needs a flight or an overnight stay; a lunch in another city is not a trip. Each stretch between flights holds one place: the place the person spends most of that stretch at. A hotel in Sunnyvale with daily meetings in Cupertino reads Sunnyvale all week. On one real calendar with daily meetings added, following every event flipped the status 125 times in eight months; holding one place per stretch flipped it 0 times.

## Webhook

Each person creates a private URL on the Home tab. Replacing it stops the old one at once. Only `POST` with JSON is accepted:

```sh
curl -X POST "$HOOK" -H 'content-type: application/json' -d '{"emoji": ":house:", "text": "Working from home", "minutes": 120}'
curl -X POST "$HOOK" -H 'content-type: application/json' -d '{"preset": "focus"}'
curl -X POST "$HOOK" -H 'content-type: application/json' -d '{"clear": true}'
```

- **Expiry.** `minutes`, or `until` as an ISO time. Without either, the status does not expire.
- **Presets.** Named emoji, text and duration, kept on the Home tab.
- **Precedence.** A webhook status wins over the calendar until it expires or is cleared; then the calendar takes over again.
- **Limits.** About 30 calls an hour per person. A wrong URL gets 404, the same as any unknown path.

From an iPhone, make a Shortcut with **Get Contents of URL**: method POST, request body JSON, field `preset` = `focus`. Attach it to an automation such as arriving at a location. From Home Assistant:

```yaml
rest_command:
  status_wfh:
    url: !secret status_setter_hook
    method: POST
    content_type: application/json
    payload: '{"emoji": ":house:", "text": "Working from home", "minutes": 480}'
```

## Setup (once, by an admin)

1. **Deploy the Worker.**
   ```sh
   npm install
   npx wrangler login
   npx wrangler deploy                        # note the workers.dev URL it prints
   ```
2. **Create the Slack app.** In `slack-app-manifest.yaml`, replace `WORKER_URL` with the Worker's host. Then at <https://api.slack.com/apps> choose Create New App, From a manifest, and paste it. Under Basic Information, Display Information, upload [`assets/icon.png`](assets/icon.png) as the app icon; a manifest cannot set it.
3. **Give the Worker its secrets.** Copy the values from the app's Basic Information page:
   ```sh
   npx wrangler secret put SLACK_SIGNING_SECRET
   npx wrangler secret put SLACK_CLIENT_ID
   npx wrangler secret put SLACK_CLIENT_SECRET
   openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY
   ```
   Keep the encryption key stable: changing it makes every stored token unreadable, and everyone has to turn the app on again.
4. **Install to the workspace.** Open `https://<worker>/slack/install` and approve. People can then open Status Setter's Home tab and turn it on.

## Limit alerts

Whoever installs the app gets a direct message from Status Setter when the Worker hits a Cloudflare free-plan limit. That covers a run over the CPU limit, KV out of writes, too many subrequests, and Slack rate limits. There is at most one message per kind of problem per day. Set `ADMIN_SLACK_ID` to send them to someone else.

For a warning before anything fails, add a Cloudflare API token with the **Account Analytics Read** permission, and the account ID. Every six hours, Status Setter compares the day's usage with the free plan's limits and warns at 80%. This is the only way to hear about the 100,000-request daily limit, because once it is hit the Worker does not run at all.

```sh
npx wrangler secret put CF_API_TOKEN
npx wrangler secret put CF_ACCOUNT_ID
```

## Limits

- **Free plan.** The plan allows 10 ms of CPU per invocation. Live, the median invocation used under 1 ms and the slowest about 25 ms (the setup look back is the likely cause); Cloudflare tolerates occasional overruns. The cron runs each person in their own invocation through a binding to the same Worker. It reaches at most 30 people per 15-minute tick, and takes turns beyond that. KV writes happen only when something changes.
- **City lookup uses an offline table** of about 34,000 cities with 15,000 or more people. A town not in the table is not used, so text from an address never reaches a status.
- **Same-named cities** (Portland, Oregon and Portland, Maine) resolve to the one near a flight that lands around the stay's start.
- **A car trip with only short timed events** is not detected.
- **Slack cannot set a person's time zone** through its API, so the status text names the trip's time zone instead.

## Updating the Slack app

When `slack-app-manifest.yaml` changes (a new scope or URL), paste it into the app's App Manifest page at <https://api.slack.com/apps>, with your Worker's address in place of `WORKER_URL`, then open `/slack/install` again so the new scopes take effect.

## Development

Start with [docs/HANDOFF.md](docs/HANDOFF.md): the current state, known weaknesses and open work.


```sh
npm test                 # unit tests, no network
npm run typecheck
npm run e2e              # the real Worker under wrangler dev, against a fake Slack
node src/node/cli.ts preview --config config.json   # trips and statuses a feed would give
node scripts/demo-feed.ts > demo.ics                # an invented feed dated from today
npm run build:places     # rebuild src/data/places.ts from OurAirports and GeoNames
```

To rebuild the place data, first download `airports.csv` from OurAirports and `cities15000.zip` from GeoNames, and unzip them into `.cache/raw`.

## License

MIT. City data © GeoNames, CC BY 4.0; airport data from OurAirports, public domain. See [NOTICE.md](NOTICE.md).
