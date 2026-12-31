# Fitbit Air MCP

An MCP server for your own Fitbit data. It reads your data, and logs food and water. It runs on Vercel and works with Claude, ChatGPT and other MCP clients.

It uses the Google Health API, which replaced the Fitbit Web API in 2026. You sign in with Google, and only the accounts in `ALLOWED_EMAIL` get in. There is no database: tokens are encrypted and held by your chat app.

## Tools

| Tool | Gives you |
| --- | --- |
| `get_daily_summary` | Steps, distance, calories, zone minutes, sleep, resting HR, HRV, SpO2, breathing rate, skin temperature, sleep efficiency, cardio fitness, per day, with your own 7 and 30-day averages |
| `get_sleep` | Bedtime, wake time, stages, time to fall asleep, and when you woke in the night |
| `get_workouts` | Exercise sessions with pace, elevation, heart-rate zones and splits, when Google has them |
| `get_day_timeline` | One day from waking up to falling asleep, in time order |
| `get_weekly_review` | Your last 7 days next to the week before, with the weather. Also a ready-made prompt, `weekly_review` |
| `get_workout_route` | GPS track of one workout |
| `get_nutrition` | Food and water you logged, with daily totals |
| `get_mindfulness` | Meditation and breathing sessions |
| `get_heart_rate` | Heart rate through one day |
| `get_hourly_activity` | Steps, distance and calories per hour |
| `get_raw_data` | Raw readings of one type |
| `get_energy_balance` | Calories eaten and burned per day, and the difference |
| `compare_periods` | Your averages in two periods, with the change |
| `get_weather` | Weather and air quality for any city, default Dubai |
| `lookup_food` | Calories and nutrients by barcode or food name |
| `log_food`, `log_water` | Save a meal or a drink. Send a photo and your chat app estimates the calories |
| `edit_food_log`, `edit_water_log`, `delete_log` | Correct or undo entries logged here |

## Setup

### 1. Deploy to Vercel

Push this folder to a private GitHub repo and import it in Vercel. Leave the framework as "Other". Note your production address, such as `https://fitbit-air-mcp.vercel.app`.

### 2. Set up Google Cloud

Use the same personal Google account that your Fitbit uses. Workspace accounts are not supported.

1. Create a project and enable the [Google Health API](https://console.developers.google.com/apis/library/health.googleapis.com).
2. Set up the consent screen with user type **External**.
3. On [Data Access](https://console.developers.google.com/auth/scopes), add these Google Health read-only scopes: activity and fitness, health metrics and measurements, sleep, nutrition, mindfulness, location (exercise GPS), and nutrition **write-only** for logging. To leave one out, delete it from `src/oauth.ts` too.
4. On [Audience](https://console.developers.google.com/auth/audience), add your email as a test user.
5. In [Credentials](https://console.developers.google.com/apis/credentials), create an OAuth client of type **Web application**. Add this redirect URI, using your own address: `https://YOUR-APP.vercel.app/callback`

In **Testing** status, Google ends the login every 7 days and you have to reconnect. To avoid that, publish the app to **In production** on the Audience page. You will see an "unverified app" warning when you sign in to your own app.

### 3. Add environment variables in Vercel

Add everything in `.env.example`, then redeploy. Create `AUTH_SECRET` with `openssl rand -base64 32`.

### 4. Check it

Open `https://YOUR-APP.vercel.app/.well-known/oauth-authorization-server`. You should see JSON containing your address. If you see a Vercel login page, turn off Deployment Protection for production.

### 5. Connect

Add `https://YOUR-APP.vercel.app/mcp` as a connector:

- **Claude:** Settings > Connectors > Add custom connector. Leave the client ID and secret empty.
- **ChatGPT:** turn on Developer mode in the settings on the web, then add it as a custom app with OAuth. Availability depends on your plan.

Then ask something like "How did I sleep this week compared with my resting heart rate?"

## Good to know

- Calories from a photo are estimates. Large portions and hidden oil are easy to get wrong.
- Only entries this server created can be changed or deleted. To turn logging off, set `READ_ONLY=true` in Vercel, redeploy and reconnect.
- Weather comes from [Open-Meteo](https://open-meteo.com) (CC BY 4.0, non-commercial use) and food facts from [Open Food Facts](https://openfoodfacts.org) (ODbL). Neither needs a key. They receive only a place and dates, a food name or a barcode, never your health data.
- Data is as fresh as the last sync from the Google Health app on your phone.
- To log every client out, change `AUTH_SECRET`. You can also remove access in your Google account.
- Clients other than Claude, ChatGPT and localhost need their redirect address in `EXTRA_REDIRECT_URIS` (comma-separated).
- Your chat app receives the health data it asks for, so its privacy terms apply.

## Development

    npm install
    npm run typecheck
    npm test
