process.env.NODE_ENV = "test";

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { splitPrivileged } from "../src/services/casefile/index.js";
import { buildKnowledgeTreeSources } from "../src/services/casebrain/context.js";
import type { CaseFileContent } from "../src/services/casefile/extract.js";
import type { CaseNode } from "../src/services/casebrain/index.js";

const src = (documentId: string) => ({ documentId, name: documentId, page: 1 });
const content: CaseFileContent = {
  documents: [],
  parties: [{ name: "Ravi", role: "client", source: src("priv"), quote: "q" }, { name: "Mohan", role: "witness", source: src("fir"), quote: "q" }],
  chronology: [{ date: "2025-08-22", what: "Arrest", source: src("fir"), quote: "q" }],
  facts: [{ text: "Client says he pushed the deceased", source: src("priv"), quote: "q" }, { text: "FIR registered", source: src("fir"), quote: "q" }],
  claims: [],
  stats: { kept: 4, dropped: 0 },
};

describe("what the client told their lawyer", () => {
  it("is separated from the record, so it can never be read as a fact", () => {
    const { record, privileged } = splitPrivileged(content, new Set(["priv"]));
    assert.deepEqual(record.facts.map((f) => f.text), ["FIR registered"]);
    assert.deepEqual(privileged.facts.map((f) => f.text), ["Client says he pushed the deceased"]);
    assert.equal(record.parties.length, 1);
    assert.equal(splitPrivileged(content, new Set()).record, content, "nothing is split when there are no privileged papers");
  });

  it("goes to the model only as a labelled private block, never as a cited fact", () => {
    const node = (id: string, kind: CaseNode["kind"], title: string, parentId: string | null): CaseNode => ({ id, matterId: "m", parentId, kind, title, body: "", date: null, sources: [], links: [], status: "confirmed", origin: "document", position: 0, createdAt: 0, updatedAt: 0 });
    const nodes = [node("s1", "section", "Facts", null), node("s2", "section", "Client's account (privileged)", null), node("f1", "fact", "FIR registered", "s1"), node("n1", "note", "Client admits a scuffle", "s2")];
    const out = buildKnowledgeTreeSources("what happened", nodes);
    assert.match(out.text, /\[T1\] Facts — FIR registered/);
    assert.match(out.text, /PRIVILEGED ACCOUNT/);
    assert.match(out.text, /NOT established fact/);
    assert.ok(!out.citations.some((c) => /scuffle/.test(c.title)), "it is not offered as a citable source");
    assert.ok(!/\[T\d+\][^\n]*scuffle/.test(out.text), "it carries no citation label");
  });
});
