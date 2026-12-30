import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import * as health from "./health.js";
import { authenticate, baseUrl } from "./oauth.js";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d), "Not a real date");
const range = {
  start_date: date.optional().describe("First day, YYYY-MM-DD. Default: 6 days before end_date."),
  end_date: date.optional().describe("Last day, inclusive, YYYY-MM-DD. Default: today."),
};

function resolve(a: { start_date?: string; end_date?: string }, maxDays: number) {
  const end = a.end_date ?? health.today();
  const start = a.start_date ?? health.addDays(end, -6);
  if (start > end) throw new Error("start_date is after end_date.");
  if (health.daysBetween(start, end) + 1 > maxDays) throw new Error(`Ask for at most ${maxDays} days at a time.`);
  return { start, end };
}

async function reply(work: () => Promise<Record<string, unknown>>) {
  try {
    const data = { today: health.today(), timezone: health.TZ(), ...(await work()) };
    return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
  } catch (e) {
    return { isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : "Unknown error" }] };
  }
}

function build(token: string): McpServer {
  const server = new McpServer(
    { name: "fitbit-air", version: "1.0.0" },
    {
      instructions:
        "Read-only access to the user's own Fitbit data. Start with get_daily_summary for trends. A missing value means nothing was recorded, not zero. Data is as fresh as the last sync from the phone app.",
    },
  );
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  server.registerTool("get_daily_summary", {
    title: "Daily summary",
    description: "One row per day: steps, distance, calories, active zone minutes, sleep, resting heart rate, HRV, SpO2, breathing rate and skin temperature. Days with no data are left out. so_far marks today, whose totals are still growing, so leave it out of averages. Up to 90 days.",
    inputSchema: range, annotations: readOnly,
  }, (a) => reply(async () => { const { start, end } = resolve(a, 90); return health.dailySummary(token, start, end); }));

  server.registerTool("get_sleep", {
    title: "Sleep",
    description: "Each sleep and nap with bedtime, wake time and minutes in each stage. Dated by the day you woke up. Up to 90 days.",
    inputSchema: range, annotations: readOnly,
  }, (a) => reply(async () => { const { start, end } = resolve(a, 90); return { sleep: await health.sleep(token, start, end) }; }));

  server.registerTool("get_workouts", {
    title: "Workouts",
    description: "Each exercise session with id, duration, distance, calories and average heart rate. Up to 90 days.",
    inputSchema: range, annotations: readOnly,
  }, (a) => reply(async () => { const { start, end } = resolve(a, 90); return { workouts: await health.workouts(token, start, end) }; }));

  server.registerTool("get_heart_rate", {
    title: "Heart rate through the day",
    description: "Average, minimum and maximum heart rate across one day, in fixed time windows.",
    inputSchema: {
      date: date.optional().describe("YYYY-MM-DD. Default: today."),
      window_minutes: z.number().int().min(1).max(240).default(30).describe("Size of each time window in minutes."),
    },
    annotations: readOnly,
  }, (a) => reply(async () => { const d = a.date ?? health.today(); return { date: d, heart_rate: await health.heartRate(token, d, a.window_minutes) }; }));

  server.registerTool("get_workout_route", {
    title: "Workout route",
    description: "GPS track of one workout: position, altitude, distance and heart rate. This is exact location data, so use it only when the user asks about a route, pace along it, or place. Take the id from get_workouts, where has_gps is true.",
    inputSchema: {
      workout_id: z.string().regex(/^[\w-]{1,63}$/),
      max_points: z.number().int().min(2).max(500).default(100),
    },
    annotations: readOnly,
  }, (a) => reply(() => health.route(token, a.workout_id, a.max_points)));

  server.registerTool("get_nutrition", {
    title: "Food and water",
    description: "Food and water the user logged by hand, with totals per day. Only covers what was logged, so a low total may mean missing entries. Up to 31 days.",
    inputSchema: range, annotations: readOnly,
  }, (a) => reply(async () => { const { start, end } = resolve(a, 31); return health.nutrition(token, start, end); }));

  server.registerTool("get_mindfulness", {
    title: "Mindfulness",
    description: "Meditation and guided breathing sessions with duration and heart rate at the start and end. Up to 90 days.",
    inputSchema: range, annotations: readOnly,
  }, (a) => reply(async () => { const { start, end } = resolve(a, 90); return { sessions: await health.mindfulness(token, start, end) }; }));

  server.registerTool("get_raw_data", {
    title: "Raw data",
    description: "Raw readings of one type, for detail the other tools do not give. Up to 7 days, or 90 for the daily-* types.",
    inputSchema: {
      data_type: z.enum([...health.DAILY, ...health.INTERVAL, ...health.SAMPLE]),
      ...range,
      limit: z.number().int().min(1).max(1000).default(200),
    },
    annotations: readOnly,
  }, (a) => reply(async () => {
    const { start, end } = resolve(a, a.data_type.startsWith("daily-") ? 90 : 7);
    return { data_type: a.data_type, ...(await health.points(token, a.data_type, start, end, a.limit)) };
  }));

  return server;
}

export async function handleMcp(req: Request): Promise<Response> {
  const token = await authenticate(req);
  if (!token)
    return Response.json({ error: "invalid_token" }, {
      status: 401,
      headers: { "www-authenticate": `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource/mcp"` },
    });
  // Stateless: a new server per request, no event stream to subscribe to.
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const server = build(token);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(req);
}
