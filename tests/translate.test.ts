process.env.NODE_ENV = "test";

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { startMockLlm, type MockLlm } from "./mock-llm.js";
import { createTestUser, type TestUser } from "./helpers.js";
import { clearTranslationCache, needsTranslation, scriptOf, translateToEnglish } from "../src/services/legal/translate.js";
import { retrieveLegalContext } from "../src/services/legal/rag.js";
import { onEvent } from "../src/services/bus/index.js";

// A Kannada question about a loan. The mock model translates anything containing the Kannada word for "loan" into the limitation question below.
const KANNADA_LOAN = "ಸಾಲ ವಾಪಸಾತಿ ಸಮಯ ಮಿತಿ ಎಷ್ಟು";
const LIMITATION_EN = "What is the limitation period for filing a suit to recover money lent?";
const TRANSLATOR = "You translate a lawyer's message into English";

let mock: MockLlm;
const realBase = config.customLlmBaseUrl;
before(async () => {
  mock = await startMockLlm();
  config.customLlmBaseUrl = mock.url;
  config.upstreamTimeoutMs = 5000;
});
after(async () => {
  config.customLlmBaseUrl = realBase;
  await mock.close();
});

const translatorCalls = () => mock.requests.filter((r) => r.system.includes(TRANSLATOR)).length;

describe("which messages need translating", () => {
  it("recognises the scripts of the Indian languages and others", () => {
    assert.equal(scriptOf(KANNADA_LOAN), "Kannada");
    assert.equal(scriptOf("சொத்து பிரச்சினை"), "Tamil");
    assert.equal(scriptOf("ఆస్తి గొడవ"), "Telugu");
    assert.equal(scriptOf("अग्रिम जमानत का आवेदन"), "Hindi or Marathi (Devanagari)");
    assert.equal(scriptOf("What is Section 482 BNSS?"), null);
  });

  it("a mostly-English message with a word in another script is not treated as being in that script", () => {
    assert.equal(scriptOf("Draft a bail application for ಸಾಲ matter before the High Court of Karnataka"), null);
  });

  it("does not mistake a repeated filler, a list or a pasted table for a language", () => {
    assert.equal(needsTranslation(`Question 3: ${"facts ".repeat(450)}(the client is Ram Kumar)`).needed, false);
    assert.equal(needsTranslation("Ram Ram Ram Ram Ram Ram Ram Ram").needed, false);
  });

  it("asks for a translation of a message in another script, or in another language written in Latin letters", () => {
    assert.deepEqual(needsTranslation(KANNADA_LOAN), { needed: true, language: "Kannada" });
    assert.deepEqual(needsTranslation("mujhe zamanat ke liye arzi likhni hai"), { needed: true, language: "another language" });
  });

  it("leaves English, citations and names alone, with no model call", () => {
    for (const text of ["What is the limitation period for a suit to recover money lent?", "BNS 103", "Arnesh Kumar v. State of Bihar", "2014 INSC 47", "ok", "Section 482 BNSS"]) {
      assert.equal(needsTranslation(text).needed, false, text);
    }
  });
});

describe("translating with the model", () => {
  it("returns the English and the language, and remembers it so the same message is not sent twice", async () => {
    clearTranslationCache();
    const calls = translatorCalls();
    const first = await translateToEnglish(KANNADA_LOAN);
    assert.deepEqual(first, { english: LIMITATION_EN, language: "Kannada" });
    assert.equal(translatorCalls(), calls + 1);
    const again = await translateToEnglish(`  ${KANNADA_LOAN}  `);
    assert.deepEqual(again, first, "the same message with other spacing is the same message");
    assert.equal(translatorCalls(), calls + 1, "no second call");
  });

  it("makes no call at all for an English message", async () => {
    const calls = translatorCalls();
    assert.equal(await translateToEnglish(LIMITATION_EN), null);
    assert.equal(translatorCalls(), calls);
  });

  it("throws away a translation that is unchanged, or that is the model refusing", async () => {
    clearTranslationCache();
    assert.equal(await translateToEnglish(`${KANNADA_LOAN} MOCK_UNCHANGED`), null, "unchanged is no translation");
    assert.equal(await translateToEnglish(`${KANNADA_LOAN} MOCK_REFUSE`), null, "a refusal is not a translation");
  });

  it("returns null, without throwing, when the model cannot be reached or the run is stopped", async () => {
    clearTranslationCache();
    const base = config.customLlmBaseUrl;
    config.customLlmBaseUrl = "http://127.0.0.1:1/v1";
    try {
      assert.equal(await translateToEnglish(KANNADA_LOAN, { timeoutMs: 1500 }), null);
    } finally {
      config.customLlmBaseUrl = base;
    }
    const stopped = new AbortController();
    stopped.abort();
    assert.equal(await translateToEnglish(`${KANNADA_LOAN} again`, { signal: stopped.signal }), null);
    // A failure is not remembered: once the model is back, the same message translates.
    assert.equal((await translateToEnglish(KANNADA_LOAN))?.english, LIMITATION_EN);
  });
});

describe("retrieval searches the translation", () => {
  it("finds Article 19 of the Limitation Act's Schedule for a Kannada question about money lent, once it has the English", async () => {
    const found = await retrieveLegalContext(KANNADA_LOAN, 1400, { english: LIMITATION_EN });
    assert.ok(found, "something was found");
    assert.ok(found!.sources.some((s) => s.section === "Article 19"), `Article 19 is among ${found!.sources.map((s) => s.section).join(", ")}`);
  });

  it("finds nothing for the same Kannada text without a translation (the word is not in the hand-written list)", async () => {
    const found = await retrieveLegalContext(KANNADA_LOAN);
    assert.ok(!found || !found.sources.some((s) => s.section === "Article 19"));
  });
});

describe("a question in another language, end to end", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const post = (user: TestUser, body: unknown) => ({ method: "POST", headers: user.headers, body: JSON.stringify(body) });

  it("is translated first, and the answer is grounded in what the English search found", { timeout: 120000 }, async () => {
    clearTranslationCache();
    const app = await import("../src/index.js").then((m) => m.default);
    const user = await createTestUser("translate_e2e");
    const conv = `conv_translate_${Date.now()}`;
    assert.equal((await app.request("/api/conversations", post(user, { vakilId: "lirava_master", id: conv }))).status, 200);

    const events: Array<{ type: string; data?: { messageId?: string; language?: string; english?: string } }> = [];
    const off = onEvent((e) => {
      if (e.userId === user.id && e.type === "translation") events.push(e as (typeof events)[number]);
    });
    mock.requests.length = 0;
    try {
      const sent = await app.request("/api/agent/message", post(user, { vakilId: "lirava_master", text: KANNADA_LOAN, conversationId: conv, background: true }));
      assert.equal(sent.status, 200);
      const end = Date.now() + 90000;
      for (;;) {
        const body = await (await app.request(`/api/conversations/${conv}`, { headers: user.headers })).json();
        if (body.messages.length >= 2) break;
        if (Date.now() > end) throw new Error("the answer did not arrive");
        await sleep(300);
      }
    } finally {
      off();
    }

    assert.equal(events.length, 1, "the lawyer is told what the question was understood as");
    assert.equal(events[0].data?.english, LIMITATION_EN);
    assert.equal(events[0].data?.language, "Kannada");

    const answerRequest = mock.requests.filter((r) => !r.system.includes(TRANSLATOR)).at(-1)!;
    assert.match(answerRequest.system, /Article 19 of the Schedule to the Limitation Act/, "the model was given the Article the English search found");
  });
});
