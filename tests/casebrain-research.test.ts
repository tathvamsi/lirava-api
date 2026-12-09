process.env.NODE_ENV = "test";

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isBacked, parsePlan, researchPrompt } from "../src/services/casebrain/research.js";
import type { CaseNode } from "../src/services/casebrain/index.js";

const node = (id: string, kind: CaseNode["kind"], title: string, links: CaseNode["links"] = []): CaseNode => ({
  id, matterId: "m", parentId: null, kind, title, body: "", date: null, sources: [], links, status: "confirmed", origin: "lawyer", position: 0, createdAt: 0, updatedAt: 0,
});

describe("the research agent's plan", () => {
  const arg = node("a1", "argument", "The recovery was planted");
  const arg2 = node("a2", "argument", "Delay in the FIR");
  const fact = node("f1", "fact", "Panch witness knows the officer");
  const ev = node("e1", "evidence", "Forensic report");
  const issue = node("i1", "issue", "Is the recovery admissible");

  it("keeps only items that exist, drops self-links and repeats, and checks the issue", () => {
    const raw = JSON.stringify({ arguments: [{ id: "a1", supports: ["f1", "f1", "ghost", "a1"], contradicts: ["e1", "f1"], issue: "i1" }, { id: "nope", supports: ["f1"] }] });
    const plan = parsePlan(raw, [arg, arg2], [fact, ev], [issue]);
    assert.equal(plan.length, 1);
    assert.deepEqual(plan[0].links, [{ from: "f1", relation: "supports" }, { from: "e1", relation: "contradicts" }]);
    assert.equal(plan[0].issueId, "i1");
  });

  it("accepts fenced JSON and ignores an unknown issue; a garbled reply gives no plan", () => {
    const fenced = "```json\n" + JSON.stringify({ arguments: [{ id: "a2", supports: [], contradicts: [], issue: "ghost" }] }) + "\n```";
    const plan = parsePlan(fenced, [arg, arg2], [fact], [issue]);
    assert.deepEqual(plan, [{ argumentId: "a2", links: [], issueId: null }]);
    assert.deepEqual(parsePlan("sorry, I cannot", [arg], [fact], []), []);
  });

  it("tells the model to use only the listed ids", () => {
    const prompt = researchPrompt([arg], [fact], [issue]);
    assert.match(prompt, /Use only the ids listed/);
    assert.match(prompt, /f1 \| fact/);
  });

  it("counts an argument as backed by a support in either direction, but not by an issue link alone", () => {
    assert.equal(isBacked(arg, [arg, fact]), false);
    assert.equal(isBacked(node("a3", "argument", "x", [{ to: "i1", relation: "supports" }]), [issue]), false);
    assert.equal(isBacked(arg, [arg, node("f2", "fact", "y", [{ to: "a1", relation: "supports" }])]), true);
    assert.equal(isBacked(node("a4", "argument", "z", [{ to: "f1", relation: "supports" }]), [fact]), true);
    assert.equal(isBacked(arg, [arg, node("f3", "fact", "w", [{ to: "a1", relation: "contradicts" }])]), false);
  });
});

describe("researching a matter's arguments end to end", () => {
  it("links arguments to what backs them, ties them to an issue, and leaves a genuinely unsupported one flagged", async () => {
    const { createServer } = await import("node:http");
    const { config } = await import("../src/config.js");
    const { createTestUser } = await import("./helpers.js");
    const { createMatter } = await import("../src/services/repo/index.js");
    const { createNode, ensureSections, listNodes } = await import("../src/services/casebrain/index.js");
    const { researchArguments } = await import("../src/services/casebrain/research.js");

    const user = await createTestUser("research_alice");
    const matter = await createMatter({ userId: user.id, title: `Research ${Date.now()}` });
    await ensureSections(user.id, matter.id);
    const sections = new Map((await listNodes(user.id, matter.id)).filter((n) => n.kind === "section").map((n) => [n.title, n.id]));
    const fact = (await createNode(user.id, matter.id, { parentId: sections.get("Facts"), kind: "fact", title: "Panch witness knows the officer" }))!;
    const issue = (await createNode(user.id, matter.id, { parentId: sections.get("Issues"), kind: "issue", title: "Is the recovery admissible" }))!;
    const planted = (await createNode(user.id, matter.id, { parentId: sections.get("Arguments"), kind: "argument", title: "The recovery was planted" }))!;
    const delay = (await createNode(user.id, matter.id, { parentId: sections.get("Arguments"), kind: "argument", title: "Delay in sending the FIR" }))!;

    let asked = 0;
    const server = createServer((req, res) => {
      req.on("data", () => undefined);
      req.on("end", () => {
        if (req.url?.includes("chat/completions")) asked++;
        res.setHeader("Content-Type", "application/json");
        const reply = { arguments: [{ id: planted.id, supports: [fact.id], contradicts: [], issue: issue.id }, { id: delay.id, supports: [], contradicts: [], issue: null }] };
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(reply) }, finish_reason: "stop" }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const before = config.customLlmBaseUrl;
    config.customLlmBaseUrl = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/v1`;
    try {
      const first = await researchArguments(user.id, matter.id);
      assert.equal(first.checked, 2);
      assert.equal(first.linked, 1);
      assert.equal(first.unsupported, 1, "the delay argument has nothing behind it");
      const after = await listNodes(user.id, matter.id);
      assert.deepEqual(after.find((n) => n.id === fact.id)!.links, [{ to: planted.id, relation: "supports" }]);
      assert.deepEqual(after.find((n) => n.id === planted.id)!.links, [{ to: issue.id, relation: "supports" }]);

      // A second run only looks at what is still unsupported, and never repeats a link.
      const second = await researchArguments(user.id, matter.id);
      assert.equal(second.checked, 1);
      assert.equal(second.linked, 0);
      assert.equal(asked, 2);
    } finally {
      config.customLlmBaseUrl = before;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
