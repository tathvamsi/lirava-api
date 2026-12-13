import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dominantLanguage, dropUnsoundGrounds, repairKannada } from "../src/services/agent/language-repair.js";

const SHOT = `ಜಾಮೀನು ಅರ್ಜಿ

IN THE COURT OF THE SESSIONS JUDGE, BENGALURU

ಕ್ರಿಮಿನಲ್ ಅಪೀಲ್ ನಂ. [PLACEHOLDER] / 2026

ಸಿನ್opsis: ಆರೋಪಿಯು ಅಪರಾಧ ಸಂಖ್ಯೆ 214/2025 ರಲ್ಲಿ ಬಂಧನದಲ್ಲಿದ್ದಾನೆ.

GROUNDS:

PRAYER:`;

describe("repairing a Kannada draft", () => {
  it("is recognised as Kannada", () => assert.equal(dominantLanguage(SHOT), "Kannada"));
  it("is not triggered by an English document", () => assert.equal(dominantLanguage("Application for bail under Section 483 BNSS."), null));

  it("replaces English headings, the glued word and the appeal wording", () => {
    const out = repairKannada(SHOT);
    assert.ok(out.includes("ಬೆಂಗಳೂರು ಸೆಷನ್ಸ್ ನ್ಯಾಯಾಧೀಶರ ನ್ಯಾಯಾಲಯದಲ್ಲಿ"));
    assert.ok(out.includes("ಕ್ರಿಮಿನಲ್ ವಿವಿಧ ಅರ್ಜಿ ಸಂ. [PLACEHOLDER]"));
    assert.ok(out.includes("ಸಂಕ್ಷಿಪ್ತ ವಿವರ: ಆರೋಪಿಯು"));
    assert.ok(out.includes("ಆಧಾರಗಳು:") && out.includes("ಪ್ರಾರ್ಥನೆ:"));
    assert.ok(!/GROUNDS|PRAYER|SESSIONS|opsis|ಅಪೀಲ್/.test(out));
  });

  it("drops a half-sentence ground in a murder case, and keeps it otherwise", () => {
    const ground = "ಆರೋಪಿಯು ಗರಿಷ್ಠ ಶಿಕ್ಷೆಯ ಅರ್ಧದಷ್ಟು ಅವಧಿಯನ್ನು ಪೂರ್ಣಗೊಳಿಸಿದ್ದಾನೆ.";
    assert.ok(!dropUnsoundGrounds(`BNS 103(1)\n${ground}\nಇನ್ನೊಂದು`).includes("ಗರಿಷ್ಠ"));
    assert.ok(dropUnsoundGrounds(`BNS 303\n${ground}`).includes("ಗರಿಷ್ಠ"));
  });
});
