/**
 * The case file: what a matter's documents say, as parties, a dated chronology, facts and claims,
 * each tied to the document and page it came from. This is step one of working a case: everything
 * later (issues, research, drafting) builds on facts the lawyer has confirmed here.
 *
 * Building is resumable. Each call reads as many windows of text as fits in a time budget, saves its
 * progress, and returns. The caller keeps calling until the status is "ready". That keeps every request
 * short enough for serverless hosting, and a slow model never loses finished work.
 */
import { llmModel } from "../agent/providers.js";
import { getLlmClient } from "../agent/client.js";
import { getSql } from "../db/postgres.js";
import { withSchemaLock } from "../db/schema-lock.js";
import { listMatterDocuments } from "../documents/index.js";
import { kindPriority } from "../documents/classify.js";
import { addMatterEvent, fillMatterDetails } from "../repo/index.js";
import { deriveDetails, inferSides } from "./analysis.js";
import { EXTRACTION_SYSTEM, extractionPrompt, joinChunks, mergeCaseFile, normalizePages, parseWindowJson, planWindows, } from "./extract.js";
// A criminal file runs to dozens of documents. The build is resumable, so a larger limit costs time, not reliability.
const MAX_DOCUMENTS = 40;
const MAX_TOTAL_WINDOWS = 120;
/** How many windows are read by the model at the same time. */
const CONCURRENCY = Math.max(1, Number(process.env.CASEFILE_CONCURRENCY || 3));
const DEFAULT_BUDGET_MS = 100_000;
const CALL_TIMEOUT_MS = 80_000;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS matter_case_files (
  matter_id           TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL,
  status              TEXT NOT NULL,
  progress            JSONB,
  data                JSONB,
  checkpoint_event_id TEXT,
  error               TEXT,
  updated_at          BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS matter_case_files_user_idx ON matter_case_files (user_id);
`;
let ready = null;
async function pg() {
    const sql = getSql();
    if (!sql)
        throw new Error("DATABASE_URL is not configured.");
    if (!ready) {
        ready = withSchemaLock(sql, async (tx) => {
            await tx.unsafe(SCHEMA);
        }).catch((err) => {
            ready = null;
            throw err;
        });
    }
    await ready;
    return sql;
}
// ---------------- Reading ----------------
async function loadPages(userId, documentId) {
    const sql = await pg();
    const rows = await sql `SELECT page, text FROM document_chunks WHERE document_id = ${documentId} AND user_id = ${userId} ORDER BY page ASC, idx ASC`;
    const byPage = new Map();
    for (const row of rows) {
        const page = Number(row.page);
        const chunks = byPage.get(page) ?? [];
        chunks.push(row.text);
        byPage.set(page, chunks);
    }
    return Array.from(byPage.entries()).map(([page, chunks]) => ({ page, text: joinChunks(chunks) }));
}
async function askWindow(documentName, windowText) {
    const t0 = Date.now();
    try {
        return await askWindowOnce(documentName, windowText);
    }
    finally {
        console.log(`[Timing] case file window of ${documentName}: ${Date.now() - t0}ms (${windowText.length} chars)`);
    }
}
async function askWindowOnce(documentName, windowText) {
    const client = getLlmClient();
    const messages = [
        { role: "system", content: EXTRACTION_SYSTEM },
        { role: "user", content: extractionPrompt(documentName, windowText) },
    ];
    // First try asks the server for strict JSON; if that is refused or unparseable, try once more as plain text.
    for (const strict of [true, false]) {
        try {
            const res = await client.chat.completions.create({
                model: llmModel(),
                messages,
                temperature: 0,
                max_tokens: Number(process.env.CASEFILE_MAX_TOKENS || 2400), // a full window of a long paper needs more than 900: a cut-off reply is unreadable JSON and the part is lost
                ...(strict ? { response_format: { type: "json_object" } } : {}),
            }, { timeout: CALL_TIMEOUT_MS });
            const parsed = parseWindowJson(res.choices[0]?.message?.content ?? "");
            if (parsed)
                return parsed;
        }
        catch (err) {
            console.warn("[casefile] model call failed:", err.message);
        }
    }
    return null;
}
// ---------------- Storage ----------------
async function readRow(userId, matterId) {
    const sql = await pg();
    const rows = await sql `SELECT * FROM matter_case_files WHERE matter_id = ${matterId} AND user_id = ${userId} LIMIT 1`;
    return rows[0] ?? null;
}
async function save(userId, matterId, patch) {
    const sql = await pg();
    const now = Date.now();
    await sql `
    INSERT INTO matter_case_files (matter_id, user_id, status, progress, data, checkpoint_event_id, error, updated_at)
    VALUES (${matterId}, ${userId}, ${patch.status}, ${patch.progress ? sql.json(patch.progress) : null},
            ${patch.data ? sql.json(patch.data) : null}, ${patch.checkpointEventId ?? null}, ${patch.error ?? null}, ${now})
    ON CONFLICT (matter_id) DO UPDATE SET
      status = EXCLUDED.status,
      progress = EXCLUDED.progress,
      data = COALESCE(EXCLUDED.data, matter_case_files.data),
      checkpoint_event_id = COALESCE(EXCLUDED.checkpoint_event_id, matter_case_files.checkpoint_event_id),
      error = EXCLUDED.error,
      updated_at = EXCLUDED.updated_at
    WHERE matter_case_files.user_id = EXCLUDED.user_id`;
}
function unreadOf(progress) {
    const byName = new Map();
    for (const w of progress?.failedWindows ?? [])
        byName.set(w.name, (byName.get(w.name) ?? 0) + 1);
    return Array.from(byName, ([name, parts]) => ({ name, parts }));
}
function toView(row) {
    const progress = (row.progress ?? null);
    const data = (row.data ?? null);
    return {
        status: row.status,
        progress: { done: progress?.done ?? 0, total: progress?.total ?? 0, failed: progress?.failed ?? 0 },
        unread: unreadOf(progress),
        content: data?.content ?? null,
        skipped: data?.skipped ?? [],
        details: data?.details ?? null,
        checkpointEventId: row.checkpoint_event_id ?? null,
        error: row.error ?? null,
        updatedAt: Number(row.updated_at),
    };
}
/**
 * The case file as the record shows it. What the client told their own lawyer (a document typed "client instructions") is the
 * client's version and privileged, so it is kept OUT of this content: nothing downstream can state it as established fact.
 * Pass `includePrivileged` to get everything, as the case tree does in order to file it in its own section.
 */
export async function getCaseFile(userId, matterId, options = {}) {
    const row = await readRow(userId, matterId);
    if (!row)
        return null;
    const view = toView(row);
    if (view.content && !options.includePrivileged)
        view.content = splitPrivileged(view.content, await privilegedDocumentIds(userId, matterId)).record;
    return view;
}
/** The documents the lawyer's client gave as instructions. */
export async function privilegedDocumentIds(userId, matterId) {
    const docs = await listMatterDocuments(userId, matterId);
    return new Set(docs.filter((d) => d.kind === "client_instruction").map((d) => d.id));
}
/** Separates what comes from privileged documents from what comes from the record. */
export function splitPrivileged(content, ids) {
    if (!ids.size)
        return { record: content, privileged: { parties: [], chronology: [], facts: [], claims: [] } };
    const isPriv = (x) => ids.has(x.source?.documentId);
    const part = (list) => ({ keep: list.filter((x) => !isPriv(x)), priv: list.filter(isPriv) });
    const parties = part(content.parties);
    const chronology = part(content.chronology);
    const facts = part(content.facts);
    const claims = part(content.claims);
    return {
        record: { ...content, parties: parties.keep, chronology: chronology.keep, facts: facts.keep, claims: claims.keep },
        privileged: { parties: parties.priv, chronology: chronology.priv, facts: facts.priv, claims: claims.priv },
    };
}
// ---------------- Building ----------------
/** Lists what will be read and what cannot be, and queues every window. */
async function plan(userId, matterId) {
    const all = await listMatterDocuments(userId, matterId);
    // Read the record of events (FIR, statements, reports) before the paperwork around it, so a build cut short by the limits loses the least.
    const docs = [...all].sort((a, b) => kindPriority(a.kind ?? "other") - kindPriority(b.kind ?? "other") || a.createdAt - b.createdAt);
    const skipped = [];
    const queue = [];
    let readable = 0;
    for (const doc of docs) {
        if (doc.duplicateOf) {
            const original = all.find((d) => d.id === doc.duplicateOf);
            skipped.push({ name: doc.name, reason: `Same text as "${original?.name ?? "an earlier upload"}", so it was read once.` });
            continue;
        }
        if (doc.status !== "ready") {
            skipped.push({ name: doc.name, reason: doc.note || "No readable text was found. A scanned document or photo needs OCR first." });
            continue;
        }
        if (readable >= MAX_DOCUMENTS) {
            skipped.push({ name: doc.name, reason: `Only the first ${MAX_DOCUMENTS} documents are read in one build.` });
            continue;
        }
        readable++;
        const windows = planWindows(await loadPages(userId, doc.id));
        for (let index = 0; index < windows.length; index++) {
            if (queue.length >= MAX_TOTAL_WINDOWS) {
                skipped.push({ name: doc.name, reason: "The rest of this document was not read: the build limit was reached." });
                break;
            }
            queue.push({ documentId: doc.id, index });
        }
    }
    return { progress: { queue, parts: {}, total: queue.length, done: 0, failed: 0 }, skipped };
}
const running = new Set();
/**
 * Starts a build (or restarts it) and works on it for up to `budgetMs`. Call again while the status is "building".
 * A finished case file is returned as it is unless `restart` is set.
 */
export async function advanceCaseFile(userId, matterId, options = {}) {
    const existing = await readRow(userId, matterId);
    const retrying = Boolean(options.retryFailed && existing?.progress?.failedWindows?.length);
    if (existing && existing.status === "ready" && !options.restart && !retrying)
        return toView(existing);
    // A build is already working on this matter (from here or from the background job): report it, never start a second one.
    if (running.has(matterId)) {
        return existing
            ? toView(existing)
            : { status: "building", progress: { done: 0, total: 0, failed: 0 }, unread: [], content: null, skipped: [], details: null, checkpointEventId: null, error: null, updatedAt: Date.now() };
    }
    running.add(matterId);
    try {
        const started = Date.now();
        const budget = options.budgetMs ?? DEFAULT_BUDGET_MS;
        let progress;
        let skipped = existing?.data?.skipped ?? [];
        if (!existing || existing.status === "failed" || options.restart || !existing.progress) {
            const planned = await plan(userId, matterId);
            progress = planned.progress;
            skipped = planned.skipped;
            if (!progress.total) {
                await save(userId, matterId, {
                    status: "failed",
                    progress,
                    data: { content: mergeCaseFile([]), skipped },
                    error: "There is no readable text in this matter yet. Upload the documents, or the scanned pages once OCR is available.",
                });
                return (await getCaseFile(userId, matterId));
            }
            await save(userId, matterId, { status: "building", progress, data: { content: mergeCaseFile([]), skipped }, error: null });
        }
        else {
            progress = existing.progress;
            if (retrying) {
                // Read again only the parts the model could not answer; everything already read is kept.
                const again = progress.failedWindows ?? [];
                progress.queue = again.map((w) => ({ documentId: w.documentId, index: w.index }));
                progress.done = Math.max(0, progress.done - again.length);
                progress.failed = 0;
                progress.failedWindows = [];
                await save(userId, matterId, { status: "building", progress, error: null });
            }
        }
        const docs = await listMatterDocuments(userId, matterId);
        const nameOf = (id) => docs.find((d) => d.id === id)?.name ?? "document";
        const pageCache = new Map();
        const pagesOf = async (id) => {
            if (!pageCache.has(id))
                pageCache.set(id, await loadPages(userId, id));
            return pageCache.get(id);
        };
        // Windows are cut once per document, and several are sent to the model at once (it is the slow part). Results are applied
        // in queue order and saved once per batch, so a build cut short still resumes from a consistent place.
        const windowCache = new Map();
        const windowsOf = async (id) => {
            if (!windowCache.has(id))
                windowCache.set(id, planWindows(await pagesOf(id)));
            return windowCache.get(id);
        };
        while (progress.queue.length && Date.now() - started < budget) {
            const batch = progress.queue.slice(0, CONCURRENCY);
            const replies = await Promise.all(batch.map(async (next) => {
                const target = (await windowsOf(next.documentId))[next.index];
                return target ? askWindow(nameOf(next.documentId), target.text) : null;
            }));
            batch.forEach((next, i) => {
                progress.queue.shift();
                progress.done++;
                const reply = replies[i];
                if (reply)
                    (progress.parts[next.documentId] ??= []).push(reply);
                else {
                    progress.failed++;
                    (progress.failedWindows ??= []).push({ documentId: next.documentId, index: next.index, name: nameOf(next.documentId) });
                }
            });
            await save(userId, matterId, { status: "building", progress, error: null });
        }
        if (progress.queue.length)
            return (await getCaseFile(userId, matterId));
        // Everything has been read: check each item against its document and combine.
        const parts = [];
        for (const doc of docs) {
            const windows = progress.parts[doc.id];
            if (!windows)
                continue;
            parts.push({ doc: { id: doc.id, name: doc.name, pages: doc.pages }, pages: normalizePages(await pagesOf(doc.id)), windows });
        }
        const content = mergeCaseFile(parts);
        let checkpointEventId = existing?.checkpoint_event_id ?? null;
        if (!checkpointEventId) {
            const event = await addMatterEvent({
                matterId,
                userId,
                type: "checkpoint",
                stage: "review",
                title: "Confirm the case facts",
                body: `Counsel read ${content.documents.length} document(s) and listed ${content.parties.length} parties, ${content.chronology.length} dated events and ${content.facts.length} facts. Check them before work continues.`,
            });
            checkpointEventId = event.id;
        }
        // Fill in the case name, forum and kind of case from what the papers say, where the lawyer has not given them.
        let details;
        try {
            const courtText = (await Promise.all(docs.slice(0, 10).map(async (d) => (await pagesOf(d.id)).slice(0, 2).map((p) => p.text).join(" ")))).join(" ");
            const found = deriveDetails(inferSides(content.parties), docs.map((d) => d.kind ?? "other"), courtText);
            details = found;
            await fillMatterDetails(matterId, userId, { title: found.title, court: found.court });
        }
        catch (err) {
            console.warn("[casefile] could not fill matter details:", err.message);
        }
        const allFailed = progress.failed >= progress.total;
        await save(userId, matterId, {
            status: allFailed ? "failed" : "ready",
            progress,
            data: { content, skipped, details },
            checkpointEventId,
            error: allFailed ? "The model could not read the documents. Try again in a moment." : null,
        });
        return (await getCaseFile(userId, matterId));
    }
    catch (err) {
        console.error("[casefile] build failed:", err.message);
        const row = await readRow(userId, matterId).catch(() => null);
        if (row)
            await save(userId, matterId, { status: "failed", progress: row.progress, error: "The case file could not be built. Try again." }).catch(() => { });
        throw err;
    }
    finally {
        running.delete(matterId);
    }
}
/**
 * Adds papers uploaded after the case file was built. Only the new papers are queued; everything already read is kept, so the
 * reader does a small amount of work and the case tree gains just the new items. Returns true when there is something to read
 * (the caller then starts the background job). Does nothing while a build is in progress on this server.
 */
export async function queueNewPapers(userId, matterId) {
    if (running.has(matterId))
        return false;
    const row = await readRow(userId, matterId);
    if (!row || row.status !== "ready" || !row.progress)
        return false;
    const progress = row.progress;
    const data = (row.data ?? {});
    const seen = new Set([...Object.keys(progress.parts ?? {}), ...(progress.failedWindows ?? []).map((w) => w.documentId)]);
    const skipped = [...(data.skipped ?? [])];
    const all = await listMatterDocuments(userId, matterId);
    const queue = [];
    let noted = false;
    for (const doc of all) {
        if (seen.has(doc.id) || skipped.some((x) => x.name === doc.name))
            continue;
        if (doc.duplicateOf) {
            const original = all.find((d) => d.id === doc.duplicateOf);
            skipped.push({ name: doc.name, reason: `Same text as "${original?.name ?? "an earlier upload"}", so it was read once.` });
            noted = true;
            continue;
        }
        if (doc.status !== "ready") {
            skipped.push({ name: doc.name, reason: doc.note || "No readable text was found. A scanned document or photo needs OCR first." });
            noted = true;
            continue;
        }
        const windows = planWindows(await loadPages(userId, doc.id));
        for (let index = 0; index < windows.length && queue.length < MAX_TOTAL_WINDOWS; index++)
            queue.push({ documentId: doc.id, index });
    }
    const merged = { content: data.content ?? mergeCaseFile([]), skipped, details: data.details };
    if (!queue.length) {
        if (noted)
            await save(userId, matterId, { status: "ready", progress, data: merged });
        return false;
    }
    progress.queue.push(...queue);
    progress.total += queue.length;
    await save(userId, matterId, { status: "building", progress, data: merged, error: null });
    return true;
}
/** Matters whose build was cut short (for example by a restart), so the server can pick them up again. */
export async function listBuildingCaseFiles() {
    const sql = await pg();
    const rows = await sql `SELECT user_id, matter_id FROM matter_case_files WHERE status = 'building'`;
    return rows.map((r) => ({ userId: r.user_id, matterId: r.matter_id }));
}
