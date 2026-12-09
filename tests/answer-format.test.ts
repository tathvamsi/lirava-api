process.env.NODE_ENV = "test";

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { startMockLlm, type MockLlm } from "./mock-llm.js";
import { createTestUser, type TestUser } from "./helpers.js";
import { ANSWER_FORMAT, NOTHING_MATCHED_GAP, answerFormatSection, withNothingMatchedGap } from "../src/services/agent/answer-format.js";

let mock: MockLlm;
before(async () => {
  mock = await startMockLlm();
  config.customLlmBaseUrl = mock.url;
  config.upstreamTimeoutMs = 3000;
});
after(async () => {
  await mock.close();
});

const appPromise = () => import("../src/index.js").then((m) => m.default);
type App = Awaited<ReturnType<typeof appPromise>>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const post = (user: TestUser, body: unknown) => ({ method: "POST", headers: user.headers, body: JSON.stringify(body) });

async function waitForAnswer(app: App, user: TestUser, convId: string, count: number) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const body = await (await app.request(`/api/conversations/${convId}`, { headers: user.headers })).json();
    if (body.messages.length >= count) return;
    await sleep(300);
  }
  throw new Error("the answer did not arrive");
}

describe("the answer format", () => {
  it("is added for an answer to a question and left out for a document or plan", () => {
    assert.equal(answerFormatSection(null), ANSWER_FORMAT);
    assert.equal(answerFormatSection("document"), null);
    assert.equal(answerFormatSection("plan"), null);
  });

  it("adds the nothing-matched gap to an answer in the format, once, and leaves any other answer alone", () => {
    const answer = "Bottom line: Three years.\n\nThe period is three years.";
    const withGap = withNothingMatchedGap(answer);
    assert.equal(withGap, `${answer}\n\nGaps: ${NOTHING_MATCHED_GAP}`);
    assert.equal(withNothingMatchedGap(withGap), withGap, "not added twice");
    assert.equal(withNothingMatchedGap("Bottom line: Yes.\nGaps: No order is on file.").endsWith(NOTHING_MATCHED_GAP), true, "kept after the model's own gaps");
    assert.equal(withNothingMatchedGap("Hello. How can I help?"), "Hello. How can I help?", "a reply that is not in the format is not changed");
    assert.equal(withNothingMatchedGap(""), "");
  });

  it("names the three labels the web app reads, with an example", () => {
    for (const label of ["Bottom line:", "Gaps:", "Next move:"]) assert.ok(ANSWER_FORMAT.includes(label), `${label} is in the instruction`);
    assert.match(ANSWER_FORMAT, /Example:/);
    assert.match(ANSWER_FORMAT, /greeting/i, "it says not to use the format for a greeting");
  });

  it("reaches the model with a question", { timeout: 120000 }, async () => {
    const app = await appPromise();
    const user = await createTestUser("answer_format");
    const conv = `conv_format_${Date.now()}`;
    const created = await app.request("/api/conversations", post(user, { vakilId: "lirava_master", id: conv }));
    assert.equal(created.status, 200);

    mock.requests.length = 0;
    await app.request("/api/agent/message", post(user, { vakilId: "lirava_master", text: "What is the limitation for a cheque bounce complaint?", conversationId: conv, background: true }));
    await waitForAnswer(app, user, conv, 2);

    const system = mock.requests.at(-1)!.system;
    assert.match(system, /ANSWER FORMAT/);
    assert.match(system, /Bottom line:/);
    assert.match(system, /Gaps:/);
  });
});
