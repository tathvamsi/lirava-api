/**
 * Matter documents: text is extracted page by page, split into chunks, and stored in PostgreSQL
 * with a full-text index so questions can be answered from the right passage and cite its page.
 *
 * Everything is scoped to the owning user. A document is searchable in the chat it was attached to
 * and, when that chat belongs to a matter, in every chat of that matter.
 */
import JSZip from "jszip";
import { extractText } from "unpdf";
import { getSql } from "../db/postgres.js";
import { ensureEnglishTsv } from "../db/fts.js";
import { withSchemaLock } from "../db/schema-lock.js";
import { deleteFilesForUser } from "../files/index.js";
import { ocrEnabled, ocrFile } from "./ocr.js";
import { classifyDocument, contentFingerprint, isDocKind, type DocKind } from "./classify.js";
import { markdownSections, markitdownConvert, wantsMarkitdown } from "./markitdown.js";

export type IndexStatus = "ready" | "no_text" | "unsupported" | "failed";

export interface IndexResult {
  status: IndexStatus;
  pages: number;
  chunks: number;
  unit: "page" | "section";
  note?: string;
  /** Which reader produced the text: the MarkItDown service, or the built-in reader. Absent for files it does not apply to. */
  converter?: "markitdown" | "builtin";
}

export interface DocumentHit {
  documentId: string;
  name: string;
  page: number;
  unit: "page" | "section";
  text: string;
  rank: number;
  /** True for what the client told their own lawyer: privileged and not established fact. */
  privileged?: boolean;
}

const MAX_PAGES = 600;
const MAX_CHUNKS = 2500;
const CHUNK_CHARS = 900;
const CHUNK_OVERLAP = 150;
const SECTION_CHARS = 3000;
const MAX_XML_BYTES = 50 * 1024 * 1024;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS matter_documents (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  name            TEXT NOT NULL,
  mime            TEXT,
  conversation_id TEXT,
  matter_id       TEXT,
  unit            TEXT NOT NULL DEFAULT 'page',
  pages           INT NOT NULL DEFAULT 0,
  chunks          INT NOT NULL DEFAULT 0,
  status          TEXT NOT NULL,
  note            TEXT,
  created_at      BIGINT NOT NULL
);
ALTER TABLE matter_documents ADD COLUMN IF NOT EXISTS doc_kind TEXT;
ALTER TABLE matter_documents ADD COLUMN IF NOT EXISTS doc_kind_by TEXT;
ALTER TABLE matter_documents ADD COLUMN IF NOT EXISTS content_hash TEXT;
ALTER TABLE matter_documents ADD COLUMN IF NOT EXISTS converted_by TEXT;
CREATE INDEX IF NOT EXISTS matter_documents_user_matter_idx ON matter_documents (user_id, matter_id);
CREATE INDEX IF NOT EXISTS matter_documents_user_conv_idx ON matter_documents (user_id, conversation_id);

CREATE TABLE IF NOT EXISTS document_chunks (
  id          BIGSERIAL PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES matter_documents (id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL,
  page        INT NOT NULL,
  idx         INT NOT NULL,
  text        TEXT NOT NULL,
  tsv         TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', text)) STORED
);
CREATE INDEX IF NOT EXISTS document_chunks_tsv_idx ON document_chunks USING GIN (tsv);
CREATE INDEX IF NOT EXISTS document_chunks_doc_idx ON document_chunks (document_id, page, idx);
`;

let ready: Promise<void> | null = null;
async function pg() {
  const sql = getSql();
  if (!sql) throw new Error("DATABASE_URL is not configured.");
  if (!ready) {
    ready = withSchemaLock(sql, async (tx) => {
      await tx.unsafe(SCHEMA);
      await ensureEnglishTsv(tx, "document_chunks", "to_tsvector('english', text)");
    })
      .catch((err) => {
        ready = null;
        throw err;
      });
  }
  await ready;
  return sql;
}

// ---------------- Text extraction ----------------

const decodeXml = (value: string) =>
  value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));

/** Groups paragraphs into sections of roughly SECTION_CHARS, for formats that have no real pages. */
function toSections(paragraphs: string[]): string[] {
  const sections: string[] = [];
  let current = "";
  for (const paragraph of paragraphs) {
    if (current && current.length + paragraph.length > SECTION_CHARS) {
      sections.push(current);
      current = "";
    }
    current += (current ? "\n" : "") + paragraph;
  }
  if (current) sections.push(current);
  return sections;
}

async function docxParagraphs(buffer: Buffer): Promise<string[]> {
  const zip = await JSZip.loadAsync(buffer);
  const entry = zip.file("word/document.xml");
  if (!entry) return [];
  // Refuse a file that would expand into something enormous (a "zip bomb").
  const size = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
  if (size > MAX_XML_BYTES) throw new Error("The document is too large to read.");
  const xml = await entry.async("string");
  return xml
    .split(/<\/w:p>/)
    .map((paragraph) =>
      decodeXml(
        Array.from(paragraph.replace(/<w:br\s*\/?>/g, "<w:t> </w:t>").matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g))
          .map((m) => m[1])
          .join(""),
      ).trim(),
    )
    .filter(Boolean);
}

/** What OCR did for a file, so the lawyer can be told the text came from a scan. */
export interface OcrSummary {
  /** Pages whose text came from OCR. */
  pages: number;
  /** Pages OCR could not read well enough to trust; their text was left out. */
  unclear: number;
  /** Mean confidence of the pages that were kept, 0 to 100. */
  confidence: number;
  truncated: boolean;
  lang: string;
}

/** A page with fewer characters than this has no usable text layer (a scan, or a blank page). */
const EMPTY_PAGE_CHARS = 25;
/** OCR pages below this confidence are noise, and are not stored. */
const MIN_OCR_CONFIDENCE = 35;
const IMAGE_EXT = /\.(png|jpe?g|webp|tiff?)$/;

/**
 * Runs OCR and keeps only pages it can read. `wanted` lists the (zero-based) pages that need it; others are ignored.
 * Returns null when OCR is off or fails, so the caller falls back to "no readable text".
 */
async function readWithOcr(buffer: Buffer, wanted: number[]): Promise<{ texts: Map<number, string>; summary: OcrSummary } | null> {
  if (!ocrEnabled()) return null;
  try {
    const result = await ocrFile(buffer);
    const texts = new Map<number, string>();
    let unclear = 0;
    let confidenceSum = 0;
    for (const page of result.pages) {
      const index = page.page - 1;
      if (!wanted.includes(index)) continue;
      if (page.text.trim().length < EMPTY_PAGE_CHARS) continue; // truly blank, not "unclear"
      if (page.confidence < MIN_OCR_CONFIDENCE) {
        unclear++;
        continue;
      }
      texts.set(index, page.text);
      confidenceSum += page.confidence;
    }
    return {
      texts,
      summary: { pages: texts.size, unclear, confidence: texts.size ? Math.round(confidenceSum / texts.size) : 0, truncated: result.truncated, lang: result.lang },
    };
  } catch (err) {
    console.warn("[documents] OCR failed:", (err as Error).message);
    return null;
  }
}

/**
 * The text of a file, one entry per page (or per section for formats without pages).
 * With `ocr: true`, scanned pages and photos are read by the OCR service; the result then says so in `ocr`.
 */
export async function extractPages(
  name: string,
  mime: string,
  buffer: Buffer,
  options: { ocr?: boolean } = {},
): Promise<{ pages: string[]; unit: "page" | "section"; ocr?: OcrSummary; converter?: "markitdown" | "builtin" } | { unsupported: true }> {
  const lower = name.toLowerCase();
  if (mime.includes("pdf") || lower.endsWith(".pdf")) {
    const result = await extractText(new Uint8Array(buffer), { mergePages: false });
    const pages = (Array.isArray(result.text) ? result.text : [String(result.text ?? "")]).slice(0, MAX_PAGES);
    const empty = pages.flatMap((text, index) => (text.trim().length < EMPTY_PAGE_CHARS ? [index] : []));
    // OCR only when a real share of the pages has no text layer, so a text PDF with one blank page is not sent away.
    if (options.ocr && empty.length > 0 && empty.length / pages.length >= 0.25) {
      const read = await readWithOcr(buffer, empty);
      if (read) {
        read.texts.forEach((text, index) => (pages[index] = text));
        return { pages, unit: "page", ocr: read.summary };
      }
    }
    return { pages, unit: "page" };
  }
  if (options.ocr && ocrEnabled() && IMAGE_EXT.test(lower)) {
    const read = await readWithOcr(buffer, [0]);
    return { pages: [read?.texts.get(0) ?? ""], unit: "page", ...(read ? { ocr: read.summary } : {}) };
  }
  // Word, PowerPoint, Excel, HTML and the like are converted to Markdown by the conversion service, which keeps headings
  // and tables. If it is off or down, the built-in readers below take over (Word and plain text) or the file is unsupported.
  if (wantsMarkitdown(name)) {
    try {
      const { markdown } = await markitdownConvert(name, buffer);
      const pages = markdownSections(markdown, 1400, 600).slice(0, MAX_PAGES);
      if (pages.length) return { pages, unit: "section", converter: "markitdown" };
    } catch (err) {
      console.warn("[documents] conversion service failed, using the built-in reader:", (err as Error).message);
    }
  }
  if (lower.endsWith(".docx")) {
    return { pages: toSections(await docxParagraphs(buffer)).slice(0, MAX_PAGES), unit: "section", converter: "builtin" };
  }
  if (/\.(txt|md|csv|rtf)$/.test(lower) || mime.startsWith("text/")) {
    const lines = buffer.toString("utf8").replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
    return { pages: toSections(lines).slice(0, MAX_PAGES), unit: "section" };
  }
  return { unsupported: true };
}

/** Splits a page into overlapping chunks that break at sentence or word boundaries. */
export function chunkText(text: string, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= size) return clean ? [clean] : [];
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + size, clean.length);
    if (end < clean.length) {
      const window = clean.slice(start, end);
      const sentence = Math.max(window.lastIndexOf(". "), window.lastIndexOf("; "), window.lastIndexOf("? "));
      const space = window.lastIndexOf(" ");
      const cut = sentence > size * 0.5 ? sentence + 1 : space > size * 0.5 ? space : -1;
      if (cut > 0) end = start + cut;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

// ---------------- Indexing ----------------

/** Tells the lawyer the text came from a scan, so names, dates and amounts get checked against the original. */
function ocrNote(ocr: OcrSummary): string {
  const parts = [`Read from a scan (OCR, ${ocr.pages} page${ocr.pages === 1 ? "" : "s"}, ${ocr.confidence}% average confidence). Check names, dates and amounts against the original.`];
  if (ocr.unclear) parts.push(`${ocr.unclear} page${ocr.unclear === 1 ? " was" : "s were"} too unclear to read and left out.`);
  if (ocr.truncated) parts.push("Only the first 40 pages were read.");
  return parts.join(" ");
}

export async function indexDocument(input: {
  userId: string;
  fileId: string;
  name: string;
  mime: string;
  buffer: Buffer;
  conversationId?: string | null;
  matterId?: string | null;
}): Promise<IndexResult> {
  const sql = await pg();
  const now = Date.now();
  let result: IndexResult;
  let docKind: string | null = null;
  let contentHash: string | null = null;
  let converter: string | null = null;
  const rows: Array<{ document_id: string; user_id: string; page: number; idx: number; text: string }> = [];

  try {
    const extracted = await extractPages(input.name, input.mime, input.buffer, { ocr: true });
    if ("unsupported" in extracted) {
      result = { status: "unsupported", pages: 0, chunks: 0, unit: "page", note: "This file type is stored but its text is not searchable." };
    } else {
      docKind = classifyDocument(input.name, extracted.pages.join("\n")).kind;
      contentHash = contentFingerprint(extracted.pages);
      converter = extracted.converter ?? null;
      extracted.pages.forEach((pageText, pageIndex) => {
        // Converted Markdown keeps its line breaks, headings and tables: each section is one chunk. Other text is chunked as before.
        const pieces = extracted.converter === "markitdown" ? [pageText.trim()].filter(Boolean) : chunkText(pageText);
        pieces.forEach((text, idx) => {
          if (rows.length < MAX_CHUNKS) rows.push({ document_id: input.fileId, user_id: input.userId, page: pageIndex + 1, idx, text });
        });
      });
      result =
        rows.length === 0
          ? {
              status: "no_text",
              pages: extracted.pages.length,
              chunks: 0,
              unit: extracted.unit,
              note: ocrEnabled()
                ? "No readable text was found. If this is a scanned document, the scan reader (OCR) may be unavailable or the pages too faint: try again later or upload a clearer copy."
                : "This looks like a scan, and the scan reader (OCR) is not switched on for this server yet. Ask your administrator to turn it on, then upload it again.",
            }
          : {
              status: "ready",
              pages: extracted.pages.length,
              chunks: rows.length,
              unit: extracted.unit,
              ...(extracted.ocr ? { note: ocrNote(extracted.ocr) } : {}),
              ...(extracted.converter ? { converter: extracted.converter } : {}),
            };
    }
  } catch (err) {
    console.warn("[documents] could not read", input.name, (err as Error).message);
    result = { status: "failed", pages: 0, chunks: 0, unit: "page", note: "The file could not be read." };
  }

  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO matter_documents (id, user_id, name, mime, conversation_id, matter_id, unit, pages, chunks, status, note, created_at, doc_kind, doc_kind_by, content_hash, converted_by)
      VALUES (${input.fileId}, ${input.userId}, ${input.name}, ${input.mime}, ${input.conversationId ?? null}, ${input.matterId ?? null},
              ${result.unit}, ${result.pages}, ${result.chunks}, ${result.status}, ${result.note ?? null}, ${now},
              ${docKind}, ${docKind ? "auto" : null}, ${contentHash}, ${converter})
      ON CONFLICT (id) DO NOTHING`;
    for (let i = 0; i < rows.length; i += 200) {
      await tx`INSERT INTO document_chunks ${tx(rows.slice(i, i + 200), "document_id", "user_id", "page", "idx", "text")}`;
    }
  });
  return result;
}

/**
 * Reads a document again from the file as it was uploaded. For a scan that came back empty because the scan reader (OCR) was
 * busy or down, or a file that failed. The earlier empty record is replaced; the caller then lets the case file take it in.
 * Only a document that is not already readable is read again, so a good reading is never thrown away.
 */
export async function rereadDocument(userId: string, documentId: string): Promise<(IndexResult & { matterId: string | null }) | null> {
  const sql = await pg();
  const rows = await sql`SELECT id, name, mime, status, conversation_id, matter_id FROM matter_documents WHERE id = ${documentId} AND user_id = ${userId} LIMIT 1`;
  const doc = rows[0];
  if (!doc) return null;
  if (doc.status === "ready") return { status: "ready", pages: 0, chunks: 0, unit: "page", note: "Already read.", matterId: (doc.matter_id as string | null) ?? null };
  const { getFileForUser } = await import("../files/index.js");
  const file = await getFileForUser(documentId, userId);
  if (!file) return null;
  await sql.begin(async (tx) => {
    await tx`DELETE FROM document_chunks WHERE document_id = ${documentId} AND user_id = ${userId}`;
    await tx`DELETE FROM matter_documents WHERE id = ${documentId} AND user_id = ${userId}`;
  });
  const result = await indexDocument({
    userId,
    fileId: documentId,
    name: doc.name as string,
    mime: doc.mime as string,
    buffer: file.data,
    conversationId: (doc.conversation_id as string | null) ?? null,
    matterId: (doc.matter_id as string | null) ?? null,
  });
  return { ...result, matterId: (doc.matter_id as string | null) ?? null };
}

/** Ties documents to the chat (and matter) they are used in, so later questions can find them. */
export async function linkDocuments(userId: string, fileIds: string[], conversationId: string, matterId: string | null): Promise<void> {
  if (!fileIds.length) return;
  const sql = await pg();
  await sql`
    UPDATE matter_documents
    SET conversation_id = ${conversationId}, matter_id = COALESCE(${matterId}, matter_id)
    WHERE user_id = ${userId} AND id = ANY(${fileIds})`;
}

/** The text read from one of the user's own documents, page by page (null when it is not theirs). */
export async function getDocumentText(userId: string, documentId: string): Promise<{ name: string; mime: string; unit: string; pages: Array<{ page: number; text: string }> } | null> {
  const sql = await pg();
  const docs = await sql`SELECT name, mime, unit FROM matter_documents WHERE id = ${documentId} AND user_id = ${userId} LIMIT 1`;
  if (!docs[0]) return null;
  const rows = await sql`SELECT page, text FROM document_chunks WHERE document_id = ${documentId} AND user_id = ${userId} ORDER BY page ASC, idx ASC`;
  const byPage = new Map<number, string[]>();
  for (const r of rows) {
    const list = byPage.get(Number(r.page)) ?? [];
    list.push(r.text as string);
    byPage.set(Number(r.page), list);
  }
  const { joinChunks } = await import("../casefile/extract.js");
  return {
    name: docs[0].name as string,
    mime: docs[0].mime as string,
    unit: docs[0].unit as string,
    pages: Array.from(byPage.entries()).map(([page, chunks]) => ({ page, text: joinChunks(chunks) })),
  };
}

/** Puts already-uploaded papers into a matter (without any chat). Only the user's own papers are touched. */
export async function attachDocumentsToMatter(userId: string, fileIds: string[], matterId: string): Promise<number> {
  if (!fileIds.length) return 0;
  const sql = await pg();
  const rows = await sql`UPDATE matter_documents SET matter_id = ${matterId} WHERE user_id = ${userId} AND id = ANY(${fileIds}) RETURNING id`;
  return rows.length;
}

export async function indexedStatus(userId: string, fileIds: string[]): Promise<Map<string, IndexStatus>> {
  const map = new Map<string, IndexStatus>();
  if (!fileIds.length) return map;
  const sql = await pg();
  const rows = await sql`SELECT id, status FROM matter_documents WHERE user_id = ${userId} AND id = ANY(${fileIds})`;
  for (const row of rows) map.set(row.id as string, row.status as IndexStatus);
  return map;
}

// ---------------- Search ----------------

const STOP_WORDS = new Set(
  ("the and for are was were has have had not but you your with that this from they them their there what when where which who whom " +
    "will would shall should can could may might must any all some into onto upon under about above below between over than then " +
    "also been being its our out his her she him how why does did done per via yes").split(" "),
);

/** Words worth searching for, with legal numbers such as "483" kept. */
export function searchTerms(question: string): string[] {
  const seen = new Set<string>();
  for (const word of question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const isNumber = /^\p{N}+$/u.test(word);
    if ((word.length >= 3 || (isNumber && word.length >= 2)) && !STOP_WORDS.has(word)) seen.add(word);
    if (seen.size >= 14) break;
  }
  return [...seen];
}

export interface SearchScope {
  conversationId: string;
  matterId?: string | null;
  /** Knowledge bases attached to the chat or its matter; their files are searched too (see services/knowledge-bases). */
  knowledgeIds?: string[];
}

/**
 * The passages of this user's documents that best match the question, within the chat's scope
 * (documents attached to the chat, plus every document of the chat's matter).
 */
export async function searchDocuments(userId: string, scope: SearchScope, question: string, limit = 5): Promise<DocumentHit[]> {
  if (!userId) return [];
  const sql = await pg();
  const matterId = scope.matterId ?? null;
  const terms = searchTerms(question);
  // Files of attached knowledge bases. Left out of the SQL entirely when none are attached.
  const knowledgeIds = scope.knowledgeIds ?? [];
  const inKnowledge = knowledgeIds.length
    ? sql`OR d.id IN (SELECT document_id FROM knowledge_files WHERE user_id = ${userId} AND knowledge_id = ANY(${knowledgeIds}))`
    : sql``;

  const toHit = (r: Record<string, unknown>): DocumentHit => ({
    documentId: r.document_id as string,
    name: r.name as string,
    page: Number(r.page),
    unit: (r.unit as "page" | "section") ?? "page",
    text: r.text as string,
    rank: Number(r.rank ?? 0),
    privileged: r.doc_kind === "client_instruction",
  });

  if (terms.length) {
    const rows = await sql`
      SELECT c.document_id, d.name, d.unit, d.doc_kind, c.page, c.text, ts_rank_cd(c.tsv, q.query) AS rank
      FROM document_chunks c
      JOIN matter_documents d ON d.id = c.document_id
      CROSS JOIN (SELECT to_tsquery('english', ${terms.join(" | ")}) AS query) q
      WHERE c.user_id = ${userId} AND d.user_id = ${userId}
        AND c.tsv @@ q.query
        AND (d.conversation_id = ${scope.conversationId} OR (${matterId}::text IS NOT NULL AND d.matter_id = ${matterId}) ${inKnowledge})
      ORDER BY rank DESC, c.page ASC, c.idx ASC
      LIMIT ${limit}`;
    if (rows.length) return rows.map(toHit);
  }

  // The question shares no words with the documents (for example "summarise this"): start from the opening of each.
  const rows = await sql`
    SELECT DISTINCT ON (c.document_id) c.document_id, d.name, d.unit, d.doc_kind, c.page, c.text, 0 AS rank
    FROM document_chunks c
    JOIN matter_documents d ON d.id = c.document_id
    WHERE c.user_id = ${userId} AND d.user_id = ${userId}
      AND (d.conversation_id = ${scope.conversationId} OR (${matterId}::text IS NOT NULL AND d.matter_id = ${matterId}) ${inKnowledge})
    ORDER BY c.document_id, c.page ASC, c.idx ASC
    LIMIT ${limit}`;
  return rows.map(toHit);
}

// ---------------- Listing and cleanup ----------------

export interface DocumentSummary {
  id: string;
  name: string;
  status: IndexStatus;
  pages: number;
  unit: "page" | "section";
  note: string | null;
  conversationId: string | null;
  matterId: string | null;
  createdAt: number;
  /** What the document is (FIR, charge sheet, ...); "other" when it could not be told. Null for files read before types existed. */
  kind: DocKind | null;
  /** "auto" when guessed from the text, "user" when the lawyer set it. */
  kindBy: "auto" | "user" | null;
  /** Set when an earlier upload to the same matter has the same text: the id of that earlier copy. */
  duplicateOf?: string;
}

const kindOf = (value: unknown): DocKind | null => (isDocKind(value) ? value : null);

/** Newest first. Of several uploads with the same text, the earliest is the original and the rest point to it. */
export async function listMatterDocuments(userId: string, matterId: string): Promise<DocumentSummary[]> {
  const sql = await pg();
  const rows = await sql`
    SELECT id, name, status, pages, unit, note, conversation_id, matter_id, created_at, doc_kind, doc_kind_by, content_hash
    FROM matter_documents WHERE user_id = ${userId} AND matter_id = ${matterId} ORDER BY created_at DESC`;
  const original = new Map<string, { id: string; at: number }>();
  for (const r of rows) {
    const hash = r.content_hash as string | null;
    if (!hash) continue;
    const at = Number(r.created_at);
    const seen = original.get(hash);
    if (!seen || at < seen.at) original.set(hash, { id: r.id as string, at });
  }
  return rows.map((r) => {
    const hash = r.content_hash as string | null;
    const first = hash ? original.get(hash) : undefined;
    return {
      ...toSummary(r),
      ...(first && first.id !== r.id ? { duplicateOf: first.id } : {}),
    };
  });
}

/** Lets the lawyer correct a wrong guess. Returns false if the document is not theirs. */
export async function setDocumentKind(userId: string, documentId: string, kind: DocKind): Promise<boolean> {
  const sql = await pg();
  const rows = await sql`UPDATE matter_documents SET doc_kind = ${kind}, doc_kind_by = 'user' WHERE id = ${documentId} AND user_id = ${userId} RETURNING id`;
  return rows.length > 0;
}

const toSummary = (r: Record<string, unknown>): DocumentSummary => ({
  id: r.id as string,
  name: r.name as string,
  status: r.status as IndexStatus,
  pages: Number(r.pages),
  unit: r.unit as "page" | "section",
  note: (r.note as string | null) ?? null,
  conversationId: (r.conversation_id as string | null) ?? null,
  matterId: (r.matter_id as string | null) ?? null,
  createdAt: Number(r.created_at),
  kind: kindOf(r.doc_kind),
  kindBy: r.doc_kind_by === "auto" || r.doc_kind_by === "user" ? r.doc_kind_by : null,
});

/** The user's documents with these ids, newest first. Ids that are not theirs are simply absent. */
export async function describeDocuments(userId: string, ids: string[]): Promise<DocumentSummary[]> {
  if (!userId || !ids.length) return [];
  const sql = await pg();
  const rows = await sql`
    SELECT id, name, status, pages, unit, note, conversation_id, matter_id, created_at, doc_kind, doc_kind_by
    FROM matter_documents WHERE user_id = ${userId} AND id = ANY(${ids}) ORDER BY created_at DESC`;
  return rows.map(toSummary);
}

/** Removes these documents (their passages go with them) and the stored files behind them. */
export async function deleteDocumentsByIds(userId: string, ids: string[]): Promise<void> {
  if (!userId || !ids.length) return;
  const sql = await pg();
  const rows = await sql`DELETE FROM matter_documents WHERE user_id = ${userId} AND id = ANY(${ids}) RETURNING id`;
  await deleteFilesForUser(rows.map((row) => row.id as string), userId);
}

/** Deleting a chat removes the documents that belonged only to it (matter documents stay with the matter). */
export async function deleteChatOnlyDocuments(userId: string, conversationId: string): Promise<void> {
  const sql = await pg();
  const rows = await sql`
    DELETE FROM matter_documents WHERE user_id = ${userId} AND conversation_id = ${conversationId} AND matter_id IS NULL RETURNING id`;
  await deleteFilesForUser(rows.map((row) => row.id as string), userId);
}
