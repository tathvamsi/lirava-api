import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FULL_CONCORDANCE } from "../src/services/legal/seeds/concordance-full.js";

const find = (o: string, os: string) => FULL_CONCORDANCE.filter((r) => r[0] === o && r[1] === os).map((r) => r[3]);
const findNew = (n: string, ns: string) => FULL_CONCORDANCE.filter((r) => r[2] === n && r[3] === ns).map((r) => r[1]);

describe("full IPC/CrPC/IEA to BNS/BNSS/BSA concordance", () => {
  it("has no repeated pair and only the six known acts", () => {
    const keys = new Set(FULL_CONCORDANCE.map((r) => r.slice(0, 4).join("|").toUpperCase()));
    assert.equal(keys.size, FULL_CONCORDANCE.length);
    const acts = new Set(FULL_CONCORDANCE.flatMap((r) => [r[0], r[2]]));
    assert.deepEqual([...acts].sort(), ["BNSS_2023", "BNS_2023", "BSA_2023", "CRPC_1973", "IEA_1872", "IPC_1860"]);
  });
  it("maps the sections lawyers look up most", () => {
    assert.ok(find("IPC_1860", "302").includes("103"), "murder");
    assert.ok(find("IPC_1860", "420").some((s) => s.startsWith("318")), "cheating");
    assert.ok(find("IPC_1860", "376").includes("64"), "rape");
    assert.ok(find("CRPC_1973", "438").includes("482"), "anticipatory bail");
    assert.ok(find("CRPC_1973", "167").includes("187"), "default bail");
    assert.ok(find("CRPC_1973", "482").includes("528"), "inherent powers");
    assert.ok(find("IEA_1872", "65B").includes("63"), "electronic records");
  });
  it("runs both ways, and BNS 302 is snatching, not murder", () => {
    assert.deepEqual(findNew("BNS_2023", "103"), ["302"]);
    assert.deepEqual(findNew("BNSS_2023", "187"), ["167"]);
    assert.ok(!findNew("BNS_2023", "302").includes("302"), "BNS 302 does not come from IPC 302");
  });
  it("says so when a section was dropped or is new", () => {
    assert.ok(find("IPC_1860", "124A").includes("REPEALED"), "sedition was dropped");
    assert.ok(find("IPC_1860", "14").includes("REPEALED"));
    assert.ok(findNew("BNS_2023", "48").includes("NEW"), "BNS 48 has no IPC counterpart");
  });
  it("does not carry the reverse-table error (IPC 392 is not BNS 310)", () => {
    assert.ok(!find("IPC_1860", "392").includes("310"));
    assert.ok(find("IPC_1860", "392").includes("309(4)"));
  });
});
