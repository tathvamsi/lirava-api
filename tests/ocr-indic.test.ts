import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chooseRead, fromTsv, needsSecondRead } from "../src/services/documents/ocr.js";

const page = (text: string, confidence: number) => ({ text, confidence });

describe("second read of scans with Tesseract (Kannada, Hindi and other Indian scripts)", () => {
  it("keeps a confident English NIM read and does not call for a second read", () => {
    const nim = page("FIRST INFORMATION REPORT", 96.6);
    assert.equal(needsSecondRead(nim), false);
    assert.equal(chooseRead(nim, page("FIRST INFORMATION REP0RT", 80)), nim);
  });
  it("calls for a second read when NIM is unsure, empty, failed, or returned Indian script", () => {
    assert.equal(needsSecondRead(page("noise", 31)), true);
    assert.equal(needsSecondRead(page("", 90)), true);
    assert.equal(needsSecondRead(null), true);
    assert.equal(needsSecondRead(page("मेरा नाम", 95)), true, "Indian script is always checked, even at high confidence");
    assert.equal(needsSecondRead(page("ಮೀರಾ", 95)), true);
  });
  it("prefers Tesseract when NIM was unsure and Tesseract is about as sure or surer", () => {
    const nim = page("مopoo eatso", 30.8);
    const tess = page("ಮೀರಾ ಅಯ್ಯರ್‌ ಅವರ ಹೇಳಿಕೆ", 90);
    assert.equal(chooseRead(nim, tess), tess);
  });
  it("keeps NIM when Tesseract is clearly worse, empty, or missing", () => {
    const nim = page("Some typed English text", 70);
    assert.equal(chooseRead(nim, page("x", 40)), nim);
    assert.equal(chooseRead(nim, page("   ", 90)), nim);
    assert.equal(chooseRead(nim, null), nim);
  });
  it("uses Tesseract when NIM read nothing, and never loses a page when both fail", () => {
    const tess = page("ಮೀರಾ", 80);
    assert.equal(chooseRead(page("", 0), tess), tess);
    assert.equal(chooseRead(null, tess), tess);
    assert.deepEqual(chooseRead(null, null), { text: "", confidence: 0 });
  });
  it("turns Tesseract TSV into lines, paragraphs and a mean confidence", () => {
    const row = (lvl: number, par: number, line: number, word: number, conf: number, text: string) =>
      [lvl, 1, 1, par, line, word, 0, 0, 10, 10, conf, text].join("\t");
    const tsv = ["level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
      row(5, 1, 1, 1, 90, "ಮೀರಾ"), row(5, 1, 1, 2, 80, "ಅಯ್ಯರ್"), row(5, 1, 2, 1, 70, "ದಿನಾಂಕ"), row(5, 2, 1, 1, -1, ""), row(5, 2, 1, 2, 60, "ಮೈಸೂರು")].join("\n");
    const r = fromTsv(tsv);
    assert.equal(r.text, "ಮೀರಾ ಅಯ್ಯರ್\nದಿನಾಂಕ\n\nಮೈಸೂರು");
    assert.equal(r.confidence, 75);
  });
});
