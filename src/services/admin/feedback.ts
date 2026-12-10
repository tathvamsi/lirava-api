import { pgData } from "../data/pg.js";
import { initChatStore } from "../chats/store.js";

export interface FeedbackReport {
  totals: { up: number; down: number; rated: number; positivePercent: number | null; answers: number; ratedPercent: number | null };
  reasons: Array<{ reason: string; count: number }>;
  timeSeries: Array<{ bucket: string; up: number; down: number }>;
  recent: Array<{
    id: string;
    rating: "up" | "down";
    reason: string | null;
    comment: string | null;
    at: string;
    person: { name: string; email: string };
    vakilId: string;
    conversationId: string;
    /** Only present when the lawyer chose to share the chat with the team. */
    shared: { question: string; answer: string } | null;
  }>;
}

const RANGES: Record<string, { ms: number; bucketMs: number }> = {
  "1h": { ms: 3600_000, bucketMs: 5 * 60_000 },
  "24h": { ms: 24 * 3600_000, bucketMs: 3600_000 },
  "7d": { ms: 7 * 24 * 3600_000, bucketMs: 24 * 3600_000 },
  "30d": { ms: 30 * 24 * 3600_000, bucketMs: 24 * 3600_000 },
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);

/**
 * What lawyers said about the answers: thumbs up and down, why, and any comment. Pilot users only (administrators and
 * the team's own test accounts are excluded, as in the other analytics). A lawyer's question and the answer are
 * included only for votes where they ticked "share this chat"; everything else stays private to them.
 */
export async function getFeedbackReport(timeRange: string = "24h", limit = 50): Promise<FeedbackReport> {
  await initChatStore(); // makes sure the feedback table exists
  const range = RANGES[timeRange] ?? RANGES["24h"];
  const since = Date.now() - range.ms;
  const sql = await pgData();
  const [totals, answers, reasons, series, recent] = await Promise.all([
    sql`
      SELECT COUNT(*) FILTER (WHERE f.rating = 'up')::int AS up, COUNT(*) FILTER (WHERE f.rating = 'down')::int AS down
      FROM message_feedback f INNER JOIN users u ON u.id::text = f.user_id AND u.role = 'user'
      WHERE f.updated_at >= ${since}`,
    sql`
      SELECT COUNT(*)::int AS n FROM chat_messages cm INNER JOIN users u ON u.id::text = cm.user_id AND u.role = 'user'
      WHERE cm.role = 'vakil' AND cm.created_at >= ${since}`,
    sql`
      SELECT COALESCE(f.reason, 'none') AS reason, COUNT(*)::int AS n
      FROM message_feedback f INNER JOIN users u ON u.id::text = f.user_id AND u.role = 'user'
      WHERE f.rating = 'down' AND f.updated_at >= ${since} GROUP BY 1 ORDER BY n DESC`,
    sql`
      SELECT (f.updated_at / ${range.bucketMs})::bigint * ${range.bucketMs} AS bucket,
        COUNT(*) FILTER (WHERE f.rating = 'up')::int AS up, COUNT(*) FILTER (WHERE f.rating = 'down')::int AS down
      FROM message_feedback f INNER JOIN users u ON u.id::text = f.user_id AND u.role = 'user'
      WHERE f.updated_at >= ${since} GROUP BY 1 ORDER BY 1`,
    sql`
      SELECT f.message_id, f.rating, f.reason, f.comment, f.updated_at, f.vakil_id, f.conversation_id, f.share_context,
        u.name, u.email,
        CASE WHEN f.share_context THEN m.text END AS answer,
        CASE WHEN f.share_context THEN (
          SELECT p.text FROM chat_messages p WHERE p.conversation_id = f.conversation_id AND p.role = 'user' AND p.created_at < m.created_at
          ORDER BY p.created_at DESC LIMIT 1) END AS question
      FROM message_feedback f
      INNER JOIN users u ON u.id::text = f.user_id AND u.role = 'user'
      INNER JOIN chat_messages m ON m.id = f.message_id
      WHERE f.updated_at >= ${since}
      ORDER BY f.updated_at DESC LIMIT ${limit}`,
  ]);
  const up = Number(totals[0]?.up ?? 0), down = Number(totals[0]?.down ?? 0), rated = up + down, answerCount = Number(answers[0]?.n ?? 0);
  return {
    totals: {
      up, down, rated,
      positivePercent: rated ? Math.round((up / rated) * 100) : null,
      answers: answerCount,
      ratedPercent: answerCount ? Math.min(100, Math.round((rated / answerCount) * 100)) : null,
    },
    reasons: reasons.map((r) => ({ reason: String(r.reason), count: Number(r.n) })),
    timeSeries: series.map((r) => ({
      bucket: new Date(Number(r.bucket)).toISOString().slice(range.bucketMs >= 86_400_000 ? 5 : 11, range.bucketMs >= 86_400_000 ? 10 : 16),
      up: Number(r.up), down: Number(r.down),
    })),
    recent: recent.map((r) => ({
      id: String(r.message_id),
      rating: r.rating,
      reason: r.reason ?? null,
      comment: r.comment ?? null,
      at: new Date(Number(r.updated_at)).toISOString(),
      person: { name: String(r.name ?? ""), email: String(r.email ?? "") },
      vakilId: String(r.vakil_id),
      conversationId: String(r.conversation_id),
      shared: r.share_context ? { question: clip(String(r.question ?? ""), 600), answer: clip(String(r.answer ?? ""), 1200) } : null,
    })),
  };
}
