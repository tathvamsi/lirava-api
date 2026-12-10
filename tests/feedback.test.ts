process.env.NODE_ENV = "test";

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { createTestAdmin, createTestUser, type TestUser } from "./helpers.js";
import { listMessages } from "../src/services/chats/store.js";
import { getSql } from "../src/services/db/postgres.js";

const call = (user: TestUser, method: string, body?: unknown) => ({ method, headers: user.headers, body: body === undefined ? undefined : JSON.stringify(body) });

describe("thumbs up / down on answers", () => {
  let alice: TestUser, bob: TestUser, admin: TestUser;
  const conv = `conv_fb_${Date.now()}`;
  let answerId = "", questionId = "";

  before(async () => {
    alice = await createTestUser("fb_alice");
    bob = await createTestUser("fb_bob");
    admin = await createTestAdmin("fb_admin");
    await app.request("/api/conversations", call(alice, "POST", { vakilId: "lirava_master", title: "Feedback test", id: conv }));
    // "Hello" is answered without the model, so this never depends on the LLM being up.
    await app.request("/api/agent/message", call(alice, "POST", { vakilId: "lirava_master", text: "Hello", conversationId: conv }));
    const msgs = await listMessages(conv, alice.id);
    answerId = msgs.find((m) => m.role === "vakil" || m.role === "assistant")!.id;
    questionId = msgs.find((m) => m.role === "user")!.id;
  });

  after(async () => {
    const sql = getSql();
    const ids = [alice?.id, bob?.id, admin?.id].filter(Boolean);
    if (!sql || !ids.length) return;
    await sql`DELETE FROM chat_conversations WHERE user_id::text = ANY(${ids})`.catch(() => undefined);
    await sql`DELETE FROM sessions WHERE user_id::text = ANY(${ids})`.catch(() => undefined);
    await sql`DELETE FROM users WHERE id::text = ANY(${ids})`.catch(() => undefined);
  });

  const put = (user: TestUser, id: string, body: unknown) => app.request(`/api/conversations/${conv}/messages/${id}/feedback`, call(user, "PUT", body));

  it("needs a signed-in user", async () => {
    const res = await app.request(`/api/conversations/${conv}/messages/${answerId}/feedback`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rating: "up" }) });
    assert.equal(res.status, 401);
  });

  it("saves a thumbs up and returns it with the conversation", async () => {
    const res = await put(alice, answerId, { rating: "up" });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).feedback.rating, "up");
    const loaded = await (await app.request(`/api/conversations/${conv}`, { headers: alice.headers })).json();
    assert.equal(loaded.messages.find((m: { id: string }) => m.id === answerId).feedback.rating, "up");
  });

  it("changes to a thumbs down with a reason and comment, keeping one vote per answer", async () => {
    const res = await put(alice, answerId, { rating: "down", reason: "citation", comment: "  Section number was wrong  ", shareContext: false });
    assert.equal(res.status, 200);
    const fb = (await res.json()).feedback;
    assert.deepEqual([fb.rating, fb.reason, fb.comment, fb.shareContext], ["down", "citation", "Section number was wrong", false]);
    const sql = getSql()!;
    const rows = await sql`SELECT rating FROM message_feedback WHERE message_id = ${answerId}`;
    assert.equal(rows.length, 1);
  });

  it("ignores a reason that is not on the list", async () => {
    const res = await put(alice, answerId, { rating: "down", reason: "<script>", comment: "x".repeat(5000) });
    const fb = (await res.json()).feedback;
    assert.equal(fb.reason, null);
    assert.equal(fb.comment.length, 1000);
  });

  it("rejects a bad rating, a question (not an answer), and someone else's answer", async () => {
    assert.equal((await put(alice, answerId, { rating: "meh" })).status, 400);
    assert.equal((await put(alice, questionId, { rating: "up" })).status, 404);
    assert.equal((await put(bob, answerId, { rating: "down" })).status, 404);
    const bobSees = await (await app.request(`/api/conversations/${conv}`, { headers: bob.headers })).json();
    assert.ok(!bobSees.messages?.length);
  });

  it("shows the team the counts and the comment, but not the chat unless it was shared", async () => {
    await put(alice, answerId, { rating: "down", reason: "wrong-law", comment: "Outdated", shareContext: false });
    const res = await app.request("/api/admin/feedback?timeRange=1h", { headers: admin.headers });
    assert.equal(res.status, 200);
    const report = await res.json();
    const mine = report.recent.find((r: { id: string }) => r.id === answerId);
    assert.equal(mine.rating, "down");
    assert.equal(mine.comment, "Outdated");
    assert.equal(mine.shared, null, "the question and answer stay private unless shared");
    assert.ok(report.totals.down >= 1);
    assert.ok(report.reasons.some((r: { reason: string }) => r.reason === "wrong-law"));

    await put(alice, answerId, { rating: "down", reason: "wrong-law", comment: "Outdated", shareContext: true });
    const shared = (await (await app.request("/api/admin/feedback?timeRange=1h", { headers: admin.headers })).json()).recent.find((r: { id: string }) => r.id === answerId);
    assert.equal(shared.shared.question, "Hello");
    assert.ok(shared.shared.answer.length > 0);
  });

  it("is for administrators only", async () => {
    assert.equal((await app.request("/api/admin/feedback", { headers: alice.headers })).status, 403);
  });

  it("clears the vote when the rating is null", async () => {
    const res = await put(alice, answerId, { rating: null });
    assert.equal((await res.json()).feedback, null);
    const loaded = await (await app.request(`/api/conversations/${conv}`, { headers: alice.headers })).json();
    assert.equal(loaded.messages.find((m: { id: string }) => m.id === answerId).feedback, null);
  });
});
