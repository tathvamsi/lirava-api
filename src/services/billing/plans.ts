/**
 * Plans and their monthly token allowances, priced from what Sarvam charges us.
 *
 * Sarvam rate card (docs.sarvam.ai/api/pricing, read 2026-12-12), INR per 1M tokens, excluding GST:
 *   sarvam-105b   input 10   cached input 0.25   output 25   (introductory pricing, valid only through 2026)
 * Reasoning tokens are billed as output. The page gives no price for 2027.
 *
 * Cost model: an answer is roughly 6,000 prompt + 1,200 answer tokens (about 7,200). At the rates above
 * that is about INR 12.5 per 1M tokens blended. We plan on COST_PER_MILLION = 15 to leave room for
 * reasoning tokens and the model calls that are not metered yet (translation, summaries, case files).
 *
 * DRAFT PRICES: edit PLANS to change them; nothing else hard-codes a quota.
 */
export const SARVAM_RATES_INR_PER_M = { input: 10, cachedInput: 0.25, output: 25 } as const;

/** Planning cost of 1M metered tokens, in INR, including a safety margin. */
export const COST_PER_MILLION_INR = 15;

export const costOfTokens = (tokens: number) => (tokens / 1_000_000) * COST_PER_MILLION_INR;

export type PlanId = "free" | "starter" | "pro" | "enterprise";

export interface Plan {
  id: PlanId;
  name: string;
  /** Monthly price in INR, excluding GST. Null means "talk to us". */
  priceInr: number | null;
  /** Tokens (prompt + answer) per calendar month. Null means no limit. */
  monthlyTokens: number | null;
  /** About how many answers that is, for display only. */
  approxAnswers: number | null;
}

export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", name: "Free", priceInr: 0, monthlyTokens: 150_000, approxAnswers: 20 },
  starter: { id: "starter", name: "Starter", priceInr: 499, monthlyTokens: 3_000_000, approxAnswers: 430 },
  pro: { id: "pro", name: "Pro", priceInr: 1499, monthlyTokens: 12_000_000, approxAnswers: 1700 },
  enterprise: { id: "enterprise", name: "Firm", priceInr: null, monthlyTokens: null, approxAnswers: null },
};

export const DEFAULT_PLAN: PlanId = "free";

/** Warn the user once their month's use passes this share of the allowance. */
export const WARN_AT = 0.8;

export const isPlanId = (value: unknown): value is PlanId => typeof value === "string" && value in PLANS;
