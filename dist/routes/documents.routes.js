import { Hono } from "hono";
import { matterOwned } from "../services/data/pg.js";
import { getDocumentText, listMatterDocuments, rereadDocument, setDocumentKind } from "../services/documents/index.js";
import { queueNewPapers } from "../services/casefile/index.js";
import { caseFileJobRunning, startCaseFileJob } from "../services/casefile/background.js";
import { DOC_KIND_LABEL, isDocKind } from "../services/documents/classify.js";
import { requireAuth } from "../middleware/auth.js";
export const documentsRoutes = new Hono();
documentsRoutes.use("*", requireAuth);
/** The documents indexed for one of the user's matters. Someone else's matter looks like one that does not exist. */
documentsRoutes.get("/", async (c) => {
    const userId = c.get("user").id;
    const matterId = c.req.query("matterId") || "";
    if (!matterId)
        return c.json({ error: "matterId is required" }, 400);
    if (!(await matterOwned(matterId, userId)))
        return c.json({ error: "Matter not found" }, 404);
    try {
        return c.json({ documents: await listMatterDocuments(userId, matterId), kinds: DOC_KIND_LABEL });
    }
    catch (err) {
        console.error("[documents] list failed:", err);
        return c.json({ error: "Could not load the documents." }, 500);
    }
});
/** The text read from one document, page by page, for the viewer. Someone else's document looks like one that does not exist. */
documentsRoutes.get("/:id/text", async (c) => {
    const doc = await getDocumentText(c.get("user").id, c.req.param("id")).catch(() => null);
    if (!doc)
        return c.json({ error: "Document not found" }, 404);
    return c.json(doc);
});
/** Correct the type the platform guessed. The case file reads the corrected type next time it is built. */
documentsRoutes.patch("/:id", async (c) => {
    const userId = c.get("user").id;
    const body = await c.req.json().catch(() => null);
    const kind = body?.kind;
    if (!isDocKind(kind))
        return c.json({ error: "kind must be one of: " + Object.keys(DOC_KIND_LABEL).join(", ") }, 400);
    try {
        // Someone else's document looks like one that does not exist.
        if (!(await setDocumentKind(userId, c.req.param("id"), kind)))
            return c.json({ error: "Document not found" }, 404);
        return c.json({ ok: true, kind });
    }
    catch (err) {
        console.error("[documents] set kind failed:", err);
        return c.json({ error: "Could not save the document type." }, 500);
    }
});
/** Reads a document that came back empty (a scan while the scan reader was down, or a failed file) again. A good reading is left alone. */
documentsRoutes.post("/:id/reread", async (c) => {
    const userId = c.get("user").id;
    try {
        const result = await rereadDocument(userId, c.req.param("id"));
        if (!result)
            return c.json({ error: "Document not found" }, 404);
        // Once it reads, the case file takes it in, and the case tree and arguments follow.
        if (result.status === "ready" && result.matterId && result.note !== "Already read.") {
            if (!caseFileJobRunning(result.matterId))
                await queueNewPapers(userId, result.matterId).catch(() => false);
            startCaseFileJob(userId, result.matterId);
        }
        return c.json({ status: result.status, note: result.note ?? null });
    }
    catch (err) {
        console.error("[documents] reread failed:", err);
        return c.json({ error: "Could not read the document again." }, 500);
    }
});
