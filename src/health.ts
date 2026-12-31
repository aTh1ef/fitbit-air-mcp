// Client for the Google Health API v4, which serves Fitbit data.
// The only writes are food and water, and only to entries this app created.
import { env } from "./oauth.js";

const HOST = "https://health.googleapis.com";

export const TZ = () => process.env.TIMEZONE?.trim() || "Asia/Dubai";

export const DAILY = [
  "daily-resting-heart-rate",
  "daily-heart-rate-variability",
  "daily-oxygen-saturation",
  "daily-respiratory-rate",
  "daily-sleep-temperature-derivations",
  "daily-vo2-max",
] as const;
export const INTERVAL = ["steps", "distance", "floors", "active-minutes", "active-zone-minutes"] as const;
export const SAMPLE = ["heart-rate", "heart-rate-variability", "oxygen-saturation", "weight", "body-fat"] as const;

type Json = Record<string, any>;

export const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ() }).format(new Date());

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);

/** Time zone offset at a moment, in ms. */
function offsetAt(t: number): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: TZ(), hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    }).formatToParts(t).map((x) => [x.type, Number(x.value)]),
  );
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
}

/** A local "YYYY-MM-DD HH:MM" as a UTC time in ms. */
function localToUtc(local: string): number {
  const utc = Date.parse(`${local.replace(" ", "T")}:00Z`);
  return utc - offsetAt(utc - offsetAt(utc));
}

/** Midnight on a local date, as a UTC timestamp. */
export const localMidnight = (date: string) => new Date(localToUtc(`${date} 00:00`)).toISOString();

const isoDate = (d: Json) => `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
const civil = (date: string) => {
  const [year, month, day] = date.split("-").map(Number);
  return { date: { year, month, day } };
};
const num = (v: unknown) =>
  v === undefined || v === null || !Number.isFinite(Number(v)) ? undefined : Math.round(Number(v) * 100) / 100;
const grams = (q?: Json) => num(q?.grams);
const camel = (s: string) => s.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());

async function send(token: string, path: string, body?: Json, method = body ? "POST" : "GET"): Promise<Response> {
  // Mindfulness sessions are only in Google's beta version of the API.
  const version = path.startsWith("mindfulness-session/") ? "v4beta" : "v4";
  const res = await fetch(`${HOST}/${version}/users/me/dataTypes/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Json;
    const hint = res.status === 403 ? " (Reconnect and allow every permission on Google's screen.)" : "";
    throw new Error(`Google Health API ${res.status}: ${data.error?.message ?? res.statusText}${hint}`);
  }
  return res;
}

const call = async (token: string, path: string, body?: Json, method?: string) =>
  (await (await send(token, path, body, method)).json()) as Json;

/** Data points for a date range (end inclusive), merged across devices by Google. */
export async function points(token: string, type: string, start: string, end: string, limit = 1000) {
  const field = type.replaceAll("-", "_");
  const time = type === "sleep" ? "interval.civil_end_time"
    : (DAILY as readonly string[]).includes(type) ? "date"
    : (SAMPLE as readonly string[]).includes(type) ? "sample_time.civil_time"
    : "interval.civil_start_time";
  const filter = `${field}.${time} >= "${start}" AND ${field}.${time} < "${addDays(end, 1)}"`;
  const pageSize = type === "sleep" || type === "exercise" ? 25 : Math.min(limit, 5000);
  const out: Json[] = [];
  let pageToken = "";
  do {
    const q = new URLSearchParams({ filter, pageSize: String(pageSize), ...(pageToken && { pageToken }) });
    const r = await call(token, `${type}/dataPoints:reconcile?${q}`);
    for (const p of r.dataPoints ?? []) out.push({ ...(p.dataPointName && { id: p.dataPointName.split("/").pop() }), ...(p[camel(type)] ?? p) });
    pageToken = r.nextPageToken ?? "";
  } while (pageToken && out.length < limit);
  return { points: out.slice(0, limit), truncated: out.length > limit || !!pageToken };
}

async function dailyTotals(token: string, type: string, start: string, end: string): Promise<Json[]> {
  // Google allows 14 days per request for calories and 90 for the rest.
  const max = type === "total-calories" ? 14 : 90;
  const stop = addDays(end, 1);
  const out: Json[] = [];
  for (let from = start; from < stop; from = addDays(from, max)) {
    const to = addDays(from, max) < stop ? addDays(from, max) : stop;
    const r = await call(token, `${type}/dataPoints:dailyRollUp`, { range: { start: civil(from), end: civil(to) }, windowSizeDays: 1 });
    out.push(...(r.rollupDataPoints ?? []));
  }
  return out;
}

/** The user's own normal: averages over the 7 and 30 days before a date, with how many days had data. */
function baseline(days: Record<string, Json>, before: string) {
  const out: Record<string, Json> = {};
  for (const n of [7, 30]) {
    const window = Array.from({ length: n }, (_, i) => days[addDays(before, -1 - i)] ?? {});
    for (const key of new Set(window.flatMap(Object.keys))) {
      const values = window.map((d) => d[key]).filter((v) => typeof v === "number");
      if (values.length)
        Object.assign((out[key] ??= {}), { [`avg_${n}d`]: num(values.reduce((a, b) => a + b, 0) / values.length), [`days_${n}d`]: values.length });
    }
  }
  return { before, metrics: out };
}

export async function dailySummary(token: string, firstDay: string, end: string) {
  // Read far enough back for the baseline, even when fewer days were asked for.
  const start = addDays(end, -30) < firstDay ? addDays(end, -30) : firstDay;
  const days: Record<string, Json> = {};
  for (let d = start; d <= end; d = addDays(d, 1)) days[d] = { date: d };
  const unavailable: Record<string, string> = {};
  const put = (date: string, values: Json) => days[date] && Object.assign(days[date], values);

  const total = async (type: string, pick: (v: Json) => Json) => {
    for (const r of await dailyTotals(token, type, start, end)) {
      const v = r[camel(type)];
      if (v) put(isoDate(r.civilStartTime.date), pick(v));
    }
  };
  const daily = async (type: string, pick: (v: Json) => Json) => {
    for (const v of (await points(token, type, start, end)).points) put(isoDate(v.date), pick(v));
  };
  const jobs: Record<string, Promise<void>> = {
    steps: total("steps", (v) => ({ steps: num(v.countSum) })),
    distance: total("distance", (v) => ({ distance_km: num(Number(v.millimetersSum ?? 0) / 1e6) })),
    calories: total("total-calories", (v) => ({ calories_kcal: num(v.kcalSum) })),
    active_zone_minutes: total("active-zone-minutes", (v) => ({
      active_zone_minutes: ["FatBurn", "Cardio", "Peak"].reduce((s, z) => s + Number(v[`sumIn${z}HeartZone`] ?? 0), 0),
    })),
    resting_hr: daily("daily-resting-heart-rate", (v) => ({ resting_hr_bpm: num(v.beatsPerMinute) })),
    hrv: daily("daily-heart-rate-variability", (v) => ({ hrv_rmssd_ms: num(v.averageHeartRateVariabilityMilliseconds) })),
    spo2: daily("daily-oxygen-saturation", (v) => ({ spo2_avg_pct: num(v.averagePercentage) })),
    breathing_rate: daily("daily-respiratory-rate", (v) => ({ breaths_per_min: num(v.breathsPerMinute) })),
    skin_temperature: daily("daily-sleep-temperature-derivations", (v) => ({
      skin_temp_vs_baseline_c:
        num(v.nightlyTemperatureCelsius - v.baselineTemperatureCelsius),
    })),
    sleep: sleep(token, start, end).then((s) => {
      for (const x of s) {
        const day = days[x.date];
        if (day && x.minutes_asleep !== undefined) day.minutes_asleep = (day.minutes_asleep ?? 0) + x.minutes_asleep;
      }
    }),
  };
  const names = Object.keys(jobs);
  const results = await Promise.allSettled(Object.values(jobs));
  results.forEach((r, i) => {
    if (r.status === "rejected") unavailable[names[i]] = String(r.reason?.message ?? r.reason);
  });
  if (Object.keys(unavailable).length === names.length) throw new Error(Object.values(unavailable)[0]);
  const all = Object.values(days).filter((d) => d.date >= firstDay);
  const recorded = all.filter((d) => Object.keys(d).length > 1);
  if (days[today()] && Object.keys(days[today()]).length > 1) days[today()].so_far = true;
  return { days: recorded, days_without_data: all.length - recorded.length, baseline: baseline(days, end), ...(Object.keys(unavailable).length && { unavailable }) };
}

const clock = (c?: Json) =>
  c?.date && `${isoDate(c.date)} ${String(c.time?.hours ?? 0).padStart(2, "0")}:${String(c.time?.minutes ?? 0).padStart(2, "0")}`;

/** Local time of a session's start or end. Google often leaves out the civil time, so use the UTC offset. */
function local(interval: Json, edge: "start" | "end"): string {
  const given = clock(interval[edge === "start" ? "civilStartTime" : "civilEndTime"]);
  if (given) return given;
  const t = Date.parse(interval[`${edge}Time`]);
  const offset = parseInt(interval[`${edge}UtcOffset`], 10);
  if (!Number.isNaN(offset)) return new Date(t + offset * 1000).toISOString().slice(0, 16).replace("T", " ");
  return new Intl.DateTimeFormat("sv-SE", { timeZone: TZ(), dateStyle: "short", timeStyle: "short" }).format(t);
}

const span = (x: Json) => ({
  from: local(x, "start"),
  to: local(x, "end"),
  minutes: num((Date.parse(x.endTime) - Date.parse(x.startTime)) / 60_000),
});

/** When the user was awake in the night. Undefined if Google sent no stage times, which is not the same as none. */
function awakenings(s: Json) {
  if (!s.stages && !s.shortAwakenings) return undefined;
  return [
    ...(s.stages ?? []).filter((x: Json) => x.type === "AWAKE").map(span),
    ...(s.shortAwakenings ?? []).map((x: Json) => ({ ...span(x), short: true })),
  ].sort((a, b) => a.from.localeCompare(b.from));
}

/** Times are "none" for only the totals, "awake" to add awakenings, and "all" to add every stage too. */
export async function sleep(token: string, start: string, end: string, times: "none" | "awake" | "all" = "none") {
  const { points: list } = await points(token, "sleep", start, end);
  return list.map((s) => ({
    date: local(s.interval, "end").slice(0, 10),
    fell_asleep: local(s.interval, "start"),
    woke_up: local(s.interval, "end"),
    nap: s.metadata?.nap ?? false,
    minutes_asleep: num(s.summary?.minutesAsleep),
    minutes_awake: num(s.summary?.minutesAwake),
    minutes_to_fall_asleep: num(s.summary?.minutesToFallAsleep),
    minutes_after_wake_up: num(s.summary?.minutesAfterWakeUp),
    stage_minutes: Object.fromEntries((s.summary?.stagesSummary ?? []).map((x: Json) => [String(x.type).toLowerCase(), num(x.minutes)])),
    ...(times !== "none" && {
      awakenings: awakenings(s),
      // Google names this field but does not document its shape, so skip anything without times.
      out_of_bed: s.outOfBedSegments?.filter((x: Json) => x.startTime && x.endTime).map(span),
    }),
    ...(times === "all" && { stages: s.stages?.map((x: Json) => ({ stage: String(x.type).toLowerCase(), ...span(x) })) }),
  }));
}

export async function workouts(token: string, start: string, end: string) {
  const { points: list } = await points(token, "exercise", start, end);
  return list.map((e) => {
    const m = e.metricsSummary ?? {};
    const seconds = e.activeDuration ? parseFloat(e.activeDuration) : (Date.parse(e.interval.endTime) - Date.parse(e.interval.startTime)) / 1000;
    return {
      id: e.id,
      has_gps: e.exerciseMetadata?.hasGps ?? false,
      name: e.displayName ?? e.exerciseType,
      type: e.exerciseType,
      start: local(e.interval, "start"),
      duration_min: num(seconds / 60),
      distance_km: m.distanceMillimeters === undefined ? undefined : num(m.distanceMillimeters / 1e6),
      calories_kcal: num(m.caloriesKcal),
      avg_hr_bpm: num(m.averageHeartRateBeatsPerMinute),
      active_zone_minutes: num(m.activeZoneMinutes),
      steps: num(m.steps),
    };
  });
}

export async function heartRate(token: string, date: string, minutes: number) {
  const local = new Intl.DateTimeFormat("en-GB", { timeZone: TZ(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const r = await call(token, "heart-rate/dataPoints:rollUp", {
    range: { startTime: localMidnight(date), endTime: localMidnight(addDays(date, 1)) },
    windowSize: `${minutes * 60}s`,
  });
  return (r.rollupDataPoints ?? [])
    .filter((p: Json) => p.heartRate)
    .map((p: Json) => ({
      time: local.format(new Date(p.startTime)),
      avg: num(p.heartRate.beatsPerMinuteAvg),
      min: num(p.heartRate.beatsPerMinuteMin),
      max: num(p.heartRate.beatsPerMinuteMax),
    }))
    .sort((a: Json, b: Json) => a.time.localeCompare(b.time));
}

export async function nutrition(token: string, start: string, end: string) {
  const [food, water] = await Promise.all([points(token, "nutrition-log", start, end), points(token, "hydration-log", start, end)]);
  const days: Record<string, Json> = {};
  const add = (at: string, key: string, value?: number) => {
    if (value === undefined) return;
    const date = at.slice(0, 10);
    const day = (days[date] ??= { date });
    day[key] = num((day[key] ?? 0) + value);
  };
  const when = (x: Json): string => local(x.interval, "start");
  const foods = food.points.map((f) => {
    const nutrients: Record<string, number | undefined> = Object.fromEntries(
      (f.nutrients ?? []).map((n: Json) => [`${String(n.nutrient).toLowerCase()}_g`, grams(n.quantity)]),
    );
    const item = {
      id: f.id as string | undefined,
      time: when(f),
      meal: f.mealType?.toLowerCase(),
      food: f.foodDisplayName,
      calories_kcal: num(f.energy?.kcal),
      carbs_g: grams(f.totalCarbohydrate),
      fat_g: grams(f.totalFat),
      ...nutrients,
    };
    add(item.time, "calories_eaten_kcal", item.calories_kcal);
    add(item.time, "carbs_g", item.carbs_g);
    add(item.time, "fat_g", item.fat_g);
    add(item.time, "protein_g", nutrients.protein_g);
    return item;
  });
  const drinks = water.points.map((w) => ({ id: w.id as string | undefined, time: when(w), water_ml: num(w.amountConsumed?.milliliters) }));
  for (const w of drinks) add(w.time, "water_ml", w.water_ml);
  return {
    daily_totals: Object.values(days).sort((a, b) => a.date.localeCompare(b.date)),
    foods,
    water: drinks,
    ...((food.truncated || water.truncated) && { truncated: "Too many entries. Ask for fewer days." }),
  };
}

export async function mindfulness(token: string, start: string, end: string) {
  const { points: list } = await points(token, "mindfulness-session", start, end);
  return list.map((s) => ({
    start: local(s.interval, "start"),
    duration_min: num((Date.parse(s.interval.endTime) - Date.parse(s.interval.startTime)) / 60_000),
    paused: s.pauseIntervals?.length ? true : undefined,
    hr_start_bpm: num(s.heartRateSummary?.startBeatsPerMinute),
    hr_avg_bpm: num(s.heartRateSummary?.averageBeatsPerMinute),
    hr_end_bpm: num(s.heartRateSummary?.endBeatsPerMinute),
  }));
}

/** GPS track of one workout, thinned out evenly to at most maxPoints. */
export async function route(token: string, id: string, maxPoints: number) {
  const tcx = await (await send(token, `exercise/dataPoints/${id}:exportExerciseTcx?alt=media`)).text();
  const track = [...tcx.matchAll(/<Trackpoint>([\s\S]*?)<\/Trackpoint>/g)].flatMap(([, x]) => {
    const get = (tag: string) => new RegExp(`<${tag}>\\s*([^<]+?)\\s*</${tag}>`).exec(x)?.[1];
    const lat = get("LatitudeDegrees");
    const lon = get("LongitudeDegrees");
    if (!lat || !lon) return [];
    const hr = /<HeartRateBpm[^>]*>\s*<Value>\s*(\d+)/.exec(x)?.[1];
    return [{ time: get("Time"), lat: Number(lat), lon: Number(lon), altitude_m: num(get("AltitudeMeters")), distance_m: num(get("DistanceMeters")), hr_bpm: num(hr) }];
  });
  if (!track.length) return { route: [], note: "This workout has no GPS track." };
  const n = Math.min(maxPoints, track.length);
  const picked = Array.from({ length: n }, (_, i) => track[Math.round((i * (track.length - 1)) / (n - 1))]);
  return { recorded_points: track.length, route: picked };
}

/** Steps, distance and calories for each hour of one day. */
export async function hourly(token: string, date: string) {
  const range = { startTime: localMidnight(date), endTime: localMidnight(addDays(date, 1)) };
  const kinds: [string, (v: Json) => Json][] = [
    ["steps", (v) => ({ steps: num(v.countSum) })],
    ["distance", (v) => ({ distance_km: num(Number(v.millimetersSum ?? 0) / 1e6) })],
    ["total-calories", (v) => ({ calories_kcal: num(v.kcalSum) })],
  ];
  const results = await Promise.allSettled(
    kinds.map(([type]) => call(token, `${type}/dataPoints:rollUp`, { range, windowSize: "3600s" })),
  );
  const hours: Record<string, Json> = {};
  const unavailable: Record<string, string> = {};
  results.forEach((r, i) => {
    const [type, pick] = kinds[i];
    if (r.status === "rejected") return void (unavailable[type] = String(r.reason?.message ?? r.reason));
    for (const p of r.value.rollupDataPoints ?? []) {
      const v = p[camel(type)];
      if (v) Object.assign((hours[p.startTime] ??= { hour: localTime(Date.parse(p.startTime)).slice(11, 16) }), pick(v));
    }
  });
  if (Object.keys(unavailable).length === kinds.length) throw new Error(Object.values(unavailable)[0]);
  const sorted = Object.entries(hours).sort(([a], [b]) => Date.parse(a) - Date.parse(b)).map(([, h]) => h);
  return { hours: sorted, ...(Object.keys(unavailable).length && { unavailable }) };
}

const localTime = (t: number) => new Date(t + offsetAt(t)).toISOString().slice(0, 19).replace("T", " ");

/** Raw readings in a short form: local time plus the values, without minutes where nothing happened. */
export async function raw(token: string, type: string, start: string, end: string, limit: number) {
  const perMinute = (INTERVAL as readonly string[]).includes(type);
  // Most minutes are zero, so read them all and apply the limit afterwards.
  const r = await points(token, type, start, end, perMinute ? 11_000 : limit);
  const rows = r.points
    .filter((p) => p.count !== "0" && p.millimeters !== "0")
    .map(({ interval, sampleTime, date, ...values }) => {
      if (date) return { date: isoDate(date), ...values };
      const at = interval ? [interval.startTime, interval.startUtcOffset] : [sampleTime?.physicalTime, sampleTime?.utcOffset];
      const t = Date.parse(at[0]);
      const offset = parseInt(at[1], 10);
      return {
        time: Number.isNaN(offset) ? localTime(t) : new Date(t + offset * 1000).toISOString().slice(0, 19).replace("T", " "),
        ...values,
      };
    });
  return { order: "newest first", points: rows.slice(0, limit), truncated: r.truncated || rows.length > limit };
}

// ---- Writing food and water ----

export type Food = {
  name: string;
  calories_kcal: number;
  protein_g?: number;
  carbs_g?: number;
  fat_g?: number;
  fiber_g?: number;
  sugar_g?: number;
};
export type LogKind = "food" | "water";
const TYPE = { food: "nutrition-log", water: "hydration-log" } as const;
const NUTRIENTS = { protein_g: "PROTEIN", fiber_g: "DIETARY_FIBER", sugar_g: "SUGAR" } as const;

function instant(time?: string) {
  const start = time ? localToUtc(time) : Math.floor(Date.now() / 60_000) * 60_000;
  if (!Number.isFinite(start)) throw new Error("That time is not valid.");
  if (start > Date.now()) throw new Error("That time is in the future.");
  if (start < Date.now() - 366 * 864e5) throw new Error("That time is more than a year ago.");
  const offset = `${offsetAt(start) / 1000}s`;
  const iso = (t: number) => new Date(t).toISOString();
  return { startTime: iso(start), endTime: iso(start + 1000), startUtcOffset: offset, endUtcOffset: offset };
}

function checkFood(f: Food) {
  const fromMacros = 4 * (f.protein_g ?? 0) + 4 * Math.max(0, (f.carbs_g ?? 0) - (f.fiber_g ?? 0)) + 9 * (f.fat_g ?? 0);
  if (fromMacros > f.calories_kcal * 1.4 + 50)
    throw new Error(`${f.name}: the protein, carbs and fat add up to about ${Math.round(fromMacros)} kcal, more than the ${f.calories_kcal} kcal given. Nothing was saved. Check the numbers.`);
}

const foodBody = (f: Food, meal: string, interval: Json) => ({
  nutritionLog: {
    interval,
    foodDisplayName: f.name,
    mealType: meal.toUpperCase(),
    energy: { kcal: f.calories_kcal },
    ...(f.carbs_g !== undefined && { totalCarbohydrate: { grams: f.carbs_g } }),
    ...(f.fat_g !== undefined && { totalFat: { grams: f.fat_g } }),
    nutrients: Object.entries(NUTRIENTS)
      .filter(([k]) => f[k as keyof typeof NUTRIENTS] !== undefined)
      .map(([k, nutrient]) => ({ nutrient, quantity: { grams: f[k as keyof typeof NUTRIENTS] } })),
  },
});

const reason = (e: unknown) => (e instanceof Error ? e.message : "Unknown error");

/** Never retried: Google would store a second copy. */
async function write(token: string, path: string, body: Json, method = "POST"): Promise<string | undefined> {
  let op: Json;
  try {
    op = await call(token, path, body, method);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("Google Health API 4")) throw e;
    throw new Error(`No clear answer from Google (${reason(e)}). It may or may not have been saved. Check get_nutrition before trying again.`);
  }
  if (op.error) throw new Error(`Google refused it: ${op.error.message ?? "unknown reason"}`);
  return String(op.response?.name ?? "").split("/").pop() || undefined;
}

export async function logFood(token: string, foods: Food[], meal: string, time?: string) {
  const interval = instant(time);
  foods.forEach(checkFood);
  const saved: Json[] = [];
  for (const f of foods) {
    try {
      saved.push({ id: await write(token, `${TYPE.food}/dataPoints`, foodBody(f, meal, interval)), ...f });
    } catch (e) {
      if (!saved.length) throw e;
      return { saved, not_saved: foods.slice(saved.length).map((x) => x.name), problem: reason(e) };
    }
  }
  return { saved, meal, time: localTime(Date.parse(interval.startTime)).slice(0, 16), total_kcal: num(foods.reduce((s, f) => s + f.calories_kcal, 0)) };
}

export async function logWater(token: string, ml: number, time?: string) {
  const interval = instant(time);
  const id = await write(token, `${TYPE.water}/dataPoints`, { hydrationLog: { interval, amountConsumed: { milliliters: ml } } });
  return { saved: { id, water_ml: ml, time: localTime(Date.parse(interval.startTime)).slice(0, 16) } };
}

/** Loads an entry, and refuses it unless this app created it. */
async function own(token: string, kind: LogKind, id: string): Promise<Json> {
  const p = await call(token, `${TYPE[kind]}/dataPoints/${id}`);
  if (p.dataSource?.application?.googleWebClientId !== env("GOOGLE_CLIENT_ID"))
    throw new Error(`Entry ${id} was not created here, so it can only be changed in the app that made it.`);
  return p;
}

async function remove(token: string, kind: LogKind, names: string[]) {
  const op = await call(token, `${TYPE[kind]}/dataPoints:batchDelete`, { names });
  if (op.error) throw new Error(`Google refused it: ${op.error.message ?? "unknown reason"}`);
}

export async function deleteLogs(token: string, kind: LogKind, ids: string[]) {
  // Check every entry first, so one bad id means nothing is deleted.
  const found = await Promise.all([...new Set(ids)].map((id) => own(token, kind, id)));
  await remove(token, kind, found.map((p) => p.name));
  return { deleted: found.map((p) => ({ id: p.name.split("/").pop(), entry: p.nutritionLog?.foodDisplayName ?? `${p.hydrationLog?.amountConsumed?.milliliters} ml water` })) };
}

export async function editWater(token: string, id: string, ml?: number, time?: string) {
  const old = (await own(token, "water", id)).hydrationLog;
  const { startTime, endTime, startUtcOffset, endUtcOffset } = time ? instant(time) : old.interval;
  const water_ml = ml ?? old.amountConsumed.milliliters;
  await write(token, `${TYPE.water}/dataPoints/${id}`, {
    hydrationLog: { interval: { startTime, endTime, startUtcOffset, endUtcOffset }, amountConsumed: { milliliters: water_ml } },
  }, "PATCH");
  return { updated: { id, water_ml } };
}

/** Google cannot update a custom food, so save the new version and then delete the old one. */
export async function editFood(token: string, id: string, change: Partial<Food> & { meal?: string; time?: string }) {
  const point = await own(token, "food", id);
  const old = point.nutritionLog;
  const nutrient = (n: string) => grams(old.nutrients?.find((x: Json) => x.nutrient === n)?.quantity);
  const { meal, time, ...values } = change;
  const food: Food = {
    name: old.foodDisplayName,
    calories_kcal: num(old.energy?.kcal) ?? 0,
    protein_g: nutrient("PROTEIN"),
    carbs_g: grams(old.totalCarbohydrate),
    fat_g: grams(old.totalFat),
    fiber_g: nutrient("DIETARY_FIBER"),
    sugar_g: nutrient("SUGAR"),
    ...Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)),
  };
  checkFood(food);
  const { startTime, endTime, startUtcOffset, endUtcOffset } = time ? instant(time) : old.interval;
  const newId = await write(token, `${TYPE.food}/dataPoints`, foodBody(food, meal ?? old.mealType ?? "SNACK", { startTime, endTime, startUtcOffset, endUtcOffset }));
  try {
    await remove(token, "food", [point.name]);
  } catch (e) {
    return { updated: { id: newId, ...food }, problem: `The new version is saved, but the old one (${id}) could not be deleted, so both now count. Delete the old one. ${reason(e)}` };
  }
  return { updated: { id: newId, ...food }, note: "The entry has a new id." };
}
