process.env.NODE_ENV = "test";

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { createTestAdmin, createTestUser, type TestUser } from "./helpers.js";
import { initAnalyticsStore } from "../src/services/admin/analytics-store.js";
import { getSql } from "../src/services/db/postgres.js";

const call = (user: TestUser, method: string, body?: unknown) => ({ method, headers: user.headers, body: body === undefined ? undefined : JSON.stringify(body) });

describe("analytics events", () => {
  let user: TestUser, admin: TestUser;
  const conv = `conv_an_${Date.now()}`;

  const counts = async () => {
    const rows = await getSql()!`SELECT event, COUNT(*)::int AS n FROM analytics_events WHERE user_id = ${user.id} GROUP BY event`;
    return Object.fromEntries(rows.map((r) => [r.event, r.n]));
  };

  before(async () => {
    await initAnalyticsStore();
    user = await createTestUser("an_user");
    admin = await createTestAdmin("an_admin");
    await app.request("/api/conversations", call(user, "POST", { vakilId: "lirava_master", title: "Analytics test", id: conv }));
    // "Hello" is answered without the model, so this never depends on the LLM being up.
    await app.request("/api/agent/message", call(user, "POST", { vakilId: "lirava_master", text: "Hello", conversationId: conv }));
  });

  after(async () => {
    const sql = getSql();
    const ids = [user?.id, admin?.id].filter(Boolean);
    if (!sql || !ids.length) return;
    await sql`DELETE FROM chat_conversations WHERE user_id::text = ANY(${ids})`.catch(() => undefined);
    await sql`DELETE FROM sessions WHERE user_id::text = ANY(${ids})`.catch(() => undefined);
    await sql`DELETE FROM users WHERE id::text = ANY(${ids})`.catch(() => undefined);
    await sql`DELETE FROM analytics_events WHERE user_id = ANY(${ids})`.catch(() => undefined);
  });

  it("records the sign-in, the question and the answer", async () => {
    assert.deepEqual(await counts(), { login: 1, prompt: 1, answer: 1 });
  });

  it("keeps the history after the chat and the session are gone", async () => {
    await getSql()!`DELETE FROM chat_conversations WHERE id = ${conv}`;
    await getSql()!`DELETE FROM sessions WHERE user_id::text = ${user.id}`;
    assert.deepEqual(await counts(), { login: 1, prompt: 1, answer: 1 });

    const report: any = await (await app.request("/api/admin/analytics?timeRange=1h", { headers: admin.headers })).json();
    const row = report.topUsers.find((u: { id: string }) => u.id === user.id);
    // Only the ten busiest are listed, so the row can be absent on a database that holds many users.
    if (row) {
      assert.equal(row.prompts, 1);
      assert.equal(row.aiResponses, 1);
      assert.ok(row.lastLogin);
    }
    assert.ok(report.usage.prompts >= 1 && report.usage.aiResponses >= 1);
  });
});
