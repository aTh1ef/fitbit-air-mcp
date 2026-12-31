// Client for the Google Health API v4, which serves Fitbit data.
// The only writes are food and water, and only to entries this app created.
import { AsyncLocalStorage } from "node:async_hooks";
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
/** Millimetres to km. Missing stays missing, not 0. */
const km = (mm: unknown) => (mm === undefined || mm === null ? undefined : num(Number(mm) / 1e6));
const camel = (s: string) => s.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());

/** An error answer from Google, with its HTTP status. */
export class GoogleError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Time limits in ms, and Google's rate of 5 requests a second per user. Tests change these. */
export const limits = { total: 50_000, attempt: 20_000, write: 3_000, perSecond: 5 };
const AT_ONCE = 4;
let tokens = limits.perSecond;
let filled = performance.now();
let running = 0;
const waiting: (() => void)[] = [];
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Vercel stops the function at 60 seconds and the whole answer is lost, so stop earlier and give what there is.
const budget = new AsyncLocalStorage<number>();
/** Runs one tool call with a time budget. */
export const withBudget = <T>(work: () => Promise<T>) => budget.run(performance.now() + limits.total, work);
export const timeLeft = () => (budget.getStore() ?? Infinity) - performance.now();

/** Out of time before the request was sent, so Google never saw it. */
class NotSent extends Error {
  constructor() { super("Ran out of time before this could be sent to Google. Ask for less at once, or try again."); }
}

/** Waits for a free slot and Google's rate limit. Gives up if less than `need` ms would be left. */
async function turn<T>(need: number, work: () => Promise<T>): Promise<T> {
  if (running < AT_ONCE) running++;
  else await new Promise<void>((r) => waiting.push(r)); // The slot is handed over, so running stays the same.
  try {
    for (;;) {
      if (timeLeft() < need) throw new NotSent();
      const now = performance.now();
      tokens = Math.min(limits.perSecond, tokens + ((now - filled) / 1000) * limits.perSecond);
      filled = now;
      if (tokens >= 1) break;
      await pause(((1 - tokens) / limits.perSecond) * 1000);
    }
    tokens--;
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/** Busy or briefly down: worth asking again, but only for reads. */
const TRANSIENT = new Set([429, 500, 502, 503, 504]);
/** How long to wait before asking again, or undefined when there is no time for it. */
function retryIn(attempt: number, after?: string | null): number | undefined {
  const asked = after ? Number(after) * 1000 || Date.parse(after) - Date.now() : 0;
  const ms = Math.max(asked > 0 ? asked : 0, 300 * 3 ** attempt + Math.random() * 200);
  return ms <= 10_000 && timeLeft() > ms + 1000 ? ms : undefined;
}

async function send(token: string, path: string, body?: Json, method = body ? "POST" : "GET", retry = false): Promise<Response> {
  // Mindfulness sessions are only in Google's beta version of the API.
  const version = path.startsWith("mindfulness-session/") ? "v4beta" : "v4";
  for (let attempt = 0; ; attempt++) {
    const last = !retry || attempt === 2;
    let res: Response;
    try {
      res = await turn(retry ? 1 : limits.write, () => fetch(`${HOST}/${version}/users/me/dataTypes/${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(Math.ceil(Math.min(limits.attempt, timeLeft()))),
      }));
    } catch (e) {
      const wait = last || e instanceof NotSent ? undefined : retryIn(attempt);
      if (wait === undefined) throw e;
      await pause(wait);
      continue;
    }
    if (res.ok) return res;
    const data = (await res.json().catch(() => ({}))) as Json;
    const wait = !last && TRANSIENT.has(res.status) ? retryIn(attempt, res.headers.get("retry-after")) : undefined;
    if (wait !== undefined) {
      await pause(wait);
      continue;
    }
    const hint = res.status === 403 ? " (Reconnect and allow every permission on Google's screen.)"
      : res.status === 401 ? " (Google ended the sign-in. Reconnect the connector.)"
      : res.status === 429 ? " (Google's rate limit. Wait a minute and ask again.)" : "";
    throw new GoogleError(res.status, `Google Health API ${res.status}: ${data.error?.message ?? res.statusText}${hint}`);
  }
}

/** Reads are safe to ask twice, so they are retried when Google is busy. Writes never go through here. */
const call = async (token: string, path: string, body?: Json) =>
  (await (await send(token, path, body, undefined, true)).json()) as Json;

/** For writes: one attempt only, because a retried create stores a second copy. */
const callOnce = async (token: string, path: string, body: Json, method?: string) =>
  (await (await send(token, path, body, method, false)).json()) as Json;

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
  const chunks: [string, string][] = [];
  for (let from = start; from < stop; from = addDays(from, max)) chunks.push([from, addDays(from, max) < stop ? addDays(from, max) : stop]);
  // In parallel: turn() keeps this within Google's rate limit.
  const pages = await Promise.all(chunks.map(([from, to]) =>
    call(token, `${type}/dataPoints:dailyRollUp`, { range: { start: civil(from), end: civil(to) }, windowSizeDays: 1 })));
  return pages.flatMap((r) => r.rollupDataPoints ?? []);
}

/** Hours of each local day with any heart-rate reading: how long the band was worn. */
async function wearHours(token: string, start: string, end: string): Promise<Record<string, number>> {
  const chunks: [string, string][] = [];
  // Google allows 14 days of heart rate per request, to the hour. 13 leaves room for the extra hour when clocks go back.
  for (let from = start; from <= end; from = addDays(from, 13)) chunks.push([from, addDays(from, 13) <= end ? addDays(from, 13) : addDays(end, 1)]);
  const pages = await Promise.all(chunks.map(([from, to]) =>
    call(token, "heart-rate/dataPoints:rollUp", { range: { startTime: localMidnight(from), endTime: localMidnight(to) }, windowSize: "3600s" })));
  const hours: Record<string, number> = {};
  for (const p of pages.flatMap((r) => r.rollupDataPoints ?? [])) {
    const t = Date.parse(p.startTime);
    if (!p.heartRate || Number.isNaN(t)) continue;
    const day = localTime(t).slice(0, 10);
    hours[day] = (hours[day] ?? 0) + 1;
  }
  return hours;
}

/** Fewer hours than this with the band on makes a day's totals partial. */
const FULL_DAY_HOURS = 20;
/** Totals that only count while the band is worn. Nightly readings like resting heart rate are fine on short days. */
const WEAR_TOTALS = ["steps", "distance_km", "calories_kcal", "active_zone_minutes"];

/**
 * The user's own normal: averages over the 7 and 30 days before a date, with how many days had data.
 * Totals from days the band was worn only part of the time are left out, as they would pull the average down.
 */
function baseline(days: Record<string, Json>, before: string) {
  const out: Record<string, Json> = {};
  for (const n of [7, 30]) {
    const window = Array.from({ length: n }, (_, i) => days[addDays(before, -1 - i)] ?? {});
    for (const key of new Set(window.flatMap(Object.keys))) {
      if (key === "wear_hours") continue;
      const values = window
        .map((d) => (d.partial_wear && WEAR_TOTALS.includes(key) ? undefined : d[key]))
        .filter((v) => typeof v === "number");
      if (values.length)
        Object.assign((out[key] ??= {}), { [`avg_${n}d`]: num(values.reduce((a, b) => a + b, 0) / values.length), [`days_${n}d`]: values.length });
    }
  }
  return { before, metrics: out };
}

/** Marks today, and days the band was worn only part of the time. */
function markWear(d: Json, hours: Record<string, number> | void) {
  if (d.date === today()) d.so_far = true;
  else if (hours) {
    d.wear_hours = hours[d.date] ?? 0;
    if (d.wear_hours < FULL_DAY_HOURS) d.partial_wear = true;
  }
}

/** Every daily metric from start to end, by date. A metric Google refuses is named in unavailable. */
async function readDays(token: string, start: string, end: string) {
  const days: Record<string, Json> = {};
  for (let d = start; d <= end; d = addDays(d, 1)) days[d] = { date: d };
  const unavailable: Record<string, string> = {};
  const put = (date: string, values: Json) => days[date] && Object.assign(days[date], values);

  const total = async (type: string, pick: (v: Json) => Json) => {
    for (const r of await dailyTotals(token, type, start, end)) {
      const v = r[camel(type)];
      if (v && r.civilStartTime?.date) put(isoDate(r.civilStartTime.date), pick(v));
    }
  };
  const daily = async (type: string, pick: (v: Json) => Json) => {
    for (const v of (await points(token, type, start, end)).points) put(isoDate(v.date), pick(v));
  };
  const jobs: Record<string, Promise<void>> = {
    steps: total("steps", (v) => ({ steps: num(v.countSum) })),
    distance: total("distance", (v) => ({ distance_km: km(v.millimetersSum) })),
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
    vo2_max: daily("daily-vo2-max", (v) => ({ vo2_max: num(v.vo2Max), cardio_fitness: v.cardioFitnessLevel && String(v.cardioFitnessLevel).toLowerCase() })),
    sleep: sleep(token, start, end).then((s) => {
      for (const x of s) {
        const day = x.date ? days[x.date] : undefined;
        // Naps are kept apart, so one nap does not look like a long night.
        const key = x.nap ? "nap_minutes" : "minutes_asleep";
        if (day && x.minutes_asleep !== undefined) day[key] = (day[key] ?? 0) + x.minutes_asleep;
        // With a night in two parts, the longer part speaks for it.
        if (day && !x.nap && x.efficiency_pct !== undefined && x.minutes_asleep! * 2 >= day.minutes_asleep) day.sleep_efficiency_pct = x.efficiency_pct;
      }
    }),
  };
  // Caught at once: an error left waiting would crash the server as an unhandled rejection.
  const wear = wearHours(token, start, end).catch((e) => void (unavailable.wear_hours = String(e?.message ?? e)));
  const names = Object.keys(jobs);
  const results = await Promise.allSettled(Object.values(jobs));
  results.forEach((r, i) => {
    if (r.status === "rejected") unavailable[names[i]] = String(r.reason?.message ?? r.reason);
  });
  // Count failed jobs, not messages: wear_hours can add a message of its own.
  if (results.every((r) => r.status === "rejected")) throw new Error(unavailable[names[0]]);
  const withData = Object.values(days).filter((d) => Object.keys(d).length > 1);
  const hours = await wear;
  for (const d of withData) {
    markWear(d, hours);
    // Google leaves the day out when there were none. On a full day that means 0, not missing.
    if (d.wear_hours >= FULL_DAY_HOURS && !unavailable.active_zone_minutes) d.active_zone_minutes ??= 0;
  }
  return { days, unavailable };
}

export async function dailySummary(token: string, firstDay: string, lastDay: string) {
  // "This week" can end in the future: there is nothing to read after today.
  const end = lastDay > today() ? today() : lastDay;
  // Compare the last complete day: today is still growing.
  const before = end === today() ? addDays(end, -1) : end;
  // Read far enough back for the baseline, even when fewer days were asked for.
  const start = addDays(before, -30) < firstDay ? addDays(before, -30) : firstDay;
  const { days, unavailable } = await readDays(token, start, end);
  const all = Object.values(days).filter((d) => d.date >= firstDay);
  const recorded = all.filter((d) => Object.keys(d).length > 1);
  return { days: recorded, days_without_data: all.length - recorded.length, baseline: baseline(days, before), ...(Object.keys(unavailable).length && { unavailable }) };
}

const clock = (c?: Json) =>
  c?.date && `${isoDate(c.date)} ${String(c.time?.hours ?? 0).padStart(2, "0")}:${String(c.time?.minutes ?? 0).padStart(2, "0")}`;

/** Local time of a session's start or end. Google often leaves out the civil time, so use the UTC offset. */
function local(interval: Json | undefined, edge: "start" | "end"): string | undefined {
  const given = clock(interval?.[edge === "start" ? "civilStartTime" : "civilEndTime"]);
  if (given) return given;
  const t = Date.parse(interval?.[`${edge}Time`]);
  // One entry with a broken time, say from another app, should not break the whole reply.
  if (Number.isNaN(t)) return undefined;
  const offset = parseInt(interval?.[`${edge}UtcOffset`], 10);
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
  ].sort((a, b) => (a.from ?? "").localeCompare(b.from ?? ""));
}

/** One number as a percentage of another. */
const share = (part: unknown, whole: unknown) => (Number(whole) > 0 && part !== undefined ? num((Number(part) / Number(whole)) * 100) : undefined);

/** Times are "none" for only the totals, "awake" to add awakenings, and "all" to add every stage too. */
export async function sleep(token: string, start: string, end: string, times: "none" | "awake" | "all" = "none") {
  const { points: list } = await points(token, "sleep", start, end);
  return list.map((s) => ({
    date: local(s.interval, "end")?.slice(0, 10),
    fell_asleep: local(s.interval, "start"),
    woke_up: local(s.interval, "end"),
    nap: s.metadata?.nap ?? false,
    minutes_asleep: num(s.summary?.minutesAsleep),
    minutes_awake: num(s.summary?.minutesAwake),
    efficiency_pct: share(s.summary?.minutesAsleep, s.summary?.minutesInSleepPeriod),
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

const ON_FOOT = /WALK|RUN|HIK|TREADMILL|TREK/;
/** Pace as minutes and seconds per km, such as "12:05". */
function pace(seconds: number, km: number | undefined): string | undefined {
  if (!km || km < 0.05 || !(seconds > 0)) return undefined;
  const s = Math.round(seconds / km);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
/** Google's "123.4s" as seconds. */
const secs = (d: unknown) => (typeof d === "string" ? parseFloat(d) : NaN);
const minutes = (d: unknown) => num(secs(d) / 60);

export async function workouts(token: string, start: string, end: string, splits = false) {
  const { points: list } = await points(token, "exercise", start, end);
  return list.map((e) => {
    const m = e.metricsSummary ?? {};
    const seconds = e.activeDuration ? parseFloat(e.activeDuration) : (Date.parse(e.interval?.endTime) - Date.parse(e.interval?.startTime)) / 1000;
    const distance = km(m.distanceMillimeters), z = m.heartRateZoneDurations;
    const parts = (e.splits?.length ? e.splits : e.splitSummaries) ?? [];
    return {
      id: e.id,
      has_gps: e.exerciseMetadata?.hasGps ?? false,
      name: e.displayName ?? e.exerciseType,
      type: e.exerciseType,
      start: local(e.interval, "start"),
      duration_min: num(seconds / 60),
      distance_km: distance,
      pace_min_per_km: ON_FOOT.test(e.exerciseType) ? pace(seconds, distance) : undefined,
      speed_kmh: distance && seconds > 0 ? num(distance / (seconds / 3600)) : undefined,
      elevation_gain_m: m.elevationGainMillimeters === undefined ? undefined : num(Number(m.elevationGainMillimeters) / 1000),
      cadence_steps_per_min: num(m.mobilityMetrics?.avgCadenceStepsPerMinute),
      hr_zone_minutes: z && { light: minutes(z.lightTime), moderate: minutes(z.moderateTime), vigorous: minutes(z.vigorousTime), peak: minutes(z.peakTime) },
      calories_kcal: num(m.caloriesKcal),
      avg_hr_bpm: num(m.averageHeartRateBeatsPerMinute),
      active_zone_minutes: num(m.activeZoneMinutes),
      steps: num(m.steps),
      ...(splits && parts.length > 0 && { splits: parts.map((s: Json) => {
        const sm = s.metricsSummary ?? {}, part = km(sm.distanceMillimeters);
        const time = s.activeDuration ? secs(s.activeDuration) : (Date.parse(s.endTime) - Date.parse(s.startTime)) / 1000;
        return { distance_km: part, duration_min: num(time / 60), pace_min_per_km: ON_FOOT.test(e.exerciseType) ? pace(time, part) : undefined, avg_hr_bpm: num(sm.averageHeartRateBeatsPerMinute) };
      }) }),
    };
  });
}

export async function heartRate(token: string, date: string, minutes: number) {
  const local = new Intl.DateTimeFormat("en-GB", { timeZone: TZ(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const r = await call(token, "heart-rate/dataPoints:rollUp", {
    range: { startTime: localMidnight(date), endTime: localMidnight(addDays(date, 1)) },
    windowSize: `${minutes * 60}s`,
  });
  // Sorted by the real time, not the label: on a daylight saving day an hour's label can repeat.
  return (r.rollupDataPoints ?? [])
    .filter((p: Json) => p.heartRate && !Number.isNaN(Date.parse(p.startTime)))
    .sort((a: Json, b: Json) => Date.parse(a.startTime) - Date.parse(b.startTime))
    .map((p: Json) => ({
      time: local.format(new Date(p.startTime)),
      avg: num(p.heartRate.beatsPerMinuteAvg),
      min: num(p.heartRate.beatsPerMinuteMin),
      max: num(p.heartRate.beatsPerMinuteMax),
    }));
}

/** Google's nutrient names that read better shorter, matching what log_food takes. */
const NAMES: Record<string, string> = { DIETARY_FIBER: "fiber" };
const TOTALLED = ["calories_kcal", "carbs_g", "fat_g", "protein_g", "fiber_g", "sugar_g"];

export async function nutrition(token: string, start: string, end: string) {
  const [food, water] = await Promise.all([points(token, "nutrition-log", start, end, 5000), points(token, "hydration-log", start, end, 5000)]);
  const days: Record<string, Json> = {};
  const add = (at: string | undefined, key: string, value?: number) => {
    if (value === undefined || !at) return;
    const date = at.slice(0, 10);
    const day = (days[date] ??= { date });
    day[key] = num((day[key] ?? 0) + value);
  };
  // How many food entries each day has, and how many of them give each nutrient.
  const counts: Record<string, Record<string, number>> = {};
  const count = (at: string | undefined, keys: string[]) => {
    if (!at) return;
    const c = (counts[at.slice(0, 10)] ??= {});
    for (const k of keys) c[k] = (c[k] ?? 0) + 1;
  };
  const when = (x: Json) => local(x.interval, "start");
  const foods = food.points.map((f) => {
    const nutrients: Record<string, number | undefined> = Object.fromEntries(
      (f.nutrients ?? []).map((n: Json) => [`${NAMES[n.nutrient] ?? String(n.nutrient).toLowerCase()}_g`, grams(n.quantity)]),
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
    add(item.time, "fiber_g", nutrients.fiber_g);
    add(item.time, "sugar_g", nutrients.sugar_g);
    count(item.time, ["food_entries", ...TOTALLED.filter((k) => item[k as keyof typeof item] !== undefined || nutrients[k] !== undefined)]);
    return item;
  });
  for (const [date, c] of Object.entries(counts)) {
    // An entry with only a name adds no totals, so its day may not exist yet.
    const day = (days[date] ??= { date });
    day.food_entries = c.food_entries;
    // A total that only some entries give is a floor, not the day's real amount.
    const partial = TOTALLED.filter((k) => c[k] && c[k] < c.food_entries);
    if (partial.length) day.partial_totals = partial.map((k) => (k === "calories_kcal" ? "calories_eaten_kcal" : k));
  }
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
    duration_min: num((Date.parse(s.interval?.endTime) - Date.parse(s.interval?.startTime)) / 60_000),
    paused: s.pauseIntervals?.length ? true : undefined,
    hr_start_bpm: num(s.heartRateSummary?.startBeatsPerMinute),
    hr_avg_bpm: num(s.heartRateSummary?.averageBeatsPerMinute),
    hr_end_bpm: num(s.heartRateSummary?.endBeatsPerMinute),
  }));
}

/** GPS track of one workout, thinned out evenly to at most maxPoints. */
export async function route(token: string, id: string, maxPoints: number) {
  const tcx = await (await send(token, `exercise/dataPoints/${id}:exportExerciseTcx?alt=media`, undefined, "GET", true)).text();
  const track = [...tcx.matchAll(/<Trackpoint>([\s\S]*?)<\/Trackpoint>/g)].flatMap(([, x]) => {
    const get = (tag: string) => new RegExp(`<${tag}>\\s*([^<]+?)\\s*</${tag}>`).exec(x)?.[1];
    const lat = get("LatitudeDegrees");
    const lon = get("LongitudeDegrees");
    if (!lat || !lon) return [];
    const hr = /<HeartRateBpm[^>]*>\s*<Value>\s*(\d+)/.exec(x)?.[1];
    const t = Date.parse(get("Time") ?? "");
    return [{ time: Number.isNaN(t) ? get("Time") : localTime(t), lat: Number(lat), lon: Number(lon), altitude_m: num(get("AltitudeMeters")), distance_m: num(get("DistanceMeters")), hr_bpm: num(hr) }];
  });
  if (!track.length) return { route: [], note: "This workout has no GPS track." };
  const n = Math.min(maxPoints, track.length);
  // With one point there is nothing to spread out (and n - 1 would be 0).
  const picked = n === 1 ? [track[0]] : Array.from({ length: n }, (_, i) => track[Math.round((i * (track.length - 1)) / (n - 1))]);
  return { recorded_points: track.length, route: picked };
}

/** Average to 2 decimals. */
const mean = (list: number[]) => num(list.reduce((a, b) => a + b, 0) / list.length)!;

/** Calories eaten and burned per day. A day with nothing logged is not a day with nothing eaten. */
export async function energyBalance(token: string, start: string, lastDay: string) {
  const end = lastDay > today() ? today() : lastDay;
  if (start > end) throw new Error("That is in the future.");
  const unavailable: Record<string, string> = {};
  const [burned, food, hours] = await Promise.all([
    dailyTotals(token, "total-calories", start, end),
    nutrition(token, start, end),
    wearHours(token, start, end).catch((e) => void (unavailable.wear_hours = reason(e))),
  ]);
  const days: Record<string, Json> = {};
  for (let d = start; d <= end; d = addDays(d, 1)) days[d] = { date: d };
  for (const r of burned) {
    const d = r.civilStartTime?.date && days[isoDate(r.civilStartTime.date)];
    if (d) d.burned_kcal = num(r.totalCalories?.kcalSum);
  }
  for (const f of food.daily_totals) {
    const d = days[f.date];
    if (!d || f.calories_eaten_kcal === undefined) continue;
    Object.assign(d, { eaten_kcal: f.calories_eaten_kcal, food_entries: f.food_entries, ...(f.partial_totals?.includes("calories_eaten_kcal") && { some_entries_without_calories: true }) });
  }
  const all = Object.values(days).filter((d) => d.burned_kcal !== undefined || d.eaten_kcal !== undefined);
  for (const d of all) {
    if (d.burned_kcal !== undefined) markWear(d, hours);
    else if (d.date === today()) d.so_far = true;
    if (d.eaten_kcal === undefined) d.food_not_logged = true;
    else if (d.burned_kcal !== undefined) d.eaten_minus_burned_kcal = num(d.eaten_kcal - d.burned_kcal);
  }
  const full = all.filter((d) => d.eaten_minus_burned_kcal !== undefined && !d.so_far && !d.partial_wear);
  return {
    days: all,
    average_of_complete_days: full.length ? {
      days: full.length, eaten_kcal: mean(full.map((d) => d.eaten_kcal)), burned_kcal: mean(full.map((d) => d.burned_kcal)),
      eaten_minus_burned_kcal: mean(full.map((d) => d.eaten_minus_burned_kcal)),
    } : null,
    ...(food.truncated && { truncated: food.truncated }),
    ...(Object.keys(unavailable).length && { unavailable }),
  };
}

type Period = { start: string; end: string };
/** Fewer days than this and an average says little. */
const FEW_DAYS = 4;

/** Every day of a period with its food, and the averages of its complete days. */
async function readPeriod(token: string, { start, end: last }: Period) {
  const end = last > today() ? today() : last;
  if (start > end) throw new Error("That is in the future.");
  const [{ days, unavailable }, food] = await Promise.all([
    readDays(token, start, end),
    nutrition(token, start, end).catch(reason),
  ]);
  if (typeof food === "string") unavailable.nutrition = food;
  else for (const f of food.daily_totals) if (days[f.date]) Object.assign(days[f.date], { calories_eaten_kcal: f.calories_eaten_kcal, protein_eaten_g: f.protein_g, water_ml: f.water_ml });
  return summarise(Object.values(days), start, end, unavailable);
}

function summarise(days: Json[], start: string, end: string, unavailable: Record<string, string>) {
  // Today is still growing, so it would pull its period down.
  const whole = days.filter((d) => d.date !== today());
  const averages: Record<string, { avg: number; days: number }> = {};
  for (const key of new Set(whole.flatMap(Object.keys))) {
    if (key === "wear_hours") continue;
    const list = whole.filter((d) => !(d.partial_wear && WEAR_TOTALS.includes(key))).map((d) => d[key]).filter((v) => typeof v === "number");
    if (list.length) averages[key] = { avg: mean(list), days: list.length };
  }
  return { whole, averages, unavailable, info: { start, end, partial_wear_days: whole.filter((d) => d.partial_wear).length, ...(end === today() && { today_left_out: true }) } };
}

/** Averages of every daily metric over two periods, with the change from the first to the second. */
export async function comparePeriods(token: string, a: Period, b: Period) {
  return compare(...(await Promise.all([readPeriod(token, a), readPeriod(token, b)])));
}

type Read = ReturnType<typeof summarise>;
function compare(first: Read, second: Read) {
  const metrics: Record<string, Json> = {};
  for (const key of new Set([...Object.keys(first.averages), ...Object.keys(second.averages)])) {
    const x = first.averages[key], y = second.averages[key];
    const change = x && y && num(y.avg - x.avg);
    metrics[key] = {
      first: x?.avg, first_days: x?.days ?? 0, second: y?.avg, second_days: y?.days ?? 0, change,
      // A percentage of a temperature difference means nothing.
      ...(change !== undefined && x.avg > 0 && !key.startsWith("skin_temp") && { change_pct: Math.round((change / x.avg) * 1000) / 10 }),
      ...(Math.min(x?.days ?? 0, y?.days ?? 0) < FEW_DAYS && { rough: true }),
    };
  }
  const unavailable = { ...first.unavailable, ...second.unavailable };
  return { first: first.info, second: second.info, metrics, ...(Object.keys(unavailable).length && { unavailable }) };
}

/** The 7 days up to `end`, next to the 7 days before them. */
export async function weekInReview(token: string, end: string) {
  const start = addDays(end, -6);
  // Both weeks in one go: half the requests, so half the wait.
  const [both14, done] = await Promise.all([
    readPeriod(token, { start: addDays(start, -7), end }),
    workouts(token, start, end).catch(reason),
  ]);
  const before = summarise(both14.whole.filter((d) => d.date < start), addDays(start, -7), addDays(start, -1), both14.unavailable);
  const week = summarise(both14.whole.filter((d) => d.date >= start), start, end, both14.unavailable);
  const { first, second, ...change } = compare(before, week);
  const days = week.whole.filter((d) => Object.keys(d).length > 1);
  const top = (key: string, sign: 1 | -1) => {
    const list = days.filter((d) => typeof d[key] === "number" && !(d.partial_wear && WEAR_TOTALS.includes(key))).sort((a, b) => sign * (b[key] - a[key]));
    return list.length > 1 ? { date: list[0].date, [key]: list[0][key] } : undefined;
  };
  const both = days.filter((d) => d.calories_eaten_kcal !== undefined && d.calories_kcal !== undefined && !d.partial_wear);
  const unavailable = { ...change.unavailable, ...(typeof done === "string" && { workouts: done }) };
  return {
    week: second, week_before: first, metrics: change.metrics, days,
    stand_out: { most_steps: top("steps", 1), fewest_steps: top("steps", -1), longest_night: top("minutes_asleep", 1), shortest_night: top("minutes_asleep", -1) },
    workouts: typeof done === "string" ? undefined : done,
    coverage: {
      days_with_data: days.length, full_wear_days: days.filter((d) => d.wear_hours >= FULL_DAY_HOURS).length,
      days_with_food_logged: days.filter((d) => d.calories_eaten_kcal !== undefined).length,
    },
    eaten_vs_burned: both.length ? { days: both.length, eaten_kcal: mean(both.map((d) => d.calories_eaten_kcal)), burned_kcal: mean(both.map((d) => d.calories_kcal)) } : null,
    ...(Object.keys(unavailable).length && { unavailable }),
  };
}

/** Everything recorded on one day, in time order. */
export async function timeline(token: string, date: string) {
  if (date > today()) throw new Error("That is in the future.");
  const jobs = {
    // The night before ends on this day, and the next one can start on it.
    sleep: sleep(token, date, addDays(date, 1)),
    workouts: workouts(token, date, date),
    food_and_water: nutrition(token, date, date),
    mindfulness: mindfulness(token, date, date),
    activity: hourly(token, date),
    heart_rate: heartRate(token, date, 60),
  };
  const names = Object.keys(jobs) as (keyof typeof jobs)[];
  const results = await Promise.allSettled(Object.values(jobs));
  if (results.every((r) => r.status === "rejected")) throw (results[0] as PromiseRejectedResult).reason;
  const unavailable = Object.fromEntries(results.flatMap((r, i) => (r.status === "rejected" ? [[names[i], reason(r.reason)]] : [])));
  const got = <K extends keyof typeof jobs>(k: K) => {
    const r = results[names.indexOf(k)];
    return r.status === "fulfilled" ? (r.value as Awaited<(typeof jobs)[K]>) : undefined;
  };

  const events: Json[] = [];
  for (const s of got("sleep") ?? []) {
    const night = { minutes_asleep: s.minutes_asleep, efficiency_pct: s.efficiency_pct };
    if (s.fell_asleep?.startsWith(date)) events.push({ time: s.fell_asleep, event: s.nap ? "nap started" : "fell asleep", ...(s.woke_up?.startsWith(date) && s.nap && night) });
    if (s.woke_up?.startsWith(date)) events.push({ time: s.woke_up, event: s.nap ? "nap ended" : "woke up", ...(!s.nap && night) });
  }
  for (const w of got("workouts") ?? [])
    events.push({ time: w.start, event: "workout", name: w.name, duration_min: w.duration_min, distance_km: w.distance_km, pace_min_per_km: w.pace_min_per_km, avg_hr_bpm: w.avg_hr_bpm, calories_kcal: w.calories_kcal });
  const meals: Record<string, Json> = {};
  for (const f of got("food_and_water")?.foods ?? []) {
    const m = (meals[`${f.time} ${f.meal}`] ??= { time: f.time, event: f.meal ?? "food", foods: [], calories_kcal: 0 });
    m.foods.push(f.food);
    m.calories_kcal = num(m.calories_kcal + (f.calories_kcal ?? 0));
  }
  events.push(...Object.values(meals));
  for (const w of got("food_and_water")?.water ?? []) events.push({ time: w.time, event: "water", water_ml: w.water_ml });
  for (const m of got("mindfulness") ?? []) events.push({ time: m.start, event: "mindfulness", duration_min: m.duration_min });

  const beats = new Map<string, Json>((got("heart_rate") ?? []).map((h: Json) => [h.time, h]));
  const hours = (got("activity")?.hours ?? []).map((h: Json) => ({ ...h, avg_hr_bpm: beats.get(h.hour)?.avg, max_hr_bpm: beats.get(h.hour)?.max }));
  return {
    date, ...(date === today() && { so_far: true }),
    events: events.filter((e) => e.time).sort((a, b) => a.time.localeCompare(b.time)).map((e) => ({ ...e, time: e.time.slice(11) })),
    hours,
    ...(Object.keys(unavailable).length && { unavailable }),
  };
}

/** Steps, distance and calories for each hour of one day. */
export async function hourly(token: string, date: string) {
  const range = { startTime: localMidnight(date), endTime: localMidnight(addDays(date, 1)) };
  const kinds: [string, (v: Json) => Json][] = [
    ["steps", (v) => ({ steps: num(v.countSum) })],
    ["distance", (v) => ({ distance_km: km(v.millimetersSum) })],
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
  // Google sends int64 values as strings: give numbers back, so "0" and 0 are both seen as zero.
  const numbers = (values: Json) => Object.fromEntries(Object.entries(values).map(([k, v]) =>
    [k, typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v]));
  const rows: Json[] = r.points
    .map(({ interval, sampleTime, date, ...values }): Json | undefined => {
      if (date) return { date: isoDate(date), ...numbers(values) };
      const at = interval ? [interval.startTime, interval.startUtcOffset] : [sampleTime?.physicalTime, sampleTime?.utcOffset];
      const t = Date.parse(at[0]);
      if (Number.isNaN(t)) return undefined;
      const offset = parseInt(at[1], 10);
      return {
        time: Number.isNaN(offset) ? localTime(t) : new Date(t + offset * 1000).toISOString().slice(0, 19).replace("T", " "),
        ...numbers(values),
      };
    })
    .filter((p): p is Json => !!p && p.count !== 0 && p.millimeters !== 0)
    // Google does not promise an order, so sort here.
    .sort((a, b) => String(b.time ?? b.date).localeCompare(String(a.time ?? a.date)));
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

/** Google gave no clear answer, so the write may or may not have happened. */
class Unsure extends Error {}

/** Said when Google accepted an entry but has not given its id yet. */
const NO_ID_YET = "Google accepted it but has not given its id yet. Find it with get_nutrition before changing it. Do not log it again.";

/** Never retried: Google would store a second copy. */
async function write(token: string, path: string, body: Json, method = "POST"): Promise<string | undefined> {
  let op: Json;
  try {
    op = await callOnce(token, path, body, method);
  } catch (e) {
    // A 4xx means Google refused it, so nothing was saved.
    if ((e instanceof GoogleError && e.status < 500) || e instanceof NotSent) throw e;
    throw new Unsure(`No clear answer from Google (${reason(e)}). It may or may not have been saved. Check get_nutrition before trying again.`);
  }
  if (op.error) throw new Error(`Google refused it: ${op.error.message ?? "unknown reason"}`);
  // done: false means Google is still working on it, and the new entry is not in the answer yet.
  return String(op.response?.name ?? "").split("/").pop() || undefined;
}

export async function logFood(token: string, foods: Food[], meal: string, time?: string) {
  const interval = instant(time);
  foods.forEach(checkFood);
  const saved: Json[] = [];
  for (const [i, f] of foods.entries()) {
    try {
      saved.push({ id: await write(token, `${TYPE.food}/dataPoints`, foodBody(f, meal, interval)), ...f });
    } catch (e) {
      if (!saved.length && !(e instanceof Unsure)) throw e;
      // The item that failed may have been saved after all, so it is not listed as not saved.
      const unsure = e instanceof Unsure ? { maybe_saved: [f.name] } : {};
      const rest = foods.slice(i + (e instanceof Unsure ? 1 : 0)).map((x) => x.name);
      return { saved, ...unsure, ...(rest.length && { not_saved: rest }), problem: reason(e) };
    }
  }
  const pending = saved.some((x) => !x.id);
  return { saved, meal, time: localTime(Date.parse(interval.startTime)).slice(0, 16), total_kcal: num(foods.reduce((s, f) => s + f.calories_kcal, 0)), ...(pending && { note: NO_ID_YET }) };
}

export async function logWater(token: string, ml: number, time?: string) {
  const interval = instant(time);
  const id = await write(token, `${TYPE.water}/dataPoints`, { hydrationLog: { interval, amountConsumed: { milliliters: ml } } });
  return { saved: { id, water_ml: ml, time: localTime(Date.parse(interval.startTime)).slice(0, 16) }, ...(!id && { note: NO_ID_YET }) };
}

/** Loads an entry, and refuses it unless this app created it. */
async function own(token: string, kind: LogKind, id: string): Promise<Json> {
  let p: Json;
  try {
    p = await call(token, `${TYPE[kind]}/dataPoints/${id}`);
  } catch (e) {
    if (e instanceof GoogleError && e.status === 404)
      throw new Error(`Entry ${id} was not found. It may already be deleted, or the id is wrong. Check get_nutrition for the current ids.`);
    throw e;
  }
  if (p.dataSource?.application?.googleWebClientId !== env("GOOGLE_CLIENT_ID"))
    throw new Error(`Entry ${id} was not created here, so it can only be changed in the app that made it.`);
  return p;
}

async function remove(token: string, kind: LogKind, names: string[]) {
  const op = await callOnce(token, `${TYPE[kind]}/dataPoints:batchDelete`, { names });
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
  // Without an id the new version is not certain, and deleting the old one now could lose both.
  if (!newId)
    return { updated: food, problem: `Google accepted the new version but has not confirmed it, so the old one (${id}) is kept. Check get_nutrition: once the new version is there, delete the old one. Do not edit it again.` };
  try {
    await remove(token, "food", [point.name]);
  } catch (e) {
    const unclear = !(e instanceof NotSent) && !(e instanceof GoogleError && e.status < 500);
    return { updated: { id: newId, ...food }, problem: `The new version is saved, but the old one (${id}) ${unclear ? "may not have been deleted. Check get_nutrition, and delete it if it is still there." : "could not be deleted, so both now count. Delete the old one."} ${reason(e)}` };
  }
  return { updated: { id: newId, ...food }, note: "The entry has a new id." };
}
