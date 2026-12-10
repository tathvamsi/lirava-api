/**
 * Loads the Central Acts from kanoonhq/open-laws (CC0, text from the Gazette of India) into legal_provisions.
 * Sections the library already holds (the hand-written starter rows with commentary) are left alone; new rows get ids oa-<act id>-<section>.
 * Usage (from lirava-api, with DATABASE_URL set):
 *   node --import tsx ops/legal-data/load-bare-acts.mts <open-laws data dir>            dry run: counts only
 *   node --import tsx ops/legal-data/load-bare-acts.mts <open-laws data dir> --write    insert
 *   ... --embed                                                                         then embed the priority Acts (needs the embedding env + QDRANT_COLLECTION)
 */
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { provisionsDb } from "../../src/services/legal/provisions.js";
import { indexProvisions } from "../../src/services/admin/corpus.js";

const dir = process.argv[2];
const write = process.argv.includes("--write");
const embed = process.argv.includes("--embed");

/** act id -> [name used in the library, short code]. Names and codes of the starter Acts match the rows already there. */
const KNOWN: Record<string, [string, string]> = {
  "A1860-45": ["Indian Penal Code", "IPC"],
  "A1974-2": ["Code of Criminal Procedure, 1973", "CRPC"],
  "A1872-1": ["Indian Evidence Act, 1872", "IEA"],
  "A2023-45": ["Bharatiya Nyaya Sanhita, 2023", "BNS"],
  "A2023-46": ["Bharatiya Nagarik Suraksha Sanhita, 2023", "BNSS"],
  "A2023-47": ["Bharatiya Sakshya Adhiniyam, 2023", "BSA"],
  "A1908-5": ["Code of Civil Procedure, 1908", "CPC"],
  "A1872-9": ["Indian Contract Act, 1872", "ICA"],
  "A1881-26": ["Negotiable Instruments Act, 1881", "NIA"],
  "A1963-36": ["Limitation Act, 1963", "LIMITATION"],
  "A1989-33": ["Scheduled Castes and Scheduled Tribes (Prevention of Atrocities) Act, 1989", "SCST"],
  "A2012-32": ["Protection of Children from Sexual Offences Act, 2012", "POCSO"],
  "A1985-61": ["Narcotic Drugs and Psychotropic Substances Act, 1985", "NDPS"],
  "A2003-15": ["Prevention of Money-laundering Act, 2002", "PMLA"],
  "A1967-37": ["Unlawful Activities (Prevention) Act, 1967", "UAPA"],
  "A2000-21": ["Information Technology Act, 2000", "ITA"],
  "A2005-43": ["Protection of Women from Domestic Violence Act, 2005", "PWDVA"],
  "A1961-28": ["Dowry Prohibition Act, 1961", "DPA"],
  "A1959-54": ["Arms Act, 1959", "ARMS"],
  "A1988-49": ["Prevention of Corruption Act, 1988", "PCA"],
  "A1958-20": ["Probation of Offenders Act, 1958", "PROBATION"],
  "A2016-2": ["Juvenile Justice (Care and Protection of Children) Act, 2015", "JJA"],
  "A1956-104": ["Immoral Traffic (Prevention) Act, 1956", "ITPA"],
  "A1963-47": ["Specific Relief Act, 1963", "SRA"],
  "A1882-4": ["Transfer of Property Act, 1882", "TPA"],
  "A1956-30": ["Hindu Succession Act, 1956", "HSA"],
  "A1955-25": ["Hindu Marriage Act, 1955", "HMA"],
  "A1954-43": ["Special Marriage Act, 1954", "SMA"],
  "A1984-66": ["Family Courts Act, 1984", "FCA"],
  "A2019-35": ["Consumer Protection Act, 2019", "CPA2019"],
  "A2005-22": ["Right to Information Act, 2005", "RTI"],
  "A1996-26": ["Arbitration and Conciliation Act, 1996", "ARBITRATION"],
  "A1987-39": ["Legal Services Authorities Act, 1987", "LSAA"],
  "A1988-59": ["Motor Vehicles Act, 1988", "MVA"],
  "A2007-56": ["Maintenance and Welfare of Parents and Senior Citizens Act, 2007", "MWPSC"],
  "A1920-33": ["Identification of Prisoners Act, 1920", "IPA"],
  "A1925-39": ["Indian Succession Act, 1925", "ISA"],
  "A2016-4": ["Commercial Courts Act, 2015", "CCA"],
  "A1891-18": ["Bankers' Books Evidence Act, 1891", "BBEA"],
  "A1986-60": ["Indecent Representation of Women (Prohibition) Act, 1986", "IRWPA"],
};
/** Acts that are also embedded for meaning-based search (the rest stay searchable by words). */
const [slice, of] = (process.env.SLICE || "0/1").split("/").map(Number); // SLICE=1/4 runs every 4th Act, so several workers can embed in parallel
const PRIORITY = Object.keys(KNOWN).filter((_, i) => i % of === slice);

const SMALL = new Set(["of", "and", "the", "for", "to", "in", "on", "or", "by", "with", "etc"]);
const nice = (t: string) => {
  const s = t.replace(/^THE\s+/i, "").replace(/\s+/g, " ").trim().toLowerCase().replace(/[’']/g, "'");
  return s.split(" ").map((w, i) => (i > 0 && SMALL.has(w) ? w : w.replace(/(^|[(\-])([a-z])/g, (_m, a, b) => a + b.toUpperCase()))).join(" ").replace(/, Act,/i, " Act,");
};
const clean = (t: string) => t.replace(/\s+/g, " ").replace(/\.$/, "").trim();

const acts = zlib.gunzipSync(fs.readFileSync(path.join(dir, "indian_central_acts_complete.jsonl.gz"))).toString().trim().split("\n").map((l) => JSON.parse(l));
const sql = await provisionsDb();
const have = new Set<string>((await sql`SELECT act_code, section_num FROM legal_provisions WHERE act_code IS NOT NULL AND section_num IS NOT NULL`).map((r: any) => `${r.act_code}|${String(r.section_num).toUpperCase()}`));
const cats = new Map<string, string>((await sql`SELECT DISTINCT ON (act_code) act_code, category FROM legal_provisions WHERE act_code IS NOT NULL AND category IS NOT NULL`).map((r: any) => [r.act_code, r.category]));
const size = (await sql`SELECT pg_size_pretty(pg_database_size(current_database())) s, (SELECT count(*)::int FROM legal_provisions) n`)[0];
console.log("database now:", size.s, "|", size.n, "provisions");

const now = Date.now();
const rows: any[] = [];
let skippedExisting = 0, skippedEmpty = 0;
for (const a of acts) {
  const known = KNOWN[a.act_id];
  const act = known ? known[0] : nice(a.title);
  const code = known ? known[1] : a.act_id;
  const year = Number((act.match(/(\d{4})\s*$/) || a.act_id.match(/^A(\d{4})/) || [])[1]) || null;
  for (const s of a.sections) {
    const text = String(s.full_text || "").trim();
    if (text.replace(/[^A-Za-zऀ-෿]/g, "").length < 5) { skippedEmpty++; continue; }
    const num = String(s.slug).toUpperCase();
    if (have.has(`${code}|${num}`)) { skippedExisting++; continue; }
    rows.push({
      id: `oa-${a.act_id}-${String(s.slug).toLowerCase()}`, act, act_code: code, section: `Section ${s.slug}`, section_num: s.slug,
      title: clean(s.heading || "").slice(0, 300), text, source: `Bare Act: ${act} (Gazette of India text, via kanoonhq/open-laws)`, year,
      category: cats.get(code) ?? a.category ?? "general", document_id: null, created_at: now,
    });
  }
}
const perAct: Record<string, number> = {};
rows.forEach((r) => (perAct[r.act_code] = (perAct[r.act_code] || 0) + 1));
console.log(`to add: ${rows.length} sections from ${Object.keys(perAct).length} Acts; skipped ${skippedExisting} already in the library, ${skippedEmpty} empty/omitted`);
console.log("key Acts:", PRIORITY.slice(0, 14).map((id) => `${KNOWN[id][1]}=${perAct[KNOWN[id][1]] ?? 0}`).join(" "));
if (!write && !embed) { console.log("dry run: nothing written (add --write)"); process.exit(0); }

let added = 0;
for (let i = 0; write && i < rows.length; i += 100) {
  const res = await sql`INSERT INTO legal_provisions ${sql(rows.slice(i, i + 100), "id", "act", "act_code", "section", "section_num", "title", "text", "source", "year", "category", "document_id", "created_at")} ON CONFLICT (id) DO NOTHING RETURNING id`;
  added += res.length;
  if ((i / 100) % 50 === 0) console.log(`  inserted ${added}/${rows.length}`);
}
console.log("inserted", added);
if (embed) {
  for (const id of PRIORITY) {
    const [act] = KNOWN[id];
    const r = await indexProvisions({ act, pendingOnly: true });
    console.log(`embedded ${act}: ${r.indexed}/${r.total}${r.failed ? ` (failed ${r.failed}: ${r.error})` : ""}`);
  }
}
process.exit(0);
