/**
 * Full-text judgments (Supreme Court of India, from the open AWS dataset, CC BY 4.0). Kept apart from legal_cases, whose rows are
 * short checked summaries that the citation verifier trusts. Full text lives in PostgreSQL (legal_judgments); paragraph-sized chunks are
 * embedded into their own Qdrant collection (JUDGMENTS_QDRANT_COLLECTION), so statute search never returns a judgment by accident.
 */
import crypto from "node:crypto";
import { config } from "../../config.js";
import { getSql } from "../db/postgres.js";
import { withSchemaLock, LEGAL_SCHEMA_LOCK_KEY } from "../db/schema-lock.js";
import { embedText } from "./embeddings.js";
import { getQdrant } from "./qdrant.js";

export const judgmentsCollection = () => process.env.JUDGMENTS_QDRANT_COLLECTION || "lirava_judgments";

export interface JudgmentRow {
  id: string;
  case_title: string;
  citation: string;
  neutral_citation: string;
  court: string;
  year: number;
  decision_date: string;
  judges: string;
  disposal: string;
  area: string;
  source: string;
  pages: number;
  text: string;
  created_at: number;
  indexed_at?: number | null;
}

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

let ready: Promise<void> | null = null;
export async function ensureJudgmentsSchema(): Promise<void> {
  const sql = getSql();
  if (!sql) throw new Error("DATABASE_URL is not configured.");
  if (!ready) {
    ready = withSchemaLock(sql, async (tx) => { await tx.unsafe(SCHEMA); }, LEGAL_SCHEMA_LOCK_KEY).catch((err) => { ready = null; throw err; });
  }
  await ready;
}

/** Cleans text taken from a Supreme Court Reports PDF: margin letters (A, B, C...), page headers, broken hyphens. */
export function cleanJudgmentText(raw: string): string {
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
export function chunkJudgment(text: string, target = 1800, max = 2600): string[] {
  const paras = text.split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);
  const out: string[] = [];
  let cur = "";
  const flush = () => { if (cur.trim()) out.push(cur.trim()); cur = ""; };
  for (const p of paras) {
    if (p.length > max) {
      flush();
      for (let i = 0; i < p.length; i += target) out.push(p.slice(i, i + target + 200).trim());
      continue;
    }
    if (cur && cur.length + p.length > target) flush();
    cur += (cur ? "\n\n" : "") + p;
  }
  flush();
  return out.filter((c) => c.length > 80);
}

export function judgmentPointId(judgmentId: string, index: number): string {
  const h = crypto.createHash("sha1").update(`judgment:${judgmentId}:${index}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export async function ensureJudgmentsCollection(): Promise<void> {
  const qdrant = getQdrant();
  const name = judgmentsCollection();
  const exists = await (qdrant as any).collectionExists(name).then((r: any) => Boolean(r?.exists ?? r)).catch(() => false);
  if (!exists) {
    await qdrant.createCollection(name, {
      vectors: { size: 1024, distance: "Cosine" },
      quantization_config: { scalar: { type: "int8", quantile: 0.99, always_ram: true } },
    });
  }
  for (const [field, schema] of [["judgment_id", "keyword"], ["year", "integer"]] as const) {
    await (qdrant as any).createPayloadIndex(name, { field_name: field, field_schema: schema }).catch(() => {});
  }
}

export interface JudgmentHit {
  score: number;
  judgment_id: string;
  case_title: string;
  citation: string;
  neutral_citation: string;
  year: number;
  chunk_index: number;
  excerpt: string;
}

/** Finds the paragraphs of judgments closest in meaning to the question. Returns [] if the index or embedding server is unreachable. */
export async function searchJudgments(query: string, limit = 5): Promise<JudgmentHit[]> {
  const q = query.trim();
  if (!q) return [];
  try {
    const vector = await embedText(q);
    const res = await getQdrant().query(judgmentsCollection(), { query: vector, limit, score_threshold: 0.3, with_payload: true });
    return (res.points || []).map((p: any) => ({
      score: p.score,
      judgment_id: p.payload.judgment_id,
      case_title: p.payload.case_title,
      citation: p.payload.citation,
      neutral_citation: p.payload.neutral_citation,
      year: p.payload.year,
      chunk_index: p.payload.chunk_index,
      excerpt: p.payload.text,
    }));
  } catch (err: any) {
    console.warn("[judgments] search failed:", err?.message || err);
    return [];
  }
}
