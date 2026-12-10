/**
 * Full-text judgments (Supreme Court of India, from the open AWS dataset, CC BY 4.0). Kept apart from legal_cases, whose rows are
 * short checked summaries that the citation verifier trusts. Full text lives in PostgreSQL (legal_judgments); paragraph-sized chunks are
 * embedded into their own Qdrant collection (JUDGMENTS_QDRANT_COLLECTION), so statute search never returns a judgment by accident.
 */
import crypto from "node:crypto";
import { getSql } from "../db/postgres.js";
import { withSchemaLock, LEGAL_SCHEMA_LOCK_KEY } from "../db/schema-lock.js";
import { embedText } from "./embeddings.js";
import { getQdrant } from "./qdrant.js";
export const judgmentsCollection = () => process.env.JUDGMENTS_QDRANT_COLLECTION || "lirava_judgments";
const SCHEMA = `
CREATE TABLE IF NOT EXISTS legal_judgments (
  id               TEXT PRIMARY KEY,
  case_title       TEXT NOT NULL,
  citation         TEXT NOT NULL DEFAULT '',
  neutral_citation TEXT NOT NULL DEFAULT '',
  court            TEXT NOT NULL DEFAULT 'Supreme Court of India',
  year             INT NOT NULL,
  decision_date    TEXT NOT NULL DEFAULT '',
  judges           TEXT NOT NULL DEFAULT '',
  disposal         TEXT NOT NULL DEFAULT '',
  area             TEXT NOT NULL DEFAULT '',
  source           TEXT NOT NULL DEFAULT '',
  pages            INT NOT NULL DEFAULT 0,
  text             TEXT NOT NULL,
  created_at       BIGINT NOT NULL,
  indexed_at       BIGINT,
  tsv              TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(case_title, '') || ' ' || coalesce(citation, '') || ' ' || coalesce(neutral_citation, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(text, '')), 'C')
  ) STORED
);
CREATE INDEX IF NOT EXISTS legal_judgments_year_idx ON legal_judgments (year);
CREATE INDEX IF NOT EXISTS legal_judgments_neutral_idx ON legal_judgments (neutral_citation);
CREATE INDEX IF NOT EXISTS legal_judgments_tsv_idx ON legal_judgments USING GIN (tsv);
`;
let ready = null;
export async function ensureJudgmentsSchema() {
    const sql = getSql();
    if (!sql)
        throw new Error("DATABASE_URL is not configured.");
    if (!ready) {
        ready = withSchemaLock(sql, async (tx) => { await tx.unsafe(SCHEMA); }, LEGAL_SCHEMA_LOCK_KEY).catch((err) => { ready = null; throw err; });
    }
    await ready;
}
/** Cleans text taken from a Supreme Court Reports PDF: margin letters (A, B, C...), page headers, broken hyphens. */
export function cleanJudgmentText(raw) {
    return raw
        .replace(/\r/g, "")
        .replace(/\f/g, "\n\n")
        .split("\n")
        .map((l) => l.replace(/[ \t]{2,}[A-H]\s*$/, "").replace(/\s+$/, ""))
        .filter((l) => !/^\s*[A-H]?\s*$/.test(l) || l === "")
        .join("\n")
        .replace(/(\w)-\n(\w)/g, "$1$2")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}
/** Splits a judgment into chunks of about `target` characters on paragraph edges, never below `min` unless it is the last one. */
export function chunkJudgment(text, target = 1800, max = 2600) {
    const paras = text.split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);
    const out = [];
    let cur = "";
    const flush = () => { if (cur.trim())
        out.push(cur.trim()); cur = ""; };
    for (const p of paras) {
        if (p.length > max) {
            flush();
            for (let i = 0; i < p.length; i += target)
                out.push(p.slice(i, i + target + 200).trim());
            continue;
        }
        if (cur && cur.length + p.length > target)
            flush();
        cur += (cur ? "\n\n" : "") + p;
    }
    flush();
    return out.filter((c) => c.length > 80);
}
export function judgmentPointId(judgmentId, index) {
    const h = crypto.createHash("sha1").update(`judgment:${judgmentId}:${index}`).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export async function ensureJudgmentsCollection() {
    const qdrant = getQdrant();
    const name = judgmentsCollection();
    const exists = await qdrant.collectionExists(name).then((r) => Boolean(r?.exists ?? r)).catch(() => false);
    if (!exists) {
        await qdrant.createCollection(name, {
            vectors: { size: 1024, distance: "Cosine" },
            quantization_config: { scalar: { type: "int8", quantile: 0.99, always_ram: true } },
        });
    }
    for (const [field, schema] of [["judgment_id", "keyword"], ["year", "integer"]]) {
        await qdrant.createPayloadIndex(name, { field_name: field, field_schema: schema }).catch(() => { });
    }
}
/** Finds the paragraphs of judgments closest in meaning to the question. Returns [] if the index or embedding server is unreachable. */
export async function searchJudgments(query, limit = 5) {
    const q = query.trim();
    if (!q)
        return [];
    try {
        const vector = await embedText(q);
        const res = await getQdrant().query(judgmentsCollection(), { query: vector, limit, score_threshold: 0.3, with_payload: true });
        return (res.points || []).map((p) => ({
            score: p.score,
            judgment_id: p.payload.judgment_id,
            case_title: p.payload.case_title,
            citation: p.payload.citation,
            neutral_citation: p.payload.neutral_citation,
            year: p.payload.year,
            chunk_index: p.payload.chunk_index,
            excerpt: p.payload.text,
        }));
    }
    catch (err) {
        console.warn("[judgments] search failed:", err?.message || err);
        return [];
    }
}
