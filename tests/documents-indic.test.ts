import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateDocumentPdf } from "../src/services/legal/documents.js";
import { usesIndicScript } from "../src/services/legal/documents-indic.js";
import { stripDraftingNotes } from "../src/services/agent/document-layout.js";

describe("documents in an Indian language", () => {
  it("recognises the scripts that need their own fonts", () => {
    assert.equal(usesIndicScript("ಜಾಮೀನು ಅರ್ಜಿ"), true);
    assert.equal(usesIndicScript("जमानत आवेदन"), true);
    assert.equal(usesIndicScript("Application for Regular Bail"), false);
  });

  it("makes a PDF of a Kannada, Hindi, Tamil and Telugu paper with English words and numbers inside", async () => {
    const content = "ಆರೋಪಿಯು BNS 103(1) ಅಡಿಯಲ್ಲಿ 22 ಆಗಸ್ಟ್ 2025 ರಿಂದ ಬಂಧನದಲ್ಲಿದ್ದಾನೆ.\n\n1. हिन्दी और தமிழ் மற்றும் తెలుగు.\n\n| ಕ್ರ.ಸಂ | Detail |\n| --- | --- |\n| 1 | ಆರೋಪಿ |";
    const bytes = await generateDocumentPdf({ title: "ಜಾಮೀನು ಅರ್ಜಿ", content });
    assert.equal(Buffer.from(bytes).subarray(0, 5).toString(), "%PDF-");
    assert.ok(bytes.length > 5000);
  });

  it("still makes the Latin PDF with the old renderer", async () => {
    const bytes = await generateDocumentPdf({ title: "Application", content: "1. Plain English text." });
    assert.equal(Buffer.from(bytes).subarray(0, 5).toString(), "%PDF-");
  });
});

describe("what is taken out of a finished draft", () => {
  it("removes case-file labels such as [T3] and [T1, T4]", () => {
    assert.equal(stripDraftingNotes("ಆರೋಪಿ ಬಂಧನದಲ್ಲಿದ್ದಾನೆ [T8].\n\nHe was there [T1, T4]."), "ಆರೋಪಿ ಬಂಧನದಲ್ಲಿದ್ದಾನೆ.\n\nHe was there.");
  });

  it("removes a trailing list of placeholders but keeps a placeholder in the text", () => {
    const body = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1} with [CASE NUMBER].`).join("\n\n");
    const out = stripDraftingNotes(`${body}\n\n[PLACEHOLDERS TO FILL IN BY THE LAWYER:\n\nCase number.\n\nEmployer name.]`);
    assert.ok(out.endsWith("Paragraph 12 with [CASE NUMBER]."));
    assert.ok(!/PLACEHOLDERS TO FILL/.test(out));
  });
});
