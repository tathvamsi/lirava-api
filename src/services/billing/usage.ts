/**
 * Token metering and monthly limits, kept in PostgreSQL.
 *
 *  - `user_plans` holds each user's plan (absent row = the default plan).
 *  - `token_usage` holds one row per user per calendar month (UTC), so a new month starts at zero by itself.
 *
 * If the database cannot be reached the limit is NOT enforced (the answer is still given): a billing
 * outage must not stop a lawyer mid-hearing. The failure is logged.
 */
import { getSql } from "../db/postgres.js";
import { withSchemaLock } from "../db/schema-lock.js";
import { DEFAULT_PLAN, PLANS, WARN_AT, isPlanId, type Plan, type PlanId } from "./plans.js";

let ready: Promise<void> | null = null;
async function table() {
  const sql = getSql();
  if (!sql) return null;
  if (!ready) {
    ready = withSchemaLock(sql, (tx) =>
      tx.unsafe(
        `CREATE TABLE IF NOT EXISTS user_plans (
           user_id    TEXT PRIMARY KEY,
           plan       TEXT NOT NULL,
           updated_at BIGINT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS token_usage (
           user_id           TEXT NOT NULL,
           period            TEXT NOT NULL,
           prompt_tokens     BIGINT NOT NULL DEFAULT 0,
           completion_tokens BIGINT NOT NULL DEFAULT 0,
           requests          INT NOT NULL DEFAULT 0,
           updated_at        BIGINT NOT NULL,
           PRIMARY KEY (user_id, period)
         );`,
      ),
    )
      .then(() => undefined)
      .catch((err) => {
        ready = null;
        throw err;
      });
  }
  await ready;
  return sql;
}

/** "2026-12": the calendar month (UTC) a use is counted in. */
export const periodOf = (at = new Date()) => at.toISOString().slice(0, 7);

/** First instant of the next month (UTC): when the allowance resets. */
export function resetsAt(at = new Date()): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
}

export interface UsageSummary {
  plan: Plan;
  period: string;
  promptTokens: number;
  completionTokens: number;
  usedTokens: number;
  requests: number;
  /** Null when the plan has no limit. */
  limitTokens: number | null;
  remainingTokens: number | null;
  /** 0 to 1+, or null when unlimited. */
  fractionUsed: number | null;
  warn: boolean;
  exceeded: boolean;
  resetsAt: string;
}

export async function getPlanId(userId: string): Promise<PlanId> {
  const sql = await table();
  if (!sql) return DEFAULT_PLAN;
  const [row] = await sql`SELECT plan FROM user_plans WHERE user_id = ${userId}`;
  return isPlanId(row?.plan) ? row.plan : DEFAULT_PLAN;
}

export async function setPlan(userId: string, plan: PlanId): Promise<void> {
  const sql = await table();
  if (!sql) throw new Error("Database is not configured.");
  await sql`
    INSERT INTO user_plans (user_id, plan, updated_at) VALUES (${userId}, ${plan}, ${Date.now()})
    ON CONFLICT (user_id) DO UPDATE SET plan = EXCLUDED.plan, updated_at = EXCLUDED.updated_at`;
}

export async function getUsage(userId: string, at = new Date()): Promise<UsageSummary> {
  const sql = await table();
  const period = periodOf(at);
  const plan = PLANS[sql ? await getPlanId(userId) : DEFAULT_PLAN];
  let prompt = 0;
  let completion = 0;
  let requests = 0;
  if (sql) {
    const [row] = await sql`SELECT prompt_tokens, completion_tokens, requests FROM token_usage WHERE user_id = ${userId} AND period = ${period}`;
    prompt = Number(row?.prompt_tokens ?? 0);
    completion = Number(row?.completion_tokens ?? 0);
    requests = Number(row?.requests ?? 0);
  }
  const used = prompt + completion;
  const limit = plan.monthlyTokens;
  const fraction = limit == null ? null : used / limit;
  return {
    plan,
    period,
    promptTokens: prompt,
    completionTokens: completion,
    usedTokens: used,
    requests,
    limitTokens: limit,
    remainingTokens: limit == null ? null : Math.max(0, limit - used),
    fractionUsed: fraction,
    warn: fraction != null && fraction >= WARN_AT && fraction < 1,
    exceeded: fraction != null && fraction >= 1,
    resetsAt: resetsAt(at).toISOString(),
  };
}

/**
 * Whether this user may ask the model for another answer. Fails open: an unreachable database
 * allows the request. The check happens before an answer starts, so one answer may run past the
 * limit by its own size (it is never cut off halfway); the next one is refused.
 */
export async function checkQuota(userId: string): Promise<UsageSummary | null> {
  try {
    return await getUsage(userId);
  } catch (err) {
    console.warn("[billing] could not read usage, allowing the request:", (err as Error).message);
    return null;
  }
}

/** Adds one model call's tokens to this month's total. Never throws: metering must not break an answer. */
export async function recordUsage(userId: string, promptTokens: number, completionTokens: number): Promise<void> {
  const prompt = Math.max(0, Math.round(promptTokens));
  const completion = Math.max(0, Math.round(completionTokens));
  if (prompt + completion === 0) return;
  try {
    const sql = await table();
    if (!sql) return;
    await sql`
      INSERT INTO token_usage (user_id, period, prompt_tokens, completion_tokens, requests, updated_at)
      VALUES (${userId}, ${periodOf()}, ${prompt}, ${completion}, 1, ${Date.now()})
      ON CONFLICT (user_id, period) DO UPDATE SET
        prompt_tokens = token_usage.prompt_tokens + EXCLUDED.prompt_tokens,
        completion_tokens = token_usage.completion_tokens + EXCLUDED.completion_tokens,
        requests = token_usage.requests + 1,
        updated_at = EXCLUDED.updated_at`;
  } catch (err) {
    console.warn("[billing] could not record usage:", (err as Error).message);
  }
}

/** The message shown in the chat when the month's allowance is used up. */
export function limitReachedMessage(u: UsageSummary): string {
  const date = new Date(u.resetsAt).toLocaleDateString("en-IN", { day: "numeric", month: "long", timeZone: "UTC" });
  return (
    `You have used all ${u.limitTokens?.toLocaleString("en-IN")} tokens in your ${u.plan.name} plan for this month. ` +
    `Your allowance resets on ${date}. To keep working now, upgrade your plan.`
  );
}
