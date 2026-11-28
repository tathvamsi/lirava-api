import { test, before, after } from "node:test";
import assert from "node:assert";
import app from "../src/index.js";
import { config } from "../src/config.js";
import { createTestUser } from "./helpers.js";
import { startMockLlm, type MockLlm } from "./mock-llm.js";

// The route answers with a real model and refuses to invent text when none is reachable (503). The test must not depend on whatever
// model server the machine's .env names (it may be down), so the model is a local stand-in, as in the other suites.
let mock: MockLlm;
before(async () => {
  mock = await startMockLlm();
  config.customLlmBaseUrl = mock.url;
  config.upstreamTimeoutMs = 5000;
});
after(async () => {
  await mock.close();
});

test("Legal answers need a signed-in user", async () => {
  const res = await app.request("/api/legal/answer", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: "What is Section 482 of BNSS?" }),
  });
  assert.strictEqual(res.status, 401);
});

test("Legal Answer API via soli-backend", async () => {
  const user = await createTestUser("legal");
  const res = await app.request("/api/legal/answer", {
    method: "POST",
    headers: user.headers,
    body: JSON.stringify({
      question: "What is Section 482 of BNSS?",
    }),
  });

  assert.strictEqual(res.status, 200, "Should return 200 OK");
  const data = await res.json();
  assert.ok(data.answer, "Should contain answer text");
  assert.ok(Array.isArray(data.citations), "Should contain citations array");
  assert.ok(data.confidence > 0, "Should have positive confidence");
});
