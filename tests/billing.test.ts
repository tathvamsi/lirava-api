import test from "node:test";
import assert from "node:assert/strict";
import { PLANS, isPlanId } from "../src/services/billing/plans.js";
import { periodOf, resetsAt, limitReachedMessage } from "../src/services/billing/usage.js";

test("period is the UTC calendar month and resets on the 1st of the next", () => {
  const d = new Date(Date.UTC(2026, 11, 31, 23, 59));
  assert.equal(periodOf(d), "2026-12");
  assert.equal(resetsAt(d).toISOString(), "2027-01-01T00:00:00.000Z");
});

test("plan ids are validated", () => {
  assert.ok(isPlanId("pro"));
  assert.ok(!isPlanId("gold"));
  assert.ok(!isPlanId(undefined));
});

test("quotas grow with the plan and the top plan is unlimited", () => {
  assert.ok(PLANS.free.monthlyTokens! < PLANS.starter.monthlyTokens!);
  assert.ok(PLANS.starter.monthlyTokens! < PLANS.pro.monthlyTokens!);
  assert.equal(PLANS.enterprise.monthlyTokens, null);
});

test("limit message names the plan and the reset date", () => {
  const msg = limitReachedMessage({ plan: PLANS.free, limitTokens: 100000, resetsAt: "2027-01-01T00:00:00.000Z" } as any);
  assert.match(msg, /Free plan/);
  assert.match(msg, /1 January/);
});

test("every paid plan keeps a healthy margin at full use", async () => {
  const { costOfTokens } = await import("../src/services/billing/plans.js");
  for (const id of ["starter", "pro"] as const) {
    const p = PLANS[id];
    const margin = 1 - costOfTokens(p.monthlyTokens!) / p.priceInr!;
    assert.ok(margin > 0.8, `${id} margin ${margin}`);
  }
  assert.ok(costOfTokens(PLANS.free.monthlyTokens!) < 5);
});
