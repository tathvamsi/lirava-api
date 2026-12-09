import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyRole, inferSides, isCivil, nextHearing, personKey, routeDocuments, sideDirective, sidesAreClear } from "../src/services/casefile/analysis.js";

const src = (documentId: string, page = 1) => ({ documentId, name: documentId, page });
const party = (name: string, role: string, doc = "d1") => ({ name, role, source: src(doc), quote: "q" });

test("roles are read into groups", () => {
  assert.equal(classifyRole("Accused no. 1"), "accused");
  assert.equal(classifyRole("A2"), "accused");
  assert.equal(classifyRole("drawer of the cheque"), "accused");
  assert.equal(classifyRole("deceased"), "victim");
  assert.equal(classifyRole("first informant"), "complainant");
  assert.equal(classifyRole("payee"), "complainant");
  assert.equal(classifyRole("eyewitness (PW2)"), "witness");
  assert.equal(classifyRole("Investigating Officer"), "authority");
  assert.equal(classifyRole(""), "other");
});

test("the same person under different spellings is one person", () => {
  assert.equal(personKey("Mr. Ravi Shankar Naik"), personKey("RAVI SHANKAR NAIK"));
});

test("people are sorted into the sides of the case", () => {
  const sides = inferSides([
    party("Ravi Shankar Naik", "accused", "fir"),
    party("Mr. Ravi Shankar Naik", "Accused No. 1", "chargesheet"),
    party("Suresh Gowda", "deceased", "fir"),
    party("Lakshmi Gowda", "informant", "fir"),
    party("Dr. A. Rao", "witness (doctor)", "pm"),
  ]);
  assert.equal(sides.accused.length, 1);
  assert.equal(sides.accused[0].sources.length, 2);
  assert.equal(sides.victims[0].name, "Suresh Gowda");
  assert.equal(sides.complainants[0].name, "Lakshmi Gowda");
  assert.equal(sides.witnesses.length, 1);
  assert.equal(sidesAreClear(sides), true);
  assert.deepEqual(sides.conflicts, []);
});

test("someone called both accused and complainant is flagged for the lawyer", () => {
  const sides = inferSides([party("Imran Pasha", "accused", "a"), party("Imran Pasha", "complainant", "b")]);
  assert.deepEqual(sides.conflicts, ["Imran Pasha"]);
  assert.equal(sides.accused.length, 1);
});

test("documents go to the specialist whose work they are; duplicates and unreadable files are not handed out", () => {
  const routed = routeDocuments([
    { id: "1", name: "FIR.pdf", kind: "fir", status: "ready" },
    { id: "2", name: "PM.pdf", kind: "medical", status: "ready" },
    { id: "3", name: "Order.pdf", kind: "order", status: "ready" },
    { id: "4", name: "Bail.docx", kind: "bail_application", status: "ready" },
    { id: "5", name: "JMT.pdf", kind: "judgment", status: "ready" },
    { id: "6", name: "Misc.pdf", kind: "other", status: "ready" },
    { id: "7", name: "FIR copy.pdf", kind: "fir", status: "ready", duplicateOf: "1" },
    { id: "8", name: "Scan.pdf", kind: "fir", status: "no_text" },
  ]);
  assert.deepEqual(routed.map((r) => r.agent), ["pramaan", "pramaan", "docket", "vakil", "nyaya", "soli"]);
});

test("the side directive tells agents which side to work for", () => {
  assert.match(sideDirective("accused", "Ravi"), /ACCUSED \(Ravi\).*defence/s);
  assert.match(sideDirective("victim", ""), /VICTIM \/ COMPLAINANT/);
});

import { deriveDetails, findCourt, oppositeOf } from "../src/services/casefile/analysis.js";

test("the court is read from the first pages of the papers", () => {
  assert.equal(findCourt("IN THE COURT OF the Principal Sessions Court at Karwar. State vs Naik. Principal Sessions Court at Karwar"), "Principal Sessions Court at Karwar");
  assert.equal(findCourt("Before the High Court of Karnataka at Bengaluru"), "High Court of Karnataka");
  assert.equal(findCourt("nothing here"), "");
});

test("the case name, kind of case and opposite party come from the papers", () => {
  const sides = inferSides([party("Lakshmi Gowda", "informant"), party("Ravi Naik", "accused"), party("Suresh Gowda", "deceased")]);
  const d = deriveDetails(sides, ["fir", "medical"], "");
  assert.equal(d.title, "Suresh Gowda v. Ravi Naik");
  assert.equal(d.caseType, "Criminal");
  assert.equal(oppositeOf(sides, "accused"), "Suresh Gowda, Lakshmi Gowda");
  assert.equal(oppositeOf(sides, "victim"), "Ravi Naik");
});

import { cleanName } from "../src/services/casefile/analysis.js";

test("labels are removed from names and role words are not names", () => {
  assert.equal(cleanName("A1: Ravi Shankar Naik"), "Ravi Shankar Naik");
  assert.equal(cleanName("PW-2 Dinesh Rao"), "Dinesh Rao");
  assert.equal(cleanName("Accused No. 2 Shivu"), "Shivu");
  assert.equal(cleanName("deceased"), "");
  assert.equal(cleanName("Informant"), "");
  assert.equal(cleanName("State of Karnataka"), "State of Karnataka");
});

test("the same accused under 'A1:' and a plain name is one person", () => {
  const sides = inferSides([party("A1: Ravi Shankar Naik", "accused"), party("Ravi Shankar Naik", "accused", "d2"), party("deceased", "deceased")]);
  assert.equal(sides.accused.length, 1);
  assert.equal(sides.victims.length, 0);
});

test("the person the papers call our client is suggested as the side", () => {
  const sides = inferSides([party("Ravi Shankar Naik", "accused"), party("Ravi Shankar Naik", "client", "d11"), party("Mrs. Lakshmi Gowda", "informant")]);
  assert.deepEqual(sides.suggested, { name: "Ravi Shankar Naik", side: "accused" });
  assert.equal(sides.accused.length, 1);
});

test("a paper the classifier could not type still goes to the right specialist by its name", () => {
  const routed = routeDocuments([
    { id: "1", name: "03-Statement-Dinesh-Rao.pdf", kind: "other", status: "ready" },
    { id: "2", name: "10-Trial-court-order-sheet.pdf", kind: "other", status: "ready" },
    { id: "3", name: "notes.pdf", kind: "other", status: "ready" },
  ]);
  assert.deepEqual(routed.map((r) => r.agent), ["pramaan", "docket", "soli"]);
});

test("a magistrate court named by its short form is found with its place", () => {
  assert.equal(findCourt("C.C. No. 233/2026, JMFC Court, Hubballi"), "JMFC Court, Hubballi");
});

test("a defence advocate is not the accused, and an accuser is the complainant side", () => {
  assert.equal(classifyRole("advocate for the accused"), "authority");
  assert.equal(classifyRole("accuser"), "complainant");
});

test("with no clear pair, the matter is named after our client", () => {
  const sides = inferSides([party("Basavaraj Gowda", "client"), party("Rajanna Madar", "accuser")]);
  assert.equal(deriveDetails(sides, [], "").title, "Basavaraj Gowda");
});

describe("civil files", () => {
  const src = { documentId: "d", name: "plaint.pdf", page: 1 };
  const party = (name: string, role: string) => ({ name, role, source: src, quote: "x" });

  it("reads plaintiff and defendant onto the two sides, and a patient as the injured party", () => {
    assert.equal(classifyRole("Defendant No. 1"), "accused");
    assert.equal(classifyRole("opposite party"), "accused");
    assert.equal(classifyRole("Plaintiff"), "complainant");
    assert.equal(classifyRole("claimant"), "complainant");
    assert.equal(classifyRole("patient"), "victim");
    assert.equal(classifyRole("advocate for the defendant"), "authority");
  });

  it("knows a civil file from a criminal one", () => {
    assert.equal(isCivil([party("A", "plaintiff"), party("B", "defendant")]), true);
    assert.equal(isCivil([party("A", "complainant"), party("B", "accused")]), false);
    assert.equal(isCivil([party("A", "plaintiff"), party("B", "accused")]), false);
    assert.equal(isCivil([]), false);
  });

  it("speaks of the defendant or plaintiff in the standing instruction", () => {
    assert.match(sideDirective("accused", "B", true), /DEFENDANT/);
    assert.match(sideDirective("victim", "A", true), /PLAINTIFF/);
    assert.doesNotMatch(sideDirective("accused", "B", true), /guilty/);
    assert.match(sideDirective("accused", "B"), /ACCUSED/);
  });
});

describe("next hearing", () => {
  const src = { documentId: "d", name: "order.pdf", page: 2 };
  const ev = (date: string, what: string) => ({ date, what, source: src });

  it("picks the earliest upcoming listing, and ignores the past and non-listings", () => {
    const events = [
      ev("2026-01-10", "Matter listed for hearing"),
      ev("2026-12-20", "Cheque presented"),
      ev("2027-02-05", "Adjourned to 5 February for arguments"),
      ev("2027-01-15", "Next date of hearing for evidence"),
    ];
    const next = nextHearing(events, "2026-12-10");
    assert.equal(next?.date, "2027-01-15");
    assert.equal(nextHearing(events, "2027-03-01"), null);
    assert.equal(nextHearing([], "2026-12-10"), null);
  });
});
