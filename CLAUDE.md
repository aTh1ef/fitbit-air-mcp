# Fitbit Air MCP: handoff notes

Personal MCP server for the owner's own Fitbit Air data. Used from Claude (working) and later ChatGPT (not tested).
Live at https://fitbit-air-mcp-one.vercel.app/mcp. Vercel project deploys from `main`, so **a push to `main` changes the live server: ask the owner first**.
The GitHub repo is public: never commit secrets or health data.

## Layout
- `api/index.ts`: the one Vercel function, routes by path (`vercel.json` rewrites)
- `src/oauth.ts`: stateless OAuth server in front of Google login. Tokens are encrypted JWTs, so there is no database
- `src/health.ts`: Google Health API v4 client (the Fitbit Web API is shut down)
- `src/outside.ts`: weather (Open-Meteo) and food facts (Open Food Facts). No keys, and nothing about the user is sent
- `src/mcp.ts`: the tools
- `test/server.test.ts`: end-to-end tests with a real MCP client and a fake Google
- Check with `npm install && npm run typecheck && npm test`
- On Windows, TypeScript 7 crashes when the folder path is very long. Run the typecheck from a short path (for example a `subst` drive) if it says lib.d.ts does not exist
- Env vars are in `.env.example`; real values live only in Vercel

## State
- Version 1.2.1 makes the server sturdier: rate limiting with retries for reads, partial-wear days, naps kept apart, and clearer answers when a write is unsure. 
- Version 1.3.0 adds `get_energy_balance`, `compare_periods`, `get_weather` and `lookup_food`: 13 read tools and 5 write tools.
- Version 1.4.0 adds `get_day_timeline`, `get_weekly_review` (tool and prompt), pace, elevation, zones and splits for workouts, sleep efficiency and VO2 max: 15 read tools and 5 write tools (food and water only). Check `git log origin/main` to see whether it has been pushed and is live.
- Tested with real data on 2026-12-31 through a local server: every tool except GPS routes and mindfulness. Not tested on Vercel until it is deployed.
- Not tested with real data yet: out-of-bed times, GPS routes, mindfulness, elevation, splits, VO2 max and naps (nothing recorded yet), ChatGPT.
- If the Google app is in Testing status, the login ends every 7 days. Publishing it to "In production" avoids that.

## Rules for writes
- The chat app reads the photo and estimates calories. This server only gets numbers.
- Change or delete only entries whose `dataSource.application.googleWebClientId` is ours.
- Never retry a create: Google assigns the ID, so a retry stores a second copy. Writes go through `callOnce`; only reads go through `call`, which retries on 429 and 5xx.
- When a write times out or gets a 5xx, it may or may not have been saved: report it as `maybe_saved`, never as `not_saved`.
- Google cannot update a custom food, so an edit saves the new version, then deletes the old one. Water uses PATCH.
- Create returns an Operation; the new entry is in `response`.
- `READ_ONLY=true` removes the write tools and the write scope.

## Google API quirks
- Sleep and workouts come without civil times: use the UTC offset.
- `shortAwakenings` are separate from the AWAKE stages and can overlap other stages. `outOfBedSegments` has the same shape as a stage: start and end times with UTC offsets. There is no sleep score field.
- Skin temperature baseline is the string "NaN" for the first nights.
- Steps and distance have 1440 readings a day, mostly zeros. Int64 values come back as strings.
- Limits: 300 requests a minute per user; Google's docs also mention 5 a second (2.5 for unverified apps). `turn()` in health.ts keeps to 5 a second, per server instance.
- Every tool call has a 50 second budget (`withBudget`), because Vercel stops at 60 and loses the answer. A save that cannot start in time is `not_saved`; one cut off midway is `maybe_saved`.
- Heart rate, active minutes and total calories allow 14 days per roll-up request, to the hour. Other types allow 90.
- Active zone minutes already count cardio and peak minutes double, so adding the three zones gives the app's total.
- Steps and distance only exist while the band is worn, so a short day looks inactive. Google fills unworn hours with resting calories (but not before the first use of the band). `wear_hours` counts hours with a heart-rate reading; under 20 is `partial_wear`, and those totals are kept out of baselines.
- `reconcile` has no documented order: sort results yourself.

## Outside services
- Open Food Facts is written by volunteers and has impossible values (53,500 kcal per 100 g). `wrong()` drops them, and names use the median of several products. Its v2 search is often down: use search.openfoodfacts.org for names and v3 for barcodes. It can answer with a web page instead of JSON. Coverage of Almarai products is poor.
- Open-Meteo air quality is hourly only, from a model, and reaches 4 days ahead. Its weather code can say clear on a day with rain.

## Other ideas
The owner does not want USDA. Do not use the Strava API.
Later: move to MCP SDK v2 (v1 gets fixes until at least late January 2027), structured output, last sync time and battery (`pairedDevices`), log weight, saved regular meals (can come from the food log), how two metrics move together, a recovery estimate from the user's own HRV, resting heart rate and sleep, CSV export, hiding the start and end of GPS routes.
