process.env.NODE_ENV = "test";

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { draftPrompt, parseDrafts } from "../src/services/casebrain/draft.js";
import type { CaseNode } from "../src/services/casebrain/index.js";

const node = (id: string, kind: CaseNode["kind"], title: string, extra: Partial<CaseNode> = {}): CaseNode => ({
  id, matterId: "m", parentId: null, kind, title, body: "", date: null, sources: [], links: [], status: "confirmed", origin: "lawyer", position: 0, createdAt: 0, updatedAt: 0, ...extra,
});

describe("drafting arguments for our side", () => {
  const fact = node("f1", "fact", "FIR registered eleven days after the incident");
  const ev = node("e1", "evidence", "Panch witness knows the investigating officer");
  const party = node("p1", "party", "Harish Babu");
  const allegation = node("al1", "allegation", "The accused struck the deceased with an iron rod");
  const issue = node("i1", "issue", "Is the recovery admissible");
  const items = [fact, ev, party];

  it("keeps an argument only if a real item backs it, and drops invented ids", () => {
    const raw = JSON.stringify({
      arguments: [
        { title: "The eleven day delay in the FIR is unexplained", reasoning: "Delay raises doubt.", supports: ["f1", "ghost"], issue: "i1" },
        { title: "The accused is innocent of everything alleged", reasoning: "No basis given.", supports: ["ghost"] },
        { title: "A bare assertion with no support at all listed", supports: [] },
        { title: "The allegation id is not an item that backs it", supports: ["al1"] },
      ],
    });
    const out = parseDrafts(raw, items, [issue], []);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].supports, ["f1"]);
    assert.equal(out[0].issueId, "i1");
  });

  it("does not repeat an argument already on the case, or the same one twice", () => {
    const existing = [node("a0", "argument", "The eleven day delay in the FIR is unexplained")];
    const raw = JSON.stringify({
      arguments: [
        { title: "The eleven-day delay in the FIR is unexplained.", supports: ["f1"] },
        { title: "The panch witness is not independent of the police", supports: ["e1"] },
        { title: "The panch witness is NOT independent of the police!", supports: ["e1"] },
      ],
    });
    const out = parseDrafts(raw, items, [], existing);
    assert.equal(out.length, 1);
    assert.match(out[0].title, /panch witness/i);
  });

  it("caps the number drafted, and a garbled reply drafts nothing", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ title: `Distinct argument number ${i} about the delay`, supports: ["f1"] }));
    assert.equal(parseDrafts(JSON.stringify({ arguments: many }), items, [], []).length, 6);
    assert.deepEqual(parseDrafts("I cannot help with that", items, [], []), []);
  });

  it("tells the model which side we act for and to stay inside the listed items", () => {
    const prompt = draftPrompt({ directive: "OUR SIDE: We act for the ACCUSED.", matterLine: "State v. Kumar", brief: "", items, allegations: [allegation], issues: [issue], existing: [] });
    assert.match(prompt, /OUR SIDE: We act for the ACCUSED/);
    assert.match(prompt, /Do not invent/);
    assert.match(prompt, /al1 \| The accused struck/);
    assert.match(prompt, /f1 \| fact \| FIR registered/);
  });
});

describe("drafting end to end", () => {
  it("files drafted arguments as 'to review' under Arguments, backed by the items, and does nothing until a side is chosen", async () => {
    const { createServer } = await import("node:http");
    const { config } = await import("../src/config.js");
    const { createTestUser } = await import("./helpers.js");
    const { createMatter } = await import("../src/services/repo/index.js");
    const { createNode, ensureSections, listNodes } = await import("../src/services/casebrain/index.js");
    const { draftAndResearch } = await import("../src/services/casebrain/draft.js");
    const { setMatterSide } = await import("../src/services/casefile/side.js");
    const { getSql } = await import("../src/services/db/postgres.js");

    const user = await createTestUser("draft_alice");
    const matter = await createMatter({ userId: user.id, title: `Draft ${Date.now()}` });
    await ensureSections(user.id, matter.id);
    const sections = new Map((await listNodes(user.id, matter.id)).filter((n) => n.kind === "section").map((n) => [n.title, n.id]));
    assert.ok(sections.has("Allegations"), "there is an Allegations section");
    const fact = (await createNode(user.id, matter.id, { parentId: sections.get("Facts"), kind: "fact", title: "FIR registered eleven days after the incident", sources: [{ documentId: "d1", name: "FIR.pdf", page: 2 }] }))!;

    // A paper's claim filed under Arguments by an earlier version is moved to Allegations.
    const sql = getSql()!;
    await sql`INSERT INTO case_nodes (id, matter_id, user_id, parent_id, kind, title, body, sources, links, status, origin, origin_key, position, created_at, updated_at)
      VALUES ('node_legacy1', ${matter.id}, ${user.id}, ${sections.get("Arguments")}, 'argument', 'The accused struck the deceased', 'Claim made in the papers.', '[]'::jsonb, '[]'::jsonb, 'confirmed', 'document', 'doc:argument:abc123', 0, 1, 1)`;
    await ensureSections(user.id, matter.id);
    const moved = (await listNodes(user.id, matter.id)).find((n) => n.id === "node_legacy1")!;
    assert.equal(moved.kind, "allegation");
    assert.equal(moved.parentId, sections.get("Allegations"));

    const none = await draftAndResearch(user.id, matter.id);
    assert.equal(none.needsSide, true);
    assert.equal(none.drafted, 0);

    await setMatterSide(user.id, matter.id, "accused", "Mr Kumar");
    let chat = 0;
    const server = createServer((req, res) => {
      req.on("data", () => undefined);
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        if (!req.url?.includes("chat/completions")) return res.end("{}");
        chat++;
        const reply = chat === 1
          ? { arguments: [{ title: "The eleven day delay in the FIR is unexplained", reasoning: "Delay allows embellishment.", supports: [fact.id] }, { title: "Nothing backs this one at all in the case", supports: [] }] }
          : { arguments: [] };
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(reply) }, finish_reason: "stop" }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const before = config.customLlmBaseUrl;
    config.customLlmBaseUrl = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/v1`;
    try {
      const out = await draftAndResearch(user.id, matter.id);
      assert.equal(out.drafted, 1);
      const nodes = await listNodes(user.id, matter.id);
      const arg = nodes.find((n) => n.kind === "argument")!;
      assert.equal(arg.parentId, sections.get("Arguments"));
      assert.equal(arg.status, "proposed");
      assert.equal(arg.origin, "research");
      assert.equal(arg.body, "Delay allows embellishment.");
      assert.deepEqual(arg.sources, [{ documentId: "d1", name: "FIR.pdf", page: 2 }]);
      assert.deepEqual(nodes.find((n) => n.id === fact.id)!.links, [{ to: arg.id, relation: "supports" }]);
      assert.equal(nodes.filter((n) => n.kind === "argument").length, 1, "the unsupported draft was dropped");
    } finally {
      config.customLlmBaseUrl = before;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
