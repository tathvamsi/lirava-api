import { pgData } from "../data/pg.js";
import { initAnalyticsStore } from "./analytics-store.js";

export interface TelemetryReport {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  errorRatePercentage: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  tokenSource: string;
  isEstimated: boolean;
  avgLatencyMs: number | null;
  avgTtftMs: number | null;
  ttftAvailable: boolean;
  byModel: Record<string, { requests: number; promptTokens: number; completionTokens: number; totalTokens: number; avgLatencyMs: number }>;
  byOrg: Record<string, { requests: number; promptTokens: number; completionTokens: number; totalTokens: number; failures: number }>;
  byApiKey: Record<string, { requests: number; promptTokens: number; completionTokens: number; totalTokens: number }>;
  timeSeries: Array<{ bucket: string; requests: number; prompts: number; activeUsers: number; tokens: number; errors: number }>;
  users: {
    total: number;
    newInRange: number;
    activeNow: number;
    activeWindowMinutes: number;
    signedInSessions: number;
    lastLogin: string | null;
  };
  usage: {
    prompts: number;
    aiResponses: number;
    allTimePrompts: number;
    allTimeAiResponses: number;
    tokenSource: string;
    tokensAvailable: boolean;
  };
  topUsers: Array<{
    id: string;
    name: string;
    email: string;
    prompts: number;
    aiResponses: number;
    conversations: number;
    lastActivity: string | null;
    lastLogin: string | null;
  }>;
}

const RANGES: Record<string, { ms: number; bucketMs: number }> = {
  "1h": { ms: 3600_000, bucketMs: 5 * 60_000 },
  "24h": { ms: 24 * 3600_000, bucketMs: 3600_000 },
  "7d": { ms: 7 * 24 * 3600_000, bucketMs: 24 * 3600_000 },
  "30d": { ms: 30 * 24 * 3600_000, bucketMs: 24 * 3600_000 },
};

/**
 * What the system actually did: prompts, answers and sign-ins counted from analytics_events. "Active now" means a
 * user with chat activity in the last 15 minutes; sessions do not have a heartbeat column, so a valid session is reported
 * separately and is not presented as proof that someone is currently looking at the app.
 */
export async function getTelemetryMetrics(timeRange: string = "24h", orgId?: string): Promise<TelemetryReport> {
  const range = RANGES[timeRange] ?? RANGES["24h"];
  const since = Date.now() - range.ms;
  const activeSince = Date.now() - 15 * 60_000;
  const sql = await pgData();
  await initAnalyticsStore();
  const [rows, userRow, activeRow, sessionRow, usageRow, allTimeRow, topRows] = await Promise.all([
    sql`
      SELECT
        (e.created_at / ${range.bucketMs})::bigint * ${range.bucketMs} AS bucket,
        COUNT(*) FILTER (WHERE e.event = 'answer')::int AS answers,
        COUNT(*) FILTER (WHERE e.event = 'prompt')::int AS prompts,
        COUNT(DISTINCT e.user_id)::int AS active_users
      FROM analytics_events e
      INNER JOIN users u ON u.id::text = e.user_id AND u.role = 'user'
      WHERE e.created_at >= ${since} AND e.event <> 'login'
      GROUP BY 1 ORDER BY 1`,
    sql`
      SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE u.created_at >= NOW() - (${range.ms} * INTERVAL '1 millisecond'))::int AS new_in_range,
        (SELECT MAX(e.created_at) FROM analytics_events e INNER JOIN users eu ON eu.id::text = e.user_id AND eu.role = 'user' WHERE e.event = 'login') AS last_login
      FROM users u WHERE u.role = 'user'`,
    sql`SELECT COUNT(DISTINCT e.user_id)::int AS n FROM analytics_events e INNER JOIN users u ON u.id::text = e.user_id AND u.role = 'user' WHERE e.created_at >= ${activeSince} AND e.event <> 'login'`,
    sql`SELECT COUNT(DISTINCT user_id)::int AS n FROM sessions s INNER JOIN users u ON u.id = s.user_id WHERE s.expires_at > NOW() AND u.role = 'user'`,
    sql`SELECT COUNT(*) FILTER (WHERE e.event = 'prompt')::int AS prompts, COUNT(*) FILTER (WHERE e.event = 'answer')::int AS answers FROM analytics_events e INNER JOIN users u ON u.id::text = e.user_id AND u.role = 'user' WHERE e.created_at >= ${since}`,
    sql`SELECT COUNT(*) FILTER (WHERE e.event = 'prompt')::int AS prompts, COUNT(*) FILTER (WHERE e.event = 'answer')::int AS answers FROM analytics_events e INNER JOIN users u ON u.id::text = e.user_id AND u.role = 'user'`,
    // Chats are counted apart from events: joining both at once would multiply one count by the other.
    sql`
      SELECT
        u.id, u.name, u.email,
        COUNT(e.id) FILTER (WHERE e.event = 'prompt' AND e.created_at >= ${since})::int AS prompts,
        COUNT(e.id) FILTER (WHERE e.event = 'answer' AND e.created_at >= ${since})::int AS answers,
        (SELECT COUNT(*)::int FROM chat_conversations c WHERE c.user_id = u.id::text AND c.updated_at >= ${since}) AS conversations,
        MAX(e.created_at) FILTER (WHERE e.event <> 'login') AS last_activity,
        MAX(e.created_at) FILTER (WHERE e.event = 'login') AS last_login
      FROM users u
      LEFT JOIN analytics_events e ON e.user_id = u.id::text
      WHERE u.role = 'user'
      GROUP BY u.id, u.name, u.email
      ORDER BY answers DESC, prompts DESC, last_activity DESC NULLS LAST
      LIMIT 10`,
  ]);
  const timeSeries = rows.map((r) => ({
    bucket: new Date(Number(r.bucket)).toISOString().slice(range.bucketMs >= 86_400_000 ? 5 : 11, range.bucketMs >= 86_400_000 ? 10 : 16),
    requests: Number(r.answers),
    prompts: Number(r.prompts),
    activeUsers: Number(r.active_users),
    tokens: 0,
    errors: 0,
  }));
  const total = timeSeries.reduce((sum, p) => sum + p.requests, 0);

  return {
    totalRequests: total,
    successfulRequests: total,
    failedRequests: 0,
    errorRatePercentage: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalTokens: 0,
    tokenSource: "not recorded",
    isEstimated: true,
    avgLatencyMs: null,
    avgTtftMs: null,
    ttftAvailable: false,
    byModel: {},
    byOrg: { [orgId || "org-legal-corp"]: { requests: total, promptTokens: 0, completionTokens: 0, totalTokens: 0, failures: 0 } },
    byApiKey: {},
    timeSeries,
    users: {
      total: Number(userRow[0]?.total ?? 0),
      newInRange: Number(userRow[0]?.new_in_range ?? 0),
      activeNow: Number(activeRow[0]?.n ?? 0),
      activeWindowMinutes: 15,
      signedInSessions: Number(sessionRow[0]?.n ?? 0),
      lastLogin: userRow[0]?.last_login == null ? null : new Date(Number(userRow[0].last_login)).toISOString(),
    },
    usage: {
      prompts: Number(usageRow[0]?.prompts ?? 0),
      aiResponses: Number(usageRow[0]?.answers ?? 0),
      allTimePrompts: Number(allTimeRow[0]?.prompts ?? 0),
      allTimeAiResponses: Number(allTimeRow[0]?.answers ?? 0),
      tokenSource: "not recorded by the model provider",
      tokensAvailable: false,
    },
    topUsers: topRows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      email: String(r.email),
      prompts: Number(r.prompts ?? 0),
      aiResponses: Number(r.answers ?? 0),
      conversations: Number(r.conversations ?? 0),
      lastActivity: r.last_activity == null ? null : new Date(Number(r.last_activity)).toISOString(),
      lastLogin: r.last_login == null ? null : new Date(Number(r.last_login)).toISOString(),
    })),
  };
}
