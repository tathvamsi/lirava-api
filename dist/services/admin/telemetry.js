import { pgData } from "../data/pg.js";
const RANGES = {
    "1h": { ms: 3600_000, bucketMs: 5 * 60_000 },
    "24h": { ms: 24 * 3600_000, bucketMs: 3600_000 },
    "7d": { ms: 7 * 24 * 3600_000, bucketMs: 24 * 3600_000 },
    "30d": { ms: 30 * 24 * 3600_000, bucketMs: 24 * 3600_000 },
};
/**
 * What the system actually did: prompts and answers counted from stored chats. "Active now" means a user with
 * chat activity in the last 15 minutes; sessions do not have a heartbeat column, so a valid session is reported
 * separately and is not presented as proof that someone is currently looking at the app.
 */
export async function getTelemetryMetrics(timeRange = "24h", orgId) {
    const range = RANGES[timeRange] ?? RANGES["24h"];
    const since = Date.now() - range.ms;
    const activeSince = Date.now() - 15 * 60_000;
    const sql = await pgData();
    const [rows, userRow, activeRow, sessionRow, usageRow, allTimeRow, topRows] = await Promise.all([
        sql `
      SELECT
        (cm.created_at / ${range.bucketMs})::bigint * ${range.bucketMs} AS bucket,
        COUNT(*) FILTER (WHERE cm.role = 'vakil')::int AS answers,
        COUNT(*) FILTER (WHERE cm.role = 'user')::int AS prompts,
        COUNT(DISTINCT cm.user_id)::int AS active_users
      FROM chat_messages cm
      INNER JOIN users u ON u.id::text = cm.user_id AND u.role = 'user'
      WHERE cm.created_at >= ${since}
      GROUP BY 1 ORDER BY 1`,
        sql `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE created_at >= NOW() - (${range.ms} * INTERVAL '1 millisecond'))::int AS new_in_range, (SELECT MAX(s.created_at) FROM sessions s INNER JOIN users su ON su.id = s.user_id WHERE su.role = 'user') AS last_login FROM users WHERE role = 'user'`,
        sql `SELECT COUNT(DISTINCT cm.user_id)::int AS n FROM chat_messages cm INNER JOIN users u ON u.id::text = cm.user_id AND u.role = 'user' WHERE cm.created_at >= ${activeSince} AND cm.user_id <> ''`,
        sql `SELECT COUNT(DISTINCT user_id)::int AS n FROM sessions s INNER JOIN users u ON u.id = s.user_id WHERE s.expires_at > NOW() AND u.role = 'user'`,
        sql `SELECT COUNT(*) FILTER (WHERE role = 'user')::int AS prompts, COUNT(*) FILTER (WHERE role = 'vakil')::int AS answers FROM chat_messages WHERE created_at >= ${since}`,
        sql `SELECT COUNT(*) FILTER (WHERE role = 'user')::int AS prompts, COUNT(*) FILTER (WHERE role = 'vakil')::int AS answers FROM chat_messages`,
        sql `
      SELECT
        u.id, u.name, u.email,
        COUNT(cm.id) FILTER (WHERE cm.role = 'user' AND cm.created_at >= ${since})::int AS prompts,
        COUNT(cm.id) FILTER (WHERE cm.role = 'vakil' AND cm.created_at >= ${since})::int AS answers,
        COUNT(DISTINCT c.id) FILTER (WHERE c.updated_at >= ${since})::int AS conversations,
        MAX(cm.created_at) AS last_activity,
        (SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_login
      FROM users u
      LEFT JOIN chat_messages cm ON cm.user_id = u.id::text
      LEFT JOIN chat_conversations c ON c.user_id = u.id::text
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
            lastLogin: userRow[0]?.last_login == null ? null : new Date(userRow[0].last_login).toISOString(),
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
            lastLogin: r.last_login == null ? null : new Date(r.last_login).toISOString(),
        })),
    };
}
