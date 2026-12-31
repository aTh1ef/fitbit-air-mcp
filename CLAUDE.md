# Fitbit Air MCP: handoff notes

Personal MCP server for the owner's own Fitbit Air data. Used from Claude (working) and later ChatGPT (not tested).
Live at https://fitbit-air-mcp-one.vercel.app/mcp. Vercel project deploys from `main`, so **a push to `main` changes the live server: ask the owner first**.
The GitHub repo is public: never commit secrets or health data.

## Layout
- `api/index.ts`: the one Vercel function, routes by path (`vercel.json` rewrites)
- `src/oauth.ts`: stateless OAuth server in front of Google login. Tokens are encrypted JWTs, so there is no database
- `src/health.ts`: Google Health API v4 client (the Fitbit Web API is shut down)
- `src/mcp.ts`: the tools
- `test/server.test.ts`: end-to-end tests with a real MCP client and a fake Google
- Check with `npm install && npm run typecheck && npm test`
- Env vars are in `.env.example`; real values live only in Vercel

## State
- Version 1.2.0 adds awakening times, sleep stage times (`detail`) and personal baselines. 9 read tools and 5 write tools (food and water only). Check `git log origin/main` to see whether it has been pushed and is live.
- Not tested with real data yet: awakening times, out-of-bed times, GPS routes, mindfulness, ChatGPT.
- If the Google app is in Testing status, the login ends every 7 days. Publishing it to "In production" avoids that.

## Rules for writes
- The chat app reads the photo and estimates calories. This server only gets numbers.
- Change or delete only entries whose `dataSource.application.googleWebClientId` is ours.
- Never retry a create: Google assigns the ID, so a retry stores a second copy.
- Google cannot update a custom food, so an edit saves the new version, then deletes the old one. Water uses PATCH.
- Create returns an Operation; the new entry is in `response`.
- `READ_ONLY=true` removes the write tools and the write scope.

## Google API quirks
- Sleep and workouts come without civil times: use the UTC offset.
- `shortAwakenings` are separate from the AWAKE stages and can overlap other stages. `outOfBedSegments` is named in the docs without a shape. There is no documented sleep score field.
- Skin temperature baseline is the string "NaN" for the first nights.
- Steps and distance have 1440 readings a day, mostly zeros.

## Other ideas
Compare two periods, one-day timeline of everything, last sync time, pace and elevation for GPS routes, log weight and workouts, saved regular meals (needs a small database), calories eaten vs burned, weekly review prompt.
