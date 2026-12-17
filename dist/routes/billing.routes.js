import { Hono } from "hono";
import { requireAuth } from "../middleware/auth.js";
import { getUsage } from "../services/billing/usage.js";
import { PLANS } from "../services/billing/plans.js";
export const billingRoutes = new Hono();
billingRoutes.use("*", requireAuth);
/** This user's plan and token use for the current month, for the usage meter. */
billingRoutes.get("/usage", async (c) => {
    const u = await getUsage(c.get("user").id);
    return c.json({
        plan: u.plan,
        period: u.period,
        usedTokens: u.usedTokens,
        promptTokens: u.promptTokens,
        completionTokens: u.completionTokens,
        requests: u.requests,
        limitTokens: u.limitTokens,
        remainingTokens: u.remainingTokens,
        fractionUsed: u.fractionUsed,
        warn: u.warn,
        exceeded: u.exceeded,
        resetsAt: u.resetsAt,
    });
});
/** The plans a user can choose from (draft prices; see services/billing/plans.ts). */
billingRoutes.get("/plans", (c) => c.json({ plans: Object.values(PLANS) }));
