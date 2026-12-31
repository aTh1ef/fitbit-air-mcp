// Weather, air quality and food facts from free services that need no key.
// Nothing about the user is sent: only a place, dates, a food name or a barcode.
import { addDays, daysBetween, timeLeft, today } from "./health.js";

type Json = Record<string, any>;
const round = (v: unknown, digits = 1) =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** digits) / 10 ** digits : undefined;

/** One GET, asked once more if the service is busy. These services sometimes answer with a web page, not JSON. */
async function getJson(service: string, url: string): Promise<{ status: number; data: Json }> {
  for (let attempt = 0; ; attempt++) {
    const again = attempt === 0 && timeLeft() > 12_000;
    try {
      const res = await fetch(url, {
        headers: { "user-agent": "personal-mcp-server/1.3", accept: "application/json" },
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(10_000, timeLeft())))),
      });
      if (!((res.status === 429 || res.status >= 500) && again)) {
        const data = (await res.json().catch(() => undefined)) as Json | undefined;
        if (!data || res.status === 429 || res.status >= 500) throw new Error(`${service} is not available right now (${res.status}). Try again later.`);
        return { status: res.status, data };
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith(service)) throw e;
      if (!again) throw new Error(`${service} did not answer. Try again later.`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

// ---- Weather and air quality (Open-Meteo) ----

const DUBAI = { name: "Dubai, United Arab Emirates", latitude: 25.2048, longitude: 55.2708 };
/** World Meteorological Organization weather codes. */
const SKY: Record<number, string> = {
  0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "fog", 48: "freezing fog",
  51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 56: "freezing drizzle", 57: "freezing drizzle",
  61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain",
  71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains", 80: "light showers", 81: "showers", 82: "violent showers",
  85: "snow showers", 86: "heavy snow showers", 95: "thunderstorm", 96: "thunderstorm with hail", 99: "thunderstorm with hail",
};
const PAST_DAYS = 90, FORECAST_DAYS = 15, AIR_FORECAST_DAYS = 4;

/** Finds "Kochi", or "Kochi, India" when several places share the name. */
async function findPlace(asked: string) {
  const [name, ...rest] = asked.split(",").map((x) => x.trim()).filter(Boolean);
  const q = new URLSearchParams({ name: name ?? asked, count: "20", language: "en", format: "json" });
  const { data } = await getJson("Open-Meteo", `https://geocoding-api.open-meteo.com/v1/search?${q}`);
  const same = (a: unknown, b: string) => typeof a === "string" && words(a).join(" ") === words(b).join(" ");
  const inside = ((data.results ?? []) as Json[]).filter((r) => rest.every((x) => [r.admin1, r.admin2, r.country, r.country_code].some((v) => same(v, x))));
  // Of the places with exactly this name, the user most likely means the biggest.
  const exact = inside.filter((r) => same(r.name, name)).sort((a, b) => (b.population ?? 0) - (a.population ?? 0));
  const found = (exact.length ? exact : inside).map((r) => ({
    name: [r.name, r.admin1, r.country].filter((x, i, all) => x && all.indexOf(x) === i).join(", "),
    latitude: r.latitude as number, longitude: r.longitude as number,
  }));
  if (!found.length) throw new Error(`No place called "${asked}" was found. Try the city name alone, or "City, Country".`);
  return { place: found[0], others: [...new Set(found.slice(1).map((r) => r.name))].slice(0, 3) };
}

export async function weather(a: { place?: string; start?: string; end?: string }) {
  const now = today();
  const start = a.start ?? (a.end && a.end < now ? a.end : now);
  const end = a.end ?? (start < now ? now : addDays(start, 2) > addDays(now, FORECAST_DAYS) ? addDays(now, FORECAST_DAYS) : addDays(start, 2));
  if (start > end) throw new Error("start_date is after end_date.");
  if (daysBetween(start, end) + 1 > 31) throw new Error("Ask for at most 31 days at a time.");
  if (start < addDays(now, -PAST_DAYS) || end > addDays(now, FORECAST_DAYS))
    throw new Error(`Weather covers ${PAST_DAYS} days back to ${FORECAST_DAYS} days ahead: ${addDays(now, -PAST_DAYS)} to ${addDays(now, FORECAST_DAYS)}.`);
  const { place, others } = a.place ? await findPlace(a.place) : { place: DUBAI, others: [] as string[] };

  const where = { latitude: String(place.latitude), longitude: String(place.longitude), timezone: "auto" };
  const withNow = start <= now && now <= end;
  const sky = new URLSearchParams({
    ...where, start_date: start, end_date: end,
    daily: "weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,relative_humidity_2m_mean,uv_index_max,precipitation_sum,wind_speed_10m_max",
    ...(withNow && { current: "temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code" }),
  });
  const airEnd = end < addDays(now, AIR_FORECAST_DAYS) ? end : addDays(now, AIR_FORECAST_DAYS);
  const air = new URLSearchParams({ ...where, start_date: start, end_date: airEnd, hourly: "us_aqi,pm2_5,pm10,ozone,dust", ...(withNow && { current: "us_aqi,pm2_5,dust" }) });
  const ask = async (url: string) => {
    const { status, data } = await getJson("Open-Meteo", url);
    if (status !== 200 || data.error) throw new Error(`Open-Meteo refused it: ${data.reason ?? status}`);
    return data;
  };
  const [w, q] = await Promise.allSettled([
    ask(`https://api.open-meteo.com/v1/forecast?${sky}`),
    start <= airEnd ? ask(`https://air-quality-api.open-meteo.com/v1/air-quality?${air}`) : Promise.resolve({} as Json),
  ]);
  if (w.status === "rejected") throw w.reason;

  const d = w.value.daily ?? {};
  const days: Record<string, Json> = {};
  ((d.time ?? []) as string[]).forEach((date, i) => {
    const code = d.weather_code?.[i];
    days[date] = {
      // Sometimes the code says clear on a day with rain. The amount of rain is the safer of the two.
      date, forecast: date > now || undefined, sky: code < 51 && d.precipitation_sum?.[i] >= 1 ? "rain" : SKY[code],
      high_c: round(d.temperature_2m_max?.[i]), low_c: round(d.temperature_2m_min?.[i]), feels_like_high_c: round(d.apparent_temperature_max?.[i]),
      humidity_pct: round(d.relative_humidity_2m_mean?.[i], 0), uv_max: round(d.uv_index_max?.[i]),
      rain_mm: round(d.precipitation_sum?.[i]), wind_max_kmh: round(d.wind_speed_10m_max?.[i]),
    };
  });
  const h = q.status === "fulfilled" ? q.value.hourly ?? {} : {};
  for (const date of Object.keys(days)) {
    const hours = ((h.time ?? []) as string[]).flatMap((t, i) => (t.startsWith(date) ? [i] : []));
    const values = (k: string) => hours.map((i) => h[k]?.[i]).filter((v) => typeof v === "number") as number[];
    const mean = (k: string) => { const v = values(k); return v.length ? round(v.reduce((x, y) => x + y, 0) / v.length) : undefined; };
    if (values("us_aqi").length)
      days[date].air = { us_aqi_max: Math.max(...values("us_aqi")), pm2_5_avg: mean("pm2_5"), pm10_avg: mean("pm10"), ozone_avg: mean("ozone"), dust_avg: mean("dust") };
  }
  const c = w.value.current, ca = q.status === "fulfilled" ? q.value.current : undefined;
  return {
    place: place.name, ...(others.length && { other_places_with_that_name: others }),
    ...(withNow && c && { now: {
      temperature_c: round(c.temperature_2m), feels_like_c: round(c.apparent_temperature), humidity_pct: round(c.relative_humidity_2m, 0),
      wind_kmh: round(c.wind_speed_10m), sky: SKY[c.weather_code], us_aqi: ca?.us_aqi, pm2_5: round(ca?.pm2_5), dust: round(ca?.dust),
    } }),
    days: Object.values(days),
    ...(q.status === "rejected" && { unavailable: { air_quality: String(q.reason?.message ?? q.reason) } }),
    units: "pm2_5, pm10, ozone and dust in µg/m³",
    source: "Weather data by Open-Meteo.com (CC BY 4.0). Air quality is modelled (CAMS), not measured at a station.",
  };
}

// ---- Food facts (Open Food Facts) ----

const FIELDS = "code,product_name,brands,nutriments,serving_size,serving_quantity";
const FOOD_SOURCE = "Open Food Facts (ODbL), written by volunteers. Check against the label when there is one.";
const PER_100 = { calories_kcal: "energy-kcal_100g", protein_g: "proteins_100g", carbs_g: "carbohydrates_100g", fat_g: "fat_100g", fiber_g: "fiber_100g", sugar_g: "sugars_100g" } as const;
type Values = Partial<Record<keyof typeof PER_100, number>>;

const text = (v: unknown, max = 80) => (Array.isArray(v) ? v.join(", ") : typeof v === "string" ? v : "").replace(/\bxx:/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const per100 = (p: Json): Values =>
  Object.fromEntries(Object.entries(PER_100).flatMap(([k, f]) => { const v = p.nutriments?.[f]; const n = v === "" || v == null ? undefined : round(Number(v), 2); return n === undefined ? [] : [[k, n]]; }));
const scale = (v: Values, grams: number): Values => Object.fromEntries(Object.entries(v).map(([k, n]) => [k, round((n * grams) / 100)]));

/** Why these numbers cannot be right, or undefined. Volunteers mix up kJ and kcal, or type 53500 for 53.5. */
function wrong(v: Values): string | undefined {
  const { calories_kcal: kcal, protein_g: p, carbs_g: c, fat_g: f } = v;
  if (Object.values(v).some((n) => n < 0)) return "a value is negative";
  if (kcal !== undefined && kcal > 900) return "more than 900 kcal per 100 g, which not even pure fat has";
  if ([p, c, f].some((n) => n !== undefined && n > 100) || (p ?? 0) + (c ?? 0) + (f ?? 0) > 105) return "more than 100 g of nutrients in 100 g";
  if (kcal !== undefined && p !== undefined && c !== undefined && f !== undefined) {
    const sum = 4 * p + 4 * c + 9 * f;
    // Fiber and alcohol explain small gaps, not large ones.
    if (Math.abs(sum - kcal) > Math.max(40, 0.3 * Math.max(sum, kcal))) return "the calories do not fit the protein, carbs and fat";
  }
}

export async function foodByBarcode(barcode: string, grams?: number) {
  const { status, data } = await getJson("Open Food Facts", `https://world.openfoodfacts.org/api/v3/product/${barcode}?fields=${FIELDS}`);
  const p = data.product as Json | undefined;
  if (status === 404 || !p) return { found: false, barcode, note: "This barcode is not in Open Food Facts. Check the digits, or use the numbers on the label." };
  const values = per100(p), problem = wrong(values);
  const serving = Number(p.serving_quantity) > 0 ? Number(p.serving_quantity) : undefined;
  return {
    found: true, barcode, name: text(p.product_name) || undefined, brand: text(p.brands) || undefined,
    per_100: values,
    ...(serving && { serving: { size: text(p.serving_size, 40), ...scale(values, serving) } }),
    ...(grams && { for_portion: { grams, ...scale(values, grams) } }),
    ...(problem && { warning: `Do not use these numbers: ${problem}. Ask for the label.` }),
    ...(values.calories_kcal === undefined && { warning: "The calories are missing. Ask for the label." }),
    note: "per_100 is per 100 g, or per 100 ml for drinks.", source: FOOD_SOURCE,
  };
}

/** Lower case, no accents, and double letters as one, so "parota" finds "Parotta". */
const words = (s: string) => s.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/(\p{L})\1+/gu, "$1").match(/[\p{L}\p{N}]+/gu) ?? [];
const median = (list: number[]) => { const s = [...list].sort((a, b) => a - b), m = s.length >> 1; return round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2)!; };

export async function foodByName(query: string, grams?: number) {
  // Letters and numbers only: other signs are search commands there.
  const plain = (query.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(" ");
  if (!plain) throw new Error("Give the name of a food.");
  const q = new URLSearchParams({ q: plain, page_size: "50", langs: "en", fields: FIELDS });
  const { status, data } = await getJson("Open Food Facts", `https://search.openfoodfacts.org/search?${q}`);
  if (status !== 200 || !Array.isArray(data.hits)) throw new Error("Open Food Facts could not search for that. Try a simpler name.");
  const wanted = words(query), seen = new Set<string>();
  const good = (data.hits as Json[]).flatMap((p) => {
    const name = text(p.product_name), brand = text(p.brands), values = per100(p);
    const has = new Set(words(`${name} ${brand}`));
    if (!wanted.every((w) => has.has(w))) return [];
    if ([values.calories_kcal, values.protein_g, values.carbs_g, values.fat_g].some((n) => n === undefined) || !values.calories_kcal || wrong(values)) return [];
    const key = `${words(name).join(" ")}|${values.calories_kcal}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ name, brand: brand || undefined, barcode: text(p.code, 14), per_100: values }];
  });
  if (!good.length) return { found: false, query, note: "No good match with complete numbers. Estimate it yourself and mark it (est.)." };
  const typical = Object.fromEntries((Object.keys(PER_100) as (keyof typeof PER_100)[]).flatMap((k) => {
    const list = good.map((g) => g.per_100[k]).filter((n) => n !== undefined);
    return list.length ? [[k, median(list)]] : [];
  })) as Values;
  const kcal = good.map((g) => g.per_100.calories_kcal!).sort((a, b) => a - b);
  // The middle of the list, so that one odd product does not set the range.
  const edge = kcal.length < 8 ? 0 : Math.floor(kcal.length / 4), low = kcal[edge], high = kcal[kcal.length - 1 - edge];
  const warning = good.length < 3 ? "Fewer than 3 products to compare, so this is rough."
    : high > 1.8 * low ? "These products differ a lot, perhaps ready meals and dry mixes. Look at the examples and do not use the typical value as it is." : undefined;
  return {
    found: true, query, products_compared: good.length,
    typical_per_100: typical, calories_range_per_100: [low, high],
    ...(grams && { for_portion: { grams, ...scale(typical, grams) } }),
    // Closest to the middle first, so an odd one out does not lead.
    examples: [...good].sort((a, b) => Math.abs(a.per_100.calories_kcal! - typical.calories_kcal!) - Math.abs(b.per_100.calories_kcal! - typical.calories_kcal!)).slice(0, 5),
    ...(warning && { warning }),
    note: "These are packaged products, so home cooking can differ, mostly in oil. Per 100 g, or per 100 ml for drinks.", source: FOOD_SOURCE,
  };
}
