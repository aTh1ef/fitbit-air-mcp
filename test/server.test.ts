import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnsecuredJWT } from "jose";
import app from "../api/index.js";
import { limits, localMidnight } from "../src/health.js";

Object.assign(process.env, {
  GOOGLE_CLIENT_ID: "gid", GOOGLE_CLIENT_SECRET: "gsecret", AUTH_SECRET: "test-secret",
  ALLOWED_EMAIL: "me@gmail.com", TIMEZONE: "Asia/Dubai",
});
const BASE = "https://fit.example.com";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
let email: string, refreshFails: boolean, calls: { url: URL; body: any }[];
let store: Map<string, any>, failOn: (method: string, path: string, body: any, signal: AbortSignal) => Response | void | Promise<Response | void>;
beforeEach(() => { asked = []; email = "me@gmail.com"; refreshFails = false; calls = []; store = new Map(); failOn = () => {}; sleepTimes = true; wornHours = 22; nap = false; brokenFood = false; delete process.env.READ_ONLY; Object.assign(limits, { total: 50_000, attempt: 20_000, write: 3_000, perSecond: 1000 }); });

let asked: URL[] = [], outside: (url: URL) => Response = () => new Response("<html>busy</html>", { status: 503 });
let sleepTimes = true, wornHours = 22, nap = false, brokenFood = false;
const stage = (type: string, from: string, to: string) => ({ type, startTime: `2026-12-26T${from}:00Z`, startUtcOffset: "14400s", endTime: `2026-12-26T${to}:00Z`, endUtcOffset: "14400s" });
const D = (day: number) => ({ year: 2026, month: 12, day });
const at = (day: number, hours: number, minutes = 0) => ({ date: D(day), time: { hours, minutes } });

// Fake Google. Everything else goes to the app itself.
globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.origin === BASE) return app.fetch(req);
  if (url.href === "https://oauth2.googleapis.com/token") {
    const p = new URLSearchParams(await req.text());
    if (p.get("grant_type") === "refresh_token")
      return refreshFails ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json({ access_token: "g-access", expires_in: 3600 });
    assert.equal(p.get("redirect_uri"), `${BASE}/callback`);
    return Response.json({ refresh_token: "g-refresh", id_token: new UnsecuredJWT({ email, email_verified: true }).encode() });
  }
  if (/open-meteo\.com$|openfoodfacts\.org$/.test(url.hostname)) {
    // Public services must learn nothing about the user.
    assert.equal(req.headers.get("authorization"), null);
    asked.push(url);
    return outside(url);
  }
  assert.equal(url.origin, "https://health.googleapis.com");
  assert.equal(req.headers.get("authorization"), "Bearer g-access");
  const body = ["POST", "PATCH"].includes(req.method) ? await req.json() : null;
  calls.push({ url, body });
  const failed = await failOn(req.method, url.pathname, body, req.signal);
  if (failed) return failed;
  const log = /^\/v4\/users\/me\/dataTypes\/((?:nutrition|hydration)-log)\/dataPoints(?:\/([\w-]+))?(:batchDelete)?$/.exec(url.pathname);
  if (log) {
    const [, kind, id, del] = log;
    const name = (x: string) => `users/42/dataTypes/${kind}/dataPoints/${x}`;
    if (del) { for (const n of body.names) assert.ok(store.delete(n), n); return Response.json({ done: true, response: {} }); }
    if (id && !store.has(name(id))) return Response.json({ error: { message: "not found" } }, { status: 404 });
    if (req.method === "GET") return Response.json(store.get(name(id)));
    if (req.method === "PATCH") assert.equal(kind, "hydration-log");
    const n = name(id ?? `e${calls.length}`);
    store.set(n, { name: n, dataSource: { application: { googleWebClientId: "gid" } }, ...body });
    return Response.json({ done: true, response: store.get(n) });
  }
  if (url.pathname.endsWith("/exercise/dataPoints/456:exportExerciseTcx"))
    return new Response("<Trackpoint><Time>2026-12-27T14:00:00Z</Time><Position><LatitudeDegrees>25.2</LatitudeDegrees><LongitudeDegrees>55.3</LongitudeDegrees></Position></Trackpoint>");
  if (url.pathname.endsWith("/exercise/dataPoints/123:exportExerciseTcx")) {
    assert.equal(url.searchParams.get("alt"), "media");
    const pt = (i: number) => `<Trackpoint><Time>t${i}</Time><Position><LatitudeDegrees>25.${i}</LatitudeDegrees><LongitudeDegrees>55.${i}</LongitudeDegrees></Position><AltitudeMeters>${i}</AltitudeMeters><HeartRateBpm xsi:type="x"><Value>14${i}</Value></HeartRateBpm></Trackpoint>`;
    return new Response(`<Track>${[1, 2, 3, 4, 5].map(pt).join("\n")}<Trackpoint><Time>x</Time></Trackpoint></Track>`);
  }
  const [, type, op] = /dataTypes\/([\w-]+)\/dataPoints:(\w+)/.exec(url.pathname)!;
  if (op === "rollUp" && type === "heart-rate" && body.windowSize === "3600s") {
    // The band was worn for the first wornHours hours of 27 Dec, local time.
    const hour = (h: number) => ({ startTime: new Date(Date.parse("2026-12-26T20:00:00Z") + h * 3600e3).toISOString(), heartRate: { beatsPerMinuteAvg: 70 } });
    // Like Google: more than 14 days of hourly windows is refused.
    if (Date.parse(body.range.endTime) - Date.parse(body.range.startTime) > 14 * 864e5) return Response.json({ error: { message: "Invalid argument in request." } }, { status: 400 });
    const inRange = (x: any) => x.startTime >= body.range.startTime && x.startTime < body.range.endTime;
    return Response.json({ rollupDataPoints: [...Array.from({ length: wornHours }, (_, h) => hour(h)), { startTime: "2026-12-27T20:00:00.000Z" }].filter(inRange) });
  }
  if (op === "rollUp" && body.windowSize === "3600s") {
    if (type === "distance") return Response.json({ error: { message: "down" } }, { status: 503 });
    const at = (h: number, v: object) => ({ startTime: `2026-12-27T0${h}:00:00Z`, [type === "steps" ? "steps" : "totalCalories"]: v });
    return Response.json({ rollupDataPoints: type === "steps" ? [at(5, { countSum: "900" }), at(4, { countSum: "100" })] : [at(4, { kcalSum: 80.5 }), at(5, { kcalSum: 120 })] });
  }
  if (op === "rollUp") return Response.json({ rollupDataPoints: [{ startTime: "2026-12-26T20:00:00Z", heartRate: { beatsPerMinuteAvg: 61.234, beatsPerMinuteMin: 55, beatsPerMinuteMax: 70 } }] });
  if (op === "dailyRollUp") {
    const v: any = { steps: { countSum: "8123" }, distance: { millimetersSum: "6200000" }, "total-calories": { kcalSum: 2210.4 }, "active-zone-minutes": { sumInCardioHeartZone: "10", sumInFatBurnHeartZone: "5" } };
    const k: any = { "total-calories": "totalCalories", "active-zone-minutes": "activeZoneMinutes" };
    return Response.json({ rollupDataPoints: [{ civilStartTime: { date: D(27) }, [k[type] ?? type]: v[type] }] });
  }
  if (type === "steps") {
    // A full day, newest first, mostly zeros, in pages.
    const from = Number(url.searchParams.get("pageToken") ?? 0), size = Math.min(1000, Number(url.searchParams.get("pageSize")));
    const all = Array.from({ length: 1440 }, (_, i) => ({ steps: { interval: { startTime: new Date(Date.parse("2026-12-27T19:59:00Z") - i * 60000).toISOString(), startUtcOffset: "14400s" }, count: i === 0 || i === 1439 ? "7" : "0" } }));
    return Response.json({ dataPoints: all.slice(from, from + size), ...(from + size < 1440 && { nextPageToken: String(from + size) }) });
  }
  if (type === "daily-resting-heart-rate") return Response.json({ dataPoints: [{ dailyRestingHeartRate: { date: D(27), beatsPerMinute: "58" } }] });
  if (type === "daily-oxygen-saturation") return Response.json({ error: { message: "no scope" } }, { status: 403 });
  if (type === "daily-sleep-temperature-derivations") return Response.json({ dataPoints: [{ dailySleepTemperatureDerivations: { date: D(27), nightlyTemperatureCelsius: 34, baselineTemperatureCelsius: "NaN" } }] });
  if (type === "sleep") return Response.json({ dataPoints: [...(nap ? [{ sleep: { metadata: { nap: true }, interval: { startTime: "2026-12-27T10:00:00Z", startUtcOffset: "14400s", endTime: "2026-12-27T10:40:00Z", endUtcOffset: "14400s" }, summary: { minutesAsleep: "35" } } }] : []), { sleep: { interval: { startTime: "2026-12-26T18:10:00Z", startUtcOffset: "14400s", endTime: "2026-12-26T22:30:00Z", endUtcOffset: "14400s" }, summary: { minutesAsleep: "400", minutesAwake: "45", minutesToFallAsleep: "12", stagesSummary: [{ type: "DEEP", minutes: "80" }] },
    ...(sleepTimes && {
      stages: [stage("DEEP", "18:10", "20:00"), stage("AWAKE", "20:00", "20:04"), stage("REM", "20:04", "22:30")],
      shortAwakenings: [stage("AWAKE", "19:00", "19:01")], outOfBedSegments: [stage("X", "20:01", "20:03"), {}],
    }) } }] });
  assert.equal(url.pathname.startsWith("/v4beta/"), type === "mindfulness-session");
  if (type === "nutrition-log") return Response.json({ dataPoints: [
    ...["300", "250.5"].map((kcal, i) => ({ nutritionLog: { interval: { civilStartTime: at(27, 13) }, mealType: "LUNCH", foodDisplayName: "Rice", energy: { kcal: Number(kcal) }, totalCarbohydrate: { grams: 40 },
      ...(i && { totalFat: { grams: 5 } }), nutrients: [{ nutrient: "PROTEIN", quantity: { grams: 6 } }, ...(i ? [{ nutrient: "DIETARY_FIBER", quantity: { grams: 2 } }] : [])] } })),
    ...(brokenFood ? [{ nutritionLog: { interval: { startTime: "not a time" }, foodDisplayName: "Odd", energy: { kcal: 10 } } }] : []),
  ] });
  if (type === "hydration-log") return Response.json({ dataPoints: [{ hydrationLog: { interval: { civilStartTime: at(27, 9) }, amountConsumed: { milliliters: 500 } } }] });
  if (type === "mindfulness-session") return Response.json({ dataPoints: [{ mindfulnessSession: { interval: { startTime: "2026-12-27T05:00:00Z", endTime: "2026-12-27T05:10:00Z" }, heartRateSummary: { startBeatsPerMinute: "72", averageBeatsPerMinute: "68", endBeatsPerMinute: "64" } } }] });
  if (type === "exercise") return Response.json({ dataPoints: [{ dataPointName: "users/me/dataTypes/exercise/dataPoints/123", exercise: { exerciseMetadata: { hasGps: true }, displayName: "Running", exerciseType: "RUNNING", activeDuration: "1800s", interval: { civilStartTime: at(27, 18) }, metricsSummary: { distanceMillimeters: 5000000, averageHeartRateBeatsPerMinute: "150" } } }] });
  return Response.json({ dataPoints: [] });
}) as typeof fetch;

const post = (path: string, body: Record<string, string>) =>
  fetch(`${BASE}${path}`, { method: "POST", body: new URLSearchParams(body) });
const register = (uri: string) =>
  fetch(`${BASE}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [uri] }) });

async function login() {
  const verifier = randomBytes(32).toString("base64url");
  const { client_id } = await (await register(CLAUDE)).json() as any;
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CLAUDE, state: "xyz", code_challenge_method: "S256", resource: `${BASE}/mcp`, code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  const google = new URL((await fetch(`${BASE}/authorize?${q}`, { redirect: "manual" })).headers.get("location")!);
  assert.equal(google.origin, "https://accounts.google.com");
  for (const s of ["nutrition", "mindfulness", "location", "sleep"]) assert.ok(google.searchParams.get("scope")!.includes(`googlehealth.${s}.readonly`));
  const cb = await fetch(`${BASE}/callback?${new URLSearchParams({ code: "gcode", state: google.searchParams.get("state")! })}`);
  if (cb.status !== 302) return { status: cb.status } as any;
  const back = new URL(cb.headers.get("location")!);
  assert.equal(back.origin + back.pathname, CLAUDE);
  assert.equal(back.searchParams.get("state"), "xyz");
  const code = back.searchParams.get("code")!;
  const exchange = (v: string) => post("/token", { grant_type: "authorization_code", client_id, code, redirect_uri: CLAUDE, code_verifier: v });
  assert.equal((await exchange("wrong")).status, 400);
  return { status: 200, client_id, code, tokens: await (await exchange(verifier)).json() };
}
const mcp = (bearer?: string) => fetch(`${BASE}/mcp`, { method: "POST", body: "{}", headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });

test("no token gives a 401 that points to the login details", async () => {
  const r = await mcp();
  assert.equal(r.status, 401);
  const url = /resource_metadata="(.+?)"/.exec(r.headers.get("www-authenticate")!)![1];
  const meta = await (await fetch(url)).json() as any;
  assert.equal(meta.resource, `${BASE}/mcp`);
  const as = await (await fetch(`${meta.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json() as any;
  assert.equal(as.issuer, BASE);
});

test("only known redirect addresses can register", async () => {
  for (const ok of [CLAUDE, "https://chatgpt.com/connector/oauth/abc", "https://chatgpt.com/connector_platform_oauth_redirect", "http://localhost:3118/callback"])
    assert.equal((await register(ok)).status, 201, ok);
  for (const bad of ["https://evil.com/cb", "https://claude.ai.evil.com/api/mcp/auth_callback", "https://claude.ai/other", "http://evil.com/", "javascript:alert(1)", "https://chatgpt.com/connector/oauth/../../x"])
    assert.equal((await register(bad)).status, 400, bad);
});

test("another Google account is refused", async () => {
  email = "stranger@gmail.com";
  assert.equal((await login()).status, 403);
});

test("tokens refresh, and cannot stand in for each other", async () => {
  const { tokens, client_id, code } = await login();
  const refresh = () => post("/token", { grant_type: "refresh_token", client_id, refresh_token: tokens.refresh_token });
  assert.ok((await (await refresh()).json() as any).access_token);
  assert.equal((await mcp(tokens.refresh_token)).status, 401);
  assert.equal((await mcp(code)).status, 401);
  refreshFails = true;
  const r = await refresh();
  assert.equal(r.status, 400);
  assert.equal((await r.json() as any).error, "invalid_grant");
  process.env.ALLOWED_EMAIL = "other@gmail.com";
  assert.equal((await mcp(tokens.access_token)).status, 401);
  process.env.ALLOWED_EMAIL = "me@gmail.com";
});

test("a real MCP client can use every tool", async () => {
  const { tokens } = await login();
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } } }));
  assert.equal((await client.listTools()).tools.length, 20);
  const run = async (name: string, args = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { error: r.isError, text: r.content[0].text, get data() { return JSON.parse(r.content[0].text); } };
  };
  const days = { start_date: "2026-12-08", end_date: "2026-12-27" };

  const s = (await run("get_daily_summary", days)).data;
  assert.equal(s.days.length, 1);
  assert.equal(s.days_without_data, 19);
  assert.deepEqual(s.days.at(-1), { date: "2026-12-27", steps: 8123, distance_km: 6.2, calories_kcal: 2210.4, active_zone_minutes: 15, resting_hr_bpm: 58, minutes_asleep: 400, wear_hours: 22 });
  assert.match(s.unavailable.spo2, /403/);
  const cal = calls.filter((c) => c.url.pathname.includes("total-calories"));
  assert.deepEqual(cal.map((c) => [c.body.range.start.date.day, c.body.range.end.date.day]), [[27, 11], [11, 25], [25, 28]]);
  assert.ok(calls.some((c) => c.url.searchParams.get("filter") === 'daily_resting_heart_rate.date >= "2026-11-27" AND daily_resting_heart_rate.date < "2026-12-28"'));

  assert.equal((await run("get_sleep", days)).data.sleep[0].fell_asleep, "2026-12-26 22:10");
  const w = (await run("get_workouts", days)).data.workouts[0];
  assert.deepEqual([w.id, w.has_gps], ["123", true]);
  const gps = (await run("get_workout_route", { workout_id: w.id, max_points: 3 })).data;
  assert.equal(gps.recorded_points, 5);
  assert.deepEqual(gps.route.map((p: any) => [p.lat, p.hr_bpm]), [[25.1, 141], [25.3, 143], [25.5, 145]]);
  assert.equal((await run("get_workout_route", { workout_id: "../steps" })).error, true);
  const food = (await run("get_nutrition", days)).data;
  assert.deepEqual(food.daily_totals, [{ date: "2026-12-27", calories_eaten_kcal: 550.5, carbs_g: 80, protein_g: 12, fat_g: 5, fiber_g: 2, food_entries: 2, partial_totals: ["fat_g", "fiber_g"], water_ml: 500 }]);
  assert.equal(food.foods[1].fiber_g, 2);
  assert.deepEqual((await run("get_mindfulness", days)).data.sessions, [{ start: "2026-12-27 09:00", duration_min: 10, hr_start_bpm: 72, hr_avg_bpm: 68, hr_end_bpm: 64 }]);
  assert.deepEqual([w.duration_min, w.distance_km, w.avg_hr_bpm], [30, 5, 150]);
  assert.deepEqual((await run("get_heart_rate", { date: "2026-12-27" })).data.heart_rate, [{ time: "00:00", avg: 61.23, min: 55, max: 70 }]);
  assert.equal(calls.at(-1)!.body.range.startTime, "2026-12-26T20:00:00.000Z");
  assert.equal((await run("get_raw_data", { data_type: "steps", start_date: "2026-12-27", end_date: "2026-12-27" })).data.data_type, "steps");
  assert.match((await run("get_daily_summary", { start_date: "2026-01-01", end_date: "2026-12-27" })).text, /at most 90 days/);
  assert.equal((await run("get_sleep", { start_date: "2026-02-31" })).error, true);
  assert.ok((await run("get_daily_summary")).data.days);
});

async function connect() {
  const { tokens } = await login();
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } } }));
  const run = async (name: string, args = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { error: !!r.isError, text: r.content[0].text as string, get data() { return JSON.parse(r.content[0].text); } };
  };
  return { client, run };
}
const biryani = { name: "Chicken biryani, 1.5 cups (est.)", calories_kcal: 650, protein_g: 30, carbs_g: 75, fat_g: 24 };
const entries = (kind: string) => [...store.values()].filter((p) => p[kind]).map((p) => p[kind]);

// Yesterday in Dubai (UTC+4, no daylight saving), so log times stay within the last year whenever the tests run.
const yesterday = new Date(Date.now() + 4 * 3600e3 - 864e5).toISOString().slice(0, 10);

test("food is logged, corrected and deleted", async () => {
  const { run } = await connect();
  const r = (await run("log_food", { meal: "lunch", time: `${yesterday} 13:05`, foods: [biryani, { name: "Raita", calories_kcal: 60 }] })).data;
  assert.equal(r.total_kcal, 710);
  assert.equal(r.time, `${yesterday} 13:05`);
  assert.deepEqual(entries("nutritionLog")[0], {
    interval: { startTime: `${yesterday}T09:05:00.000Z`, endTime: `${yesterday}T09:05:01.000Z`, startUtcOffset: "14400s", endUtcOffset: "14400s" },
    foodDisplayName: biryani.name, mealType: "LUNCH", energy: { kcal: 650 },
    totalCarbohydrate: { grams: 75 }, totalFat: { grams: 24 }, nutrients: [{ nutrient: "PROTEIN", quantity: { grams: 30 } }],
  });

  const half = (await run("edit_food_log", { id: r.saved[0].id, calories_kcal: 325, protein_g: 15, carbs_g: 37, fat_g: 12 })).data;
  assert.equal(store.size, 2);
  assert.notEqual(half.updated.id, r.saved[0].id);
  const now = entries("nutritionLog").find((x) => x.foodDisplayName === biryani.name);
  assert.equal(now.energy.kcal, 325);
  assert.equal(now.mealType, "LUNCH");
  assert.equal(now.interval.startTime, `${yesterday}T09:05:00.000Z`);
  assert.equal((await run("edit_food_log", { id: half.updated.id })).error, true);

  const gone = (await run("delete_log", { kind: "food", ids: [half.updated.id, r.saved[1].id] })).data;
  assert.deepEqual(gone.deleted.map((d: any) => d.entry), [biryani.name, "Raita"]);
  assert.equal(store.size, 0);
  assert.match((await run("delete_log", { kind: "food", ids: [half.updated.id] })).text, /not found\. It may already be deleted/);
});

test("water is logged now, corrected and deleted", async () => {
  const { run } = await connect();
  const { saved } = (await run("log_water", { water_ml: 500 })).data;
  const [w] = entries("hydrationLog");
  assert.ok(Date.now() - Date.parse(w.interval.startTime) < 61_000);
  await run("edit_water_log", { id: saved.id, water_ml: 750 });
  assert.deepEqual(entries("hydrationLog"), [{ interval: w.interval, amountConsumed: { milliliters: 750 } }]);
  assert.equal((await run("delete_log", { kind: "water", ids: [saved.id] })).data.deleted[0].entry, "750 ml water");
});

test("bad entries are refused and nothing is saved", async () => {
  const { run } = await connect();
  const log = (over: object, foods: object[] = [biryani]) => run("log_food", { meal: "lunch", foods, ...over });
  for (const [label, r] of Object.entries({
    future: await log({ time: "2099-01-01 10:00" }), ancient: await log({ time: "2001-01-01 10:00" }),
    notADate: await log({ time: "2026-02-31 10:00" }), badMeal: await log({ meal: "brunch" }),
    negative: await log({}, [{ ...biryani, calories_kcal: -5 }]), huge: await log({}, [{ ...biryani, calories_kcal: 90000 }]),
    empty: await log({}, []), blank: await log({}, [{ ...biryani, name: " " }]),
    macros: await log({}, [{ name: "Rice", calories_kcal: 100 }, { ...biryani, calories_kcal: 100 }]),
    flood: await run("log_water", { water_ml: 50000 }), path: await run("delete_log", { kind: "food", ids: ["../x"] }),
  })) assert.equal(r.error, true, label);
  assert.equal(store.size, 0);
});

test("entries from other apps are never changed", async () => {
  const { run } = await connect();
  const mine = (await run("log_food", { meal: "snack", foods: [{ name: "Banana", calories_kcal: 105 }] })).data.saved[0].id;
  const n = "users/42/dataTypes/nutrition-log/dataPoints/other";
  store.set(n, { name: n, dataSource: { application: { packageName: "com.google.fitbit" } }, nutritionLog: { foodDisplayName: "Theirs", energy: { kcal: 1 }, interval: {} } });
  assert.match((await run("delete_log", { kind: "food", ids: [mine, "other"] })).text, /not created here/);
  assert.match((await run("edit_food_log", { id: "other", calories_kcal: 5 })).text, /not created here/);
  assert.equal(store.size, 2);
});

test("half-finished writes are reported, and never retried", async () => {
  const { run } = await connect();
  const down = () => Response.json({ error: { message: "deadline" } }, { status: 504 });
  let posts = 0;
  failOn = (m, _p, b) => { if (m === "POST" && b.nutritionLog && ++posts === 2) return down(); };
  const r = (await run("log_food", { meal: "dinner", foods: [biryani, { name: "Roti", calories_kcal: 120 }, { name: "Dal", calories_kcal: 180 }] })).data;
  assert.equal(r.saved.length, 1);
  // Roti may have been saved before the time-out, so it is not called "not saved".
  assert.deepEqual(r.maybe_saved, ["Roti"]);
  assert.deepEqual(r.not_saved, ["Dal"]);
  assert.match(r.problem, /may or may not/);
  assert.equal(posts, 2);
  posts = 0;
  failOn = (m, _p, b) => { if (m === "POST" && b.nutritionLog && ++posts === 1) return Response.json({ error: { message: "bad" } }, { status: 400 }); };
  assert.equal((await run("log_food", { meal: "dinner", foods: [biryani] })).error, true);
  failOn = (_m, p) => { if (p.endsWith(":batchDelete")) return down(); };
  assert.match((await run("edit_food_log", { id: r.saved[0].id, meal: "lunch" })).data.problem, /may not have been deleted/);
  failOn = (_m, p) => { if (p.endsWith(":batchDelete")) return Response.json({ error: { message: "no" } }, { status: 400 }); };
  assert.match((await run("edit_food_log", { id: r.saved[0].id, meal: "lunch" })).data.problem, /both now count/);
  failOn = (m, _p, b) => { if (m === "POST" && b.hydrationLog) return Response.json({ error: { message: "insufficient scopes" } }, { status: 403 }); };
  assert.match((await run("log_water", { water_ml: 250 })).text, /Reconnect and allow/);
  failOn = (m, _p, b) => { if (m === "POST" && b.hydrationLog) return Response.json({ done: false, name: "operations/1" }); };
  const later = (await run("log_water", { water_ml: 250 })).data;
  assert.equal(later.saved.id, undefined);
  assert.match(later.note, /has not given its id yet/);
});

test("busy reads are asked again, writes never are", async () => {
  const { run } = await connect();
  let tries = 0;
  failOn = (m, p) => { if (p.includes("resting-heart-rate") && ++tries < 3) return Response.json({ error: { message: "slow down" } }, { status: 429 }); };
  const s = (await run("get_daily_summary", { start_date: "2026-12-27", end_date: "2026-12-27" })).data;
  assert.equal(tries, 3);
  assert.equal(s.days[0].resting_hr_bpm, 58);
  let posts = 0;
  failOn = (m, _p, b) => { if (m === "POST" && b.hydrationLog && ++posts) return Response.json({ error: { message: "busy" } }, { status: 503 }); };
  assert.match((await run("log_water", { water_ml: 250 })).text, /may or may not/);
  assert.equal(posts, 1);
});

test("READ_ONLY removes writing", async () => {
  process.env.READ_ONLY = "true";
  const { client, run } = await connect();
  assert.equal((await client.listTools()).tools.length, 15);
  assert.equal((await run("log_water", { water_ml: 250 })).error, true);
  assert.equal(calls.length, 0);
});

test("a full day of steps fits, and hours are local", async () => {
  const { run } = await connect();
  const raw = await run("get_raw_data", { data_type: "steps", start_date: "2026-12-27", end_date: "2026-12-27" });
  assert.deepEqual(raw.data.points, [{ time: "2026-12-27 23:59:00", count: 7 }, { time: "2026-12-27 00:00:00", count: 7 }]);
  assert.equal(raw.data.truncated, false);
  const h = (await run("get_hourly_activity", { date: "2026-12-27" })).data;
  assert.deepEqual(h.hours, [{ hour: "08:00", steps: 100, calories_kcal: 80.5 }, { hour: "09:00", steps: 900, calories_kcal: 120 }]);
  assert.match(h.unavailable.distance, /503/);
});

test("sleep gives the times of awakenings, and says when they are missing", async () => {
  const { run } = await connect();
  const night = { start_date: "2026-12-27", end_date: "2026-12-27" };
  const s = (await run("get_sleep", night)).data.sleep[0];
  assert.deepEqual(s.awakenings, [
    { from: "2026-12-26 23:00", to: "2026-12-26 23:01", minutes: 1, short: true },
    { from: "2026-12-27 00:00", to: "2026-12-27 00:04", minutes: 4 },
  ]);
  assert.deepEqual(s.out_of_bed, [{ from: "2026-12-27 00:01", to: "2026-12-27 00:03", minutes: 2 }]);
  assert.equal(s.minutes_to_fall_asleep, 12);
  assert.equal(s.stages, undefined);
  const d = (await run("get_sleep", { ...night, detail: true })).data.sleep[0];
  assert.deepEqual(d.stages.map((x: any) => [x.stage, x.minutes]), [["deep", 110], ["awake", 4], ["rem", 146]]);
  const long = { start_date: "2026-12-01", end_date: "2026-12-27" };
  assert.equal("awakenings" in (await run("get_sleep", long)).data.sleep[0], false);
  assert.match((await run("get_sleep", { ...long, detail: true })).text, /at most 14 days/);
  sleepTimes = false;
  assert.equal("awakenings" in (await run("get_sleep", night)).data.sleep[0], false);
});

test("the baseline covers the days before the last one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-02-01T08:00:00Z") });
  const { run } = await connect();
  // The only data is on the 27th, so it counts from the 28th on, and never towards its own baseline.
  const own = (await run("get_daily_summary", { start_date: "2026-12-27", end_date: "2026-12-27" })).data;
  assert.deepEqual(own.baseline, { before: "2026-12-27", metrics: {} });
  const next = (await run("get_daily_summary", { start_date: "2026-12-28", end_date: "2026-12-28" })).data;
  assert.deepEqual(next.days, []);
  assert.deepEqual(next.baseline.metrics.resting_hr_bpm, { avg_7d: 58, days_7d: 1, avg_30d: 58, days_30d: 1 });
  const later = (await run("get_daily_summary", { start_date: "2027-01-10", end_date: "2027-01-10" })).data;
  assert.deepEqual(later.baseline.metrics.steps, { avg_30d: 8123, days_30d: 1 });
});

test("local midnight handles daylight saving", () => {
  process.env.TIMEZONE = "Europe/London";
  assert.equal(localMidnight("2026-03-30"), "2026-03-29T23:00:00.000Z");
  assert.equal(localMidnight("2026-03-29"), "2026-03-29T00:00:00.000Z");
  process.env.TIMEZONE = "Asia/Dubai";
});

test("a short day is flagged and kept out of the activity baseline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-02-01T08:00:00Z") });
  const { run } = await connect();
  wornHours = 10;
  const s = (await run("get_daily_summary", { start_date: "2027-01-10", end_date: "2027-01-10" })).data;
  assert.equal(s.baseline.metrics.steps, undefined);
  assert.deepEqual(s.baseline.metrics.resting_hr_bpm, { avg_30d: 58, days_30d: 1 });
  const day = (await run("get_daily_summary", { start_date: "2026-12-27", end_date: "2026-12-27" })).data.days[0];
  assert.deepEqual([day.wear_hours, day.partial_wear], [10, true]);
  // If Google refuses the wear hours, the rest of the summary still comes back.
  failOn = (_m, p, b) => { if (p.includes("heart-rate") && b?.windowSize === "3600s") return Response.json({ error: { message: "no" } }, { status: 400 }); };
  const without = (await run("get_daily_summary", { start_date: "2026-12-27", end_date: "2026-12-27" })).data;
  assert.equal(without.days[0].steps, 8123);
  assert.equal(without.days[0].wear_hours, undefined);
  assert.match(without.unavailable.wear_hours, /400/);
});

test("today is not compared with the baseline", async () => {
  const { run } = await connect();
  const today = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);
  assert.equal((await run("get_daily_summary")).data.baseline.before, yesterday);
  assert.equal((await run("get_daily_summary", { end_date: yesterday })).data.baseline.before, yesterday);
  assert.notEqual(today, yesterday);
});

test("naps are kept apart from the night", async () => {
  const { run } = await connect();
  nap = true;
  const day = (await run("get_daily_summary", { start_date: "2026-12-27", end_date: "2026-12-27" })).data.days[0];
  assert.deepEqual([day.minutes_asleep, day.nap_minutes], [400, 35]);
});

test("odd data does not break a reply", async () => {
  const { run } = await connect();
  brokenFood = true;
  const food = (await run("get_nutrition", { start_date: "2026-12-27", end_date: "2026-12-27" }));
  assert.equal(food.error, false);
  assert.equal(food.data.foods.length, 3);
  assert.equal(food.data.daily_totals[0].calories_eaten_kcal, 550.5);
  const one = (await run("get_workout_route", { workout_id: "456" })).data;
  assert.deepEqual(one.route, [{ time: "2026-12-27 18:00:00", lat: 25.2, lon: 55.3 }]);
});

const day27 = { start_date: "2026-12-27", end_date: "2026-12-27" };
const refuse = () => Response.json({ error: { message: "no" } }, { status: 400 });
/** A request Google never answers: it ends only when the server gives up. */
const hang = (signal: AbortSignal) => new Promise<never>((_, no) => signal.addEventListener("abort", () => no(signal.reason)));

test("a food entry with only a name does not break the food log", async () => {
  const { run } = await connect();
  const entry = (more: object) => ({ nutritionLog: { interval: { civilStartTime: at(27, 13) }, foodDisplayName: "Tea", ...more } });
  let list = [entry({})];
  failOn = (_m, p) => { if (p.endsWith("nutrition-log/dataPoints:reconcile")) return Response.json({ dataPoints: list }); };
  assert.deepEqual((await run("get_nutrition", day27)).data.daily_totals, [{ date: "2026-12-27", food_entries: 1, water_ml: 500 }]);
  list = [entry({}), entry({ energy: { kcal: 90 } })];
  assert.deepEqual((await run("get_nutrition", day27)).data.daily_totals[0].partial_totals, ["calories_eaten_kcal"]);
});

test("a read that hangs still leaves the rest of the answer", async () => {
  const { run } = await connect();
  Object.assign(limits, { total: 900, attempt: 250 });
  failOn = (_m, p, _b, signal) => { if (p.includes("resting-heart-rate")) return hang(signal); };
  const t0 = performance.now();
  const s = (await run("get_daily_summary", day27)).data;
  assert.ok(performance.now() - t0 < 2500);
  assert.equal(s.days[0].steps, 8123);
  assert.ok(s.unavailable.resting_hr);
});

test("running out of time while logging says what was saved, maybe saved and not sent", async () => {
  const { run } = await connect();
  const foods = ["Rice", "Roti", "Dal"].map((name) => ({ name, calories_kcal: 100 }));
  let posts = 0;
  Object.assign(limits, { attempt: 150, write: 100 });
  failOn = (_m, _p, b, signal) => { if (b?.nutritionLog && ++posts === 2) return hang(signal); };
  const cut = (await run("log_food", { meal: "lunch", foods })).data;
  assert.deepEqual([cut.saved.length, cut.maybe_saved, cut.not_saved, posts], [1, ["Roti"], ["Dal"], 2]);
  posts = 0;
  Object.assign(limits, { total: 500, attempt: 20_000, write: 400 });
  failOn = async (_m, _p, b) => { if (b?.nutritionLog && ++posts) await new Promise((r) => setTimeout(r, 200)); };
  const late = (await run("log_food", { meal: "lunch", foods })).data;
  assert.deepEqual([late.saved.length, late.maybe_saved, late.not_saved, posts], [1, undefined, ["Roti", "Dal"], 1]);
});

test("only a total failure of the summary is an error", async () => {
  const { run } = await connect();
  failOn = (_m, p) => (p.includes("/sleep/") ? undefined : refuse());
  const s = await run("get_daily_summary", day27);
  assert.equal(s.error, false);
  assert.equal(s.data.days[0].minutes_asleep, 400);
  failOn = refuse;
  assert.equal((await run("get_daily_summary", day27)).error, true);
});

test("an end date in the future does not put today in the baseline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-27T12:00:00Z") });
  const { run } = await connect();
  const s = (await run("get_daily_summary", { start_date: "2026-12-26", end_date: "2026-12-31" })).data;
  assert.deepEqual(s.baseline, { before: "2026-12-26", metrics: {} });
  assert.equal(s.days[0].so_far, true);
});

test("workouts and mindfulness survive an entry without times", async () => {
  const { run } = await connect();
  failOn = (_m, p) => {
    if (p.includes("/exercise/")) return Response.json({ dataPoints: [{ exercise: { exerciseType: "YOGA" } }] });
    if (p.includes("/mindfulness-session/")) return Response.json({ dataPoints: [{ mindfulnessSession: {} }] });
  };
  assert.equal((await run("get_workouts", day27)).data.workouts[0].type, "YOGA");
  assert.equal((await run("get_mindfulness", day27)).data.sessions.length, 1);
});

test("an edit keeps the old food until the new one is confirmed", async () => {
  const { run } = await connect();
  const id = (await run("log_food", { meal: "lunch", foods: [biryani] })).data.saved[0].id;
  failOn = (m, _p, b) => { if (m === "POST" && b.nutritionLog) return Response.json({ done: false, name: "operations/1" }); };
  const r = (await run("edit_food_log", { id, calories_kcal: 640 })).data;
  assert.match(r.problem, /old one \(.+\) is kept/);
  assert.equal(entries("nutritionLog")[0].energy.kcal, 650);
});

test("no active zone minutes is 0 on a full day and missing on a short one", async () => {
  const { run } = await connect();
  failOn = (_m, p) => { if (p.includes("active-zone-minutes")) return Response.json({}); };
  assert.equal((await run("get_daily_summary", day27)).data.days[0].active_zone_minutes, 0);
  wornHours = 10;
  assert.equal((await run("get_daily_summary", day27)).data.days[0].active_zone_minutes, undefined);
});

test("wear hours still work when the clocks go back", async () => {
  process.env.TIMEZONE = "Europe/London";
  try {
    const { run } = await connect();
    // Every start day, so that some request always contains the 25-hour day.
    for (const end of ["2026-10-26", "2026-10-31", "2026-11-05"])
      assert.equal((await run("get_daily_summary", { start_date: end, end_date: end })).data.unavailable.wear_hours, undefined, end);
  } finally { process.env.TIMEZONE = "Asia/Dubai"; }
});

test("requests keep to Google's rate", async () => {
  const { run } = await connect();
  limits.perSecond = 10;
  calls = [];
  const t0 = performance.now();
  await run("get_daily_summary", day27);
  // The first 10 may go at once, the rest at 10 a second.
  assert.ok(calls.length > 12);
  assert.ok(performance.now() - t0 >= ((calls.length - 11) / 10) * 1000);
});

test("eaten and burned are compared only on full days with food logged", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T08:00:00Z") });
  const { run } = await connect();
  const b = (await run("get_energy_balance", { start_date: "2026-12-26", end_date: "2026-12-31" })).data;
  assert.deepEqual(b.days, [{ date: "2026-12-27", burned_kcal: 2210.4, eaten_kcal: 550.5, food_entries: 2, wear_hours: 22, eaten_minus_burned_kcal: -1659.9 }]);
  assert.deepEqual(b.average_of_complete_days, { days: 1, eaten_kcal: 550.5, burned_kcal: 2210.4, eaten_minus_burned_kcal: -1659.9 });
  wornHours = 10;
  const short = (await run("get_energy_balance", day27)).data;
  assert.equal(short.days[0].partial_wear, true);
  assert.equal(short.average_of_complete_days, null);
  wornHours = 22;
  failOn = (_m, p) => { if (p.includes("nutrition-log")) return Response.json({}); };
  const empty = (await run("get_energy_balance", day27)).data;
  assert.deepEqual([empty.days[0].food_not_logged, empty.days[0].eaten_kcal, empty.average_of_complete_days], [true, undefined, null]);
});

test("two periods are compared by their averages", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T08:00:00Z") });
  const { run } = await connect();
  // Steps: 1000, 2000, 3000 on 24-26 Dec, 5000 on the 27th, 6000 on the 28th, and 50 so far today.
  const steps: Record<number, number> = { 24: 1000, 25: 2000, 26: 3000, 27: 5000, 28: 6000, 29: 50 };
  failOn = (_m, p, b) => {
    if (p.endsWith("/steps/dataPoints:dailyRollUp"))
      return Response.json({ rollupDataPoints: Object.entries(steps).filter(([d]) => +d >= b.range.start.date.day && +d < b.range.end.date.day).map(([d, n]) => ({ civilStartTime: { date: D(+d) }, steps: { countSum: String(n) } })) });
    // Worn all day, every day.
    if (p.endsWith("/heart-rate/dataPoints:rollUp")) return Response.json({ rollupDataPoints: Array.from({ length: (Date.parse(b.range.endTime) - Date.parse(b.range.startTime)) / 36e5 }, (_, h) => ({ startTime: new Date(Date.parse(b.range.startTime) + h * 36e5).toISOString(), heartRate: {} })) });
  };
  const c = (await run("compare_periods", { first: { start_date: "2026-12-24", end_date: "2026-12-26" }, second: { start_date: "2026-12-27", end_date: "2026-12-29" } })).data;
  assert.deepEqual(c.metrics.steps, { first: 2000, first_days: 3, second: 5500, second_days: 2, change: 3500, change_pct: 175, rough: true });
  assert.equal(c.second.today_left_out, true);
  assert.deepEqual([c.metrics.calories_eaten_kcal.first, c.metrics.calories_eaten_kcal.second], [undefined, 550.5]);
  assert.match((await run("compare_periods", { first: day27, second: day27 })).text, /overlap/);
});

const daily = (time: string[], more: object = {}) => Response.json({ daily: { time, weather_code: time.map(() => 0), temperature_2m_max: time.map(() => 31.26), precipitation_sum: time.map(() => 0), ...more } });

test("weather gives each day its own air quality, and survives losing it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-27T08:00:00Z") });
  const { run } = await connect();
  outside = (u) => u.hostname.startsWith("air") ? Response.json({ hourly: { time: ["2026-12-27T00:00", "2026-12-27T01:00", "2026-12-28T00:00"], us_aqi: [100, 120, 60], pm2_5: [40, 50, null], dust: [10, 20, 30] } })
    : daily(["2026-12-27", "2026-12-28"], { precipitation_sum: [0, 7.4] });
  const w = (await run("get_weather")).data;
  assert.equal(w.place, "Dubai, United Arab Emirates");
  assert.deepEqual(w.days[0], { date: "2026-12-27", sky: "clear", high_c: 31.3, rain_mm: 0, air: { us_aqi_max: 120, pm2_5_avg: 45, dust_avg: 15 } });
  assert.deepEqual([w.days[1].sky, w.days[1].forecast, w.days[1].air], ["rain", true, { us_aqi_max: 60, dust_avg: 30 }]);
  assert.match(w.source, /Open-Meteo/);
  // Air quality reaches 4 days ahead, weather 15.
  await run("get_weather", { start_date: "2026-12-29", end_date: "2027-01-05" });
  assert.deepEqual(asked.filter((u) => u.searchParams.get("start_date") === "2026-12-29").map((u) => u.searchParams.get("end_date")).sort(), ["2026-12-31", "2027-01-05"]);
  assert.match((await run("get_weather", { start_date: "2026-01-01", end_date: "2026-01-02" })).text, /90 days back/);
  outside = (u) => u.hostname.startsWith("air") ? new Response("<html>busy</html>", { status: 503 }) : daily(["2026-12-27"]);
  const without = (await run("get_weather")).data;
  assert.equal(without.days[0].high_c, 31.3);
  assert.match(without.unavailable.air_quality, /not available right now/);
});

test("a place name finds the biggest one, or the one in the country given", async () => {
  const { run } = await connect();
  outside = (u) => u.hostname.startsWith("geocoding") ? Response.json(u.searchParams.get("name") === "Kochi" ? { results: [
    { name: "Kochi", country: "Japan", population: 340000, latitude: 33.5, longitude: 133.5 }, { name: "Kochi", admin1: "Kerala", country: "India", population: 677000, latitude: 9.9, longitude: 76.2 }] } : { generationtime_ms: 1 })
    : daily([]);
  const place = async (p: string) => (await run("get_weather", { place: p }));
  assert.equal((await place("Kochi")).data.place, "Kochi, Kerala, India");
  assert.equal((await place("Kochi, Japan")).data.place, "Kochi, Japan");
  assert.match((await place("Nowhere")).text, /No place called/);
});

const product = (name: string, kcal: number, p: number, c: number, f: number, more = {}) =>
  ({ code: "12345678", product_name: name, brands: ["xx:Brand"], nutriments: { "energy-kcal_100g": kcal, proteins_100g: p, carbohydrates_100g: c, fat_100g: f }, ...more });

test("a food name gives the middle of the believable products", async () => {
  const { run } = await connect();
  let hits = [product("Malabar Parotta", 300, 8, 45, 10), product("Parotta", 320, 8, 46, 11.5), product("Kerala parotta", 340, 8, 48, 13),
    product("Parotta", 53500, 8, 46, 11), product("Parotta", 320, 1, 2, 0), product("Parotta", 1, 200, 0, 0), product("Banana", 89, 1, 23, 0), { product_name: "Parotta", nutriments: {} } as any];
  outside = () => Response.json({ hits });
  const r = (await run("lookup_food", { query: "parota", grams: 150 })).data;
  assert.equal(r.products_compared, 3);
  assert.equal(r.typical_per_100.calories_kcal, 320);
  assert.equal(r.for_portion.calories_kcal, 480);
  assert.equal(r.examples[0].brand, "Brand");
  assert.equal(r.warning, undefined);
  hits = [product("Beef masala", 150, 15, 3, 9), product("Beef masala mix", 400, 6, 65, 13), product("Beef masala", 420, 10, 60, 16)];
  assert.match((await run("lookup_food", { query: "beef masala" })).data.warning, /differ a lot/);
  assert.equal((await run("lookup_food", { query: "tomato curry" })).data.found, false);
  // Signs that are search commands there are not passed on.
  await run("lookup_food", { query: 'rice" OR brands:*' });
  assert.equal(asked.at(-1)!.searchParams.get("q"), "rice OR brands");
});

test("a barcode gives that product, or says it is unknown", async () => {
  const { run } = await connect();
  const reply = (p: object) => { outside = () => Response.json({ product: p }); };
  reply(product("Yoghurt", 108, 4, 15.5, 3.4, { serving_quantity: "150", serving_size: "1 cup (150 g)" }));
  const y = (await run("lookup_food", { barcode: "06281007035699", grams: 75 })).data;
  assert.ok(asked[0].pathname.endsWith("/06281007035699"));
  assert.deepEqual([y.serving.calories_kcal, y.for_portion.calories_kcal, y.warning], [162, 81, undefined]);
  reply(product("Odd", 5000, 4, 15, 3));
  assert.match((await run("lookup_food", { barcode: "12345678" })).data.warning, /Do not use/);
  outside = () => Response.json({ status: "failure" }, { status: 404 });
  assert.equal((await run("lookup_food", { barcode: "12345678" })).data.found, false);
  outside = () => new Response("<html>busy</html>", { status: 503 });
  assert.match((await run("lookup_food", { barcode: "12345678" })).text, /not available right now/);
  assert.equal((await run("lookup_food", {})).error, true);
  assert.equal(calls.length, 0);
});

test("a workout gives pace, climb, zones and splits", async () => {
  const { run } = await connect();
  const metrics = { distanceMillimeters: 2_500_000, elevationGainMillimeters: 12_400, averageHeartRateBeatsPerMinute: "110", heartRateZoneDurations: { lightTime: "600s", moderateTime: "900s", vigorousTime: "0s" }, mobilityMetrics: { avgCadenceStepsPerMinute: 105.4 } };
  const split = (mm: number, s: string) => ({ activeDuration: s, metricsSummary: { distanceMillimeters: mm, averageHeartRateBeatsPerMinute: "108" } });
  let type = "WALKING";
  failOn = (_m, p) => { if (p.includes("/exercise/")) return Response.json({ dataPoints: [{ exercise: { exerciseType: type, activeDuration: "1812s", interval: { civilStartTime: at(27, 18) }, metricsSummary: metrics, splits: [split(1_000_000, "725s"), split(1_000_000, "719.6s")] } }] }); };
  const w = (await run("get_workouts", { ...day27, splits: true })).data.workouts[0];
  assert.deepEqual([w.pace_min_per_km, w.speed_kmh, w.elevation_gain_m, w.cadence_steps_per_min], ["12:05", 4.97, 12.4, 105.4]);
  assert.deepEqual(w.hr_zone_minutes, { light: 10, moderate: 15, vigorous: 0 });
  assert.deepEqual(w.splits.map((s: any) => s.pace_min_per_km), ["12:05", "12:00"]);
  assert.equal((await run("get_workouts", day27)).data.workouts[0].splits, undefined);
  type = "BIKING";
  const b = (await run("get_workouts", day27)).data.workouts[0];
  assert.deepEqual([b.pace_min_per_km, b.speed_kmh], [undefined, 4.97]);
  assert.match((await run("get_workouts", { start_date: "2026-12-01", end_date: "2026-12-27", splits: true })).text, /at most 14 days/);
});

test("a day is told in time order, even when part of it is missing", async () => {
  const { run } = await connect();
  nap = true;
  const d = (await run("get_day_timeline", { date: "2026-12-27" })).data;
  assert.deepEqual(d.events.map((e: any) => [e.time, e.event]), [
    ["02:30", "woke up"], ["09:00", "water"], ["09:00", "mindfulness"], ["13:00", "lunch"], ["14:00", "nap started"], ["14:40", "nap ended"], ["18:00", "workout"],
  ]);
  const lunch = d.events.find((e: any) => e.event === "lunch");
  assert.deepEqual([lunch.foods, lunch.calories_kcal], [["Rice", "Rice"], 550.5]);
  assert.deepEqual(d.hours[0], { hour: "08:00", steps: 100, calories_kcal: 80.5, avg_hr_bpm: 70 });
  failOn = (_m, p) => { if (p.includes("/exercise/")) return refuse(); };
  const less = (await run("get_day_timeline", { date: "2026-12-27" })).data;
  assert.match(less.unavailable.workouts, /400/);
  assert.equal(less.events.length, 6);
  failOn = refuse;
  assert.equal((await run("get_day_timeline", { date: "2026-12-27" })).error, true);
  assert.match((await run("get_day_timeline", { date: "2099-01-01" })).text, /future/);
});

test("the weekly review covers complete days and says how much data there is", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T08:00:00Z") });
  const { client, run } = await connect();
  outside = (u) => u.hostname.startsWith("air") ? Response.json({ hourly: { time: [] } }) : daily(["2026-12-27"]);
  const r = (await run("get_weekly_review")).data;
  assert.deepEqual([r.week.start, r.week.end, r.week_before.start, r.week_before.end], ["2026-12-22", "2026-12-28", "2026-12-15", "2026-12-21"]);
  assert.deepEqual(r.coverage, { days_with_data: 1, full_wear_days: 1, days_with_food_logged: 1 });
  assert.deepEqual(r.eaten_vs_burned, { days: 1, eaten_kcal: 550.5, burned_kcal: 2210.4 });
  assert.equal(r.metrics.steps.rough, true);
  assert.equal(r.workouts[0].name, "Running");
  assert.equal(r.weather.days[0].high_c, 31.3);
  outside = () => new Response("busy", { status: 503 });
  const dry = (await run("get_weekly_review")).data;
  assert.equal(dry.coverage.days_with_data, 1);
  assert.match(dry.weather.unavailable, /not available/);
  assert.match((await run("get_weekly_review", { end_date: "2026-12-29" })).text, /not over yet/);
  const prompt = await client.getPrompt({ name: "weekly_review" });
  assert.match((prompt.messages[0].content as any).text, /get_weekly_review/);
});

test("sleep efficiency and cardio fitness are in the daily summary", async () => {
  const { run } = await connect();
  const night = (from: string, to: string, asleep: string, bed: string) => ({ sleep: { interval: { startTime: `2026-12-26T${from}:00Z`, startUtcOffset: "14400s", endTime: `2026-12-26T${to}:00Z`, endUtcOffset: "14400s" }, summary: { minutesAsleep: asleep, minutesInSleepPeriod: bed } } });
  failOn = (_m, p) => {
    if (p.includes("/sleep/")) return Response.json({ dataPoints: [night("22:00", "22:50", "40", "50"), night("20:30", "22:00", "360", "400")] });
    if (p.includes("/daily-vo2-max/")) return Response.json({ dataPoints: [{ dailyVo2Max: { date: D(27), vo2Max: 41.26, cardioFitnessLevel: "GOOD" } }] });
  };
  const d = (await run("get_daily_summary", day27)).data.days[0];
  assert.deepEqual([d.minutes_asleep, d.sleep_efficiency_pct, d.vo2_max, d.cardio_fitness], [400, 90, 41.26, "good"]);
});
