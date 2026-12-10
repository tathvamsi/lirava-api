/**
 * Loads the curated Supreme Court judgments (data/sc-landmark-judgments.json) from the open AWS dataset
 * (s3://indian-supreme-court-judgments, CC BY 4.0, Supreme Court of India / ecourts) into legal_judgments and embeds paragraph chunks
 * into the judgments Qdrant collection. Needs pdftotext (poppler). Safe to re-run: judgments already embedded are skipped.
 * Usage: node --import tsx ops/legal-data/load-judgments.mts [--limit N] [--slice i/n] [--force]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { getSql } from "../../src/services/db/postgres.js";
import { embedMany } from "../../src/services/legal/embeddings.js";
import { getQdrant } from "../../src/services/legal/qdrant.js";
import { chunkJudgment, cleanJudgmentText, ensureJudgmentsCollection, ensureJudgmentsSchema, judgmentPointId, judgmentsCollection } from "../../src/services/legal/judgments.js";

const BASE = "https://indian-supreme-court-judgments.s3.amazonaws.com";
const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const [si, sn] = (flag("--slice") || "0/1").split("/").map(Number);
const limit = Number(flag("--limit") || 0);
const force = args.includes("--force");

let picks: any[] = JSON.parse(fs.readFileSync(new URL("./data/sc-landmark-judgments.json", import.meta.url), "utf8"));
picks = picks.filter((_, i) => i % sn === si);
if (limit) picks = picks.slice(0, limit);

await ensureJudgmentsSchema();
await ensureJudgmentsCollection();
const sql = getSql()!;
const qdrant = getQdrant();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Embeds a batch; if the server rejects it (for example a content-safety screen on a quoted passage), retries each chunk alone and drops only the rejected ones. */
async function embedSafe(texts: string[]): Promise<Array<number[] | null>> {
  try { return await embedMany(texts, "passage"); } catch {
    const out: Array<number[] | null> = [];
    for (const t of texts) { try { out.push((await embedMany([t], "passage"))[0]); } catch { out.push(null); } }
    return out;
  }
}

let done = 0, skipped = 0, failed = 0, chunksTotal = 0, droppedTotal = 0;
for (const p of picks) {
  const id = `sc-${slug(p.case_id || p.path)}-${slug(p.path)}`;
  try {
    const have = await sql`SELECT indexed_at FROM legal_judgments WHERE id = ${id}`;
    if (have.length && have[0].indexed_at && !force) { skipped++; continue; }
    const url = `${BASE}/data/pdf/year=${p.year}/english/${p.path}_EN.pdf`;
    const res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!res.ok) throw new Error(`download ${res.status}`);
    const pdf = path.join(tmp, `${id}.pdf`);
    fs.writeFileSync(pdf, Buffer.from(await res.arrayBuffer()));
    const raw = execFileSync("pdftotext", ["-enc", "UTF-8", pdf, "-"], { maxBuffer: 400e6 }).toString();
    const pages = (raw.match(/\f/g) || []).length;
    fs.rmSync(pdf);
    const text = cleanJudgmentText(raw);
    if (text.length < 2000) throw new Error(`too little text (${text.length} characters; scanned without a text layer?)`);
    await sql`INSERT INTO legal_judgments (id, case_title, citation, neutral_citation, court, year, decision_date, judges, disposal, area, source, pages, text, created_at, indexed_at)
      VALUES (${id}, ${p.title}, ${p.citation || ""}, ${p.case_id || ""}, ${"Supreme Court of India"}, ${p.year}, ${p.decision_date || ""}, ${p.judge || ""}, ${p.disposal || ""}, ${p.area}, ${url}, ${pages}, ${text}, ${Date.now()}, ${null})
      ON CONFLICT (id) DO UPDATE SET text = EXCLUDED.text, pages = EXCLUDED.pages, indexed_at = NULL`;
    const chunks = chunkJudgment(text);
    const label = `${p.title} (${p.citation || p.case_id}, ${p.year})`;
    for (let i = 0; i < chunks.length; i += 64) {
      const part = chunks.slice(i, i + 64);
      const vectors = await embedSafe(part.map((c) => `${label}\n${c}`));
      droppedTotal += vectors.filter((v) => !v).length;
      const keep = part.map((c, k) => ({ c, k })).filter(({ k }) => vectors[k]);
      if (!keep.length) continue;
      await qdrant.upsert(judgmentsCollection(), {
        wait: true,
        points: keep.map(({ c, k }) => ({
          id: judgmentPointId(id, i + k),
          vector: vectors[k]!,
          payload: { judgment_id: id, case_title: p.title, citation: p.citation || "", neutral_citation: p.case_id || "", year: p.year, area: p.area, chunk_index: i + k, text: c },
        })),
      });
    }
    await sql`UPDATE legal_judgments SET indexed_at = ${Date.now()} WHERE id = ${id}`;
    done++; chunksTotal += chunks.length;
    console.log(`ok ${done + skipped + failed}/${picks.length} ${p.year} ${p.title.slice(0, 50)} | ${pages}p ${chunks.length} chunks`);
  } catch (err: any) {
    failed++;
    console.log(`FAILED ${p.year} ${p.title.slice(0, 50)}: ${String(err?.message || err).slice(0, 160)}`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`DONE loaded ${done}, skipped ${skipped}, failed ${failed}, chunks ${chunksTotal}, chunks the embedding server rejected ${droppedTotal}`);
process.exit(0);
