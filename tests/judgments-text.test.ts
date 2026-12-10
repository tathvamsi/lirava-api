import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chunkJudgment, cleanJudgmentText, judgmentPointId } from "../src/services/legal/judgments.js";

describe("judgment text preparation", () => {
  it("removes margin letters and page breaks but keeps the words", () => {
    const raw = "[2014] 8 S.C.R. 128\n\n   ARNESH KUMAR v. STATE                    A\nArrest brings humiliation,\ncurtails free-\ndom and casts scars.            B\n\f\n  C\n";
    const t = cleanJudgmentText(raw);
    assert.ok(!/\sA$/m.test(t) && !/^\s*C\s*$/m.test(t));
    assert.match(t, /freedom and casts scars/);
  });
  it("chunks on paragraph edges near the target size and loses nothing", () => {
    const paras = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}. ` + "The court held that the power of arrest must be exercised with care. ".repeat(8));
    const chunks = chunkJudgment(paras.join("\n\n"), 1800, 2600);
    assert.ok(chunks.length > 5 && chunks.every((c) => c.length <= 2800));
    assert.ok(chunks.join(" ").includes("Paragraph 39."));
    for (const c of chunks) assert.ok(!/Paragraph \d+\.$/.test(c.trim()), "no chunk ends on a bare heading");
  });
  it("splits one huge paragraph instead of making an oversized chunk", () => {
    const chunks = chunkJudgment("word ".repeat(2000), 1800, 2600);
    assert.ok(chunks.length >= 4 && chunks.every((c) => c.length <= 2100));
  });
  it("gives each chunk a stable, distinct point id", () => {
    assert.equal(judgmentPointId("sc-x", 3), judgmentPointId("sc-x", 3));
    assert.notEqual(judgmentPointId("sc-x", 3), judgmentPointId("sc-x", 4));
    assert.match(judgmentPointId("sc-x", 0), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
