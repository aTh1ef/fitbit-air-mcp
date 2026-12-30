// Read-only client for the Google Health API v4, which serves Fitbit data.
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

/** Midnight on a local date, as a UTC timestamp. */
export function localMidnight(date: string): string {
  const utc = Date.parse(`${date}T00:00:00Z`);
  const offsetAt = (t: number) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: TZ(), hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
        hour: "numeric", minute: "numeric", second: "numeric",
      }).formatToParts(t).map((x) => [x.type, Number(x.value)]),
    );
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
  };
  return new Date(utc - offsetAt(utc - offsetAt(utc))).toISOString();
}

const isoDate = (d: Json) => `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
const civil = (date: string) => {
  const [year, month, day] = date.split("-").map(Number);
  return { date: { year, month, day } };
};
const num = (v: unknown) =>
  v === undefined || v === null || !Number.isFinite(Number(v)) ? undefined : Math.round(Number(v) * 100) / 100;
const grams = (q?: Json) => num(q?.grams);
const camel = (s: string) => s.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());

async function send(token: string, path: string, body?: Json): Promise<Response> {
  // Mindfulness sessions are only in Google's beta version of the API.
  const version = path.startsWith("mindfulness-session/") ? "v4beta" : "v4";
  const res = await fetch(`${HOST}/${version}/users/me/dataTypes/${path}`, {
    method: body ? "POST" : "GET",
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

const call = async (token: string, path: string, body?: Json) => (await (await send(token, path, body)).json()) as Json;

/** Data points for a date range (end inclusive), merged across devices by Google. */
export async function points(token: string, type: string, start: string, end: string, limit = 1000) {
  const field = type.replaceAll("-", "_");
  const time = type === "sleep" ? "interval.civil_end_time"
    : (DAILY as readonly string[]).includes(type) ? "date"
    : (SAMPLE as readonly string[]).includes(type) ? "sample_time.civil_time"
    : "interval.civil_start_time";
  const filter = `${field}.${time} >= "${start}" AND ${field}.${time} < "${addDays(end, 1)}"`;
  const pageSize = type === "sleep" || type === "exercise" ? 25 : Math.min(limit, 1000);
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

export async function dailySummary(token: string, start: string, end: string) {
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
  const all = Object.values(days);
  const recorded = all.filter((d) => Object.keys(d).length > 1);
  if (days[today()] && Object.keys(days[today()]).length > 1) days[today()].so_far = true;
  return { days: recorded, days_without_data: all.length - recorded.length, ...(Object.keys(unavailable).length && { unavailable }) };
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

export async function sleep(token: string, start: string, end: string) {
  const { points: list } = await points(token, "sleep", start, end);
  return list.map((s) => ({
    date: local(s.interval, "end").slice(0, 10),
    fell_asleep: local(s.interval, "start"),
    woke_up: local(s.interval, "end"),
    nap: s.metadata?.nap ?? false,
    minutes_asleep: num(s.summary?.minutesAsleep),
    minutes_awake: num(s.summary?.minutesAwake),
    stage_minutes: Object.fromEntries((s.summary?.stagesSummary ?? []).map((x: Json) => [String(x.type).toLowerCase(), num(x.minutes)])),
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
  for (const w of water.points) add(when(w), "water_ml", num(w.amountConsumed?.milliliters));
  return {
    daily_totals: Object.values(days).sort((a, b) => a.date.localeCompare(b.date)),
    foods,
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
