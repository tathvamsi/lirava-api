/**
 * Loads the Constitution of India (one row per Article) into legal_provisions as act "Constitution of India", code CONST.
 * Text: a public-domain transcription by Vikhram-S/IndianConstitution-js (Apache-2.0), saved in data/constitution-of-india.json.
 * Known gaps: current to the 103rd Amendment only (no Articles 330A, 332A, 334A from the 2023 amendment) and Article 320 is missing.
 * Check against India Code before relying on it. Usage: node --import tsx ops/legal-data/load-constitution.mts [--write] [--embed]
 */
import fs from "node:fs";
import { provisionsDb } from "../../src/services/legal/provisions.js";
import { indexProvisions } from "../../src/services/admin/corpus.js";

const ACT = "Constitution of India";
const items: Array<{ article: string; title: string; text: string }> = JSON.parse(fs.readFileSync(new URL("./data/constitution-of-india.json", import.meta.url), "utf8"));
const now = Date.now();
const rows = items
  .filter((a) => a.text.trim().length >= 10)
  .map((a) => ({
    id: `const-${a.article.toLowerCase()}`,
    act: ACT,
    act_code: "CONST",
    section: a.article === "0" ? "Preamble" : `Article ${a.article}`,
    section_num: a.article === "0" ? "Preamble" : a.article,
    title: a.title.replace(/\s+/g, " ").trim().slice(0, 300),
    text: a.text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(),
    source: "Constitution of India (transcription via Vikhram-S/IndianConstitution-js; current to the 103rd Amendment; check against India Code)",
    year: 1950,
    category: "constitution",
    document_id: null,
    created_at: now,
  }));
console.log(`${rows.length} articles`);
if (process.argv.includes("--write")) {
  const sql = await provisionsDb();
  const res = await sql`INSERT INTO legal_provisions ${sql(rows, "id", "act", "act_code", "section", "section_num", "title", "text", "source", "year", "category", "document_id", "created_at")} ON CONFLICT (id) DO NOTHING RETURNING id`;
  console.log("inserted", res.length);
}
if (process.argv.includes("--embed")) {
  const r = await indexProvisions({ act: ACT, pendingOnly: true });
  console.log(`embedded ${r.indexed}/${r.total}${r.failed ? ` (failed ${r.failed}: ${r.error})` : ""}`);
}
process.exit(0);
