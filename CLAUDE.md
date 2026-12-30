# Fitbit Air MCP: handoff notes

Personal MCP server for the owner's own Fitbit Air data. Used from Claude (working) and later ChatGPT (not tested).
Live at https://fitbit-air-mcp-one.vercel.app/mcp. Vercel project deploys from `main`, so **a push to `main` changes the live server: ask the owner first**.
The GitHub repo is public: never commit secrets or health data.

## Layout
- `api/index.ts`: the one Vercel function, routes by path (`vercel.json` rewrites)
- `src/oauth.ts`: stateless OAuth server in front of Google login. Tokens are encrypted JWTs, so there is no database
- `src/health.ts`: Google Health API v4 client (the Fitbit Web API is shut down)
- `src/mcp.ts`: the 8 tools
- `test/server.test.ts`: end-to-end tests with a real MCP client and a fake Google
- Check with `npm install && npm run typecheck && npm test`
- Env vars are in `.env.example`; real values live only in Vercel

## State on 30 Dec 2026
- `main` on GitHub (99af826) is what is live.
- Branch `fixes` holds a commit that is **not pushed or deployed**:
  - sleep and workout times were in UTC; now local (Google omits civil times, so use the UTC offset)
  - a sleep ending before 04:00 Dubai time was dated to the wrong day
  - today is marked `so_far`; days without data are counted, not listed
  - skin temperature: Google sends the string "NaN" until a baseline exists
- Tests pass on that branch. It has not run against real data yet.

## Known problems, not fixed
- `get_raw_data` caps at 1000 readings, but steps and distance have 1440 a day, so a full day is cut off. It is also very large and mostly zeros. Plan: hourly totals through `steps/dataPoints:rollUp` with `windowSize: "3600s"`.
- Not tested with real data: GPS routes, food, water, mindfulness, ChatGPT.
- If the Google app is in Testing status, the login ends every 7 days. Publishing it to "In production" avoids that.

## Next feature: log food and water from a photo
The owner sends a photo to Claude or ChatGPT. The chat app recognises the food and estimates calories; this server only receives structured values. No image handling here.

The owner likes the idea but has **not yet approved the exact design**. Proposed:
1. `log_food` (name, meal, kcal, carbs, fat, protein, time), `log_water` (ml, time), plus edit and undo.
2. Tool descriptions tell the AI to ask one question if the portion or cooking is unclear, and to show the estimate and get a yes before saving. Estimates should be labelled as estimates.
3. Mark tools `readOnlyHint: false`. Refuse impossible values and future dates.
4. Undo and edit only for entries this server created, never what the device recorded.
5. `READ_ONLY` env var switches all writes off.
6. Later: saved regular meals (needs a small database), calories eaten vs burned.

API facts from Google's docs and its official Node client. Confirm field details before use:
- New scope: `https://www.googleapis.com/auth/googlehealth.nutrition.writeonly`. Add it to `SCOPES` and on Google's Data Access page, then reconnect.
- Create: `POST /v4/users/me/dataTypes/{nutrition-log|hydration-log}/dataPoints`. Update is PATCH on the data point name. `batchDelete` takes `{ names: [...] }`.
- Create, update and delete return an Operation, not the plain data point.
- `nutritionLog`: `interval`, `foodDisplayName` (for food not in Google's list), `mealType` (BREAKFAST, LUNCH, DINNER, SNACK), `energy.kcal`, `totalCarbohydrate.grams`, `totalFat.grams`, `nutrients[]` such as `{ nutrient: "PROTEIN", quantity: { grams } }`
- `hydrationLog`: `interval`, `amountConsumed.milliliters`
- `interval` needs `startTime`, `endTime`, `startUtcOffset`, `endUtcOffset`; civil times are output only.

## Other ideas
Compare two periods, personal baselines, pace and elevation for GPS routes, log weight and workouts, weekly review prompt.
