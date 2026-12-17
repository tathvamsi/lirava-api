import { Hono } from "hono";
import { createMatter, fillMatterDetails, renameMatterIfTitle, UNNAMED_MATTER, deleteMatter, MATTER_STATUSES, setMatterNextDate, setMatterStatus, getMatterForUser, listMatterEvents, listMatters, resolveMatterCheckpoint, } from "../services/repo/index.js";
import { getCaseFile, queueNewPapers } from "../services/casefile/index.js";
import { deriveDetails, inferSides, isCivil, nextHearing, isSide, oppositeOf, routeDocuments, sidesAreClear } from "../services/casefile/analysis.js";
import { caseFileJobRunning, startCaseFileJob } from "../services/casefile/background.js";
import { clearMatterSide, getMatterSide, setMatterSide } from "../services/casefile/side.js";
import { attachDocumentsToMatter, listMatterDocuments } from "../services/documents/index.js";
import { clearDraftedArguments, draftAndResearch } from "../services/casebrain/draft.js";
import { createNode, deleteNode, ensureSections, importCaseFile, listNodes, updateNode } from "../services/casebrain/index.js";
import { requireAuth } from "../middleware/auth.js";
export const mattersRoutes = new Hono();
mattersRoutes.use("*", requireAuth);
mattersRoutes.get("/", async (c) => c.json({ matters: await listMatters(c.get("user").id) }));
const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value);
/** What the person told counsel at handover. Anything missing or malformed is dropped rather than trusted. */
function cleanIntake(value) {
    if (!value || typeof value !== "object")
        return null;
    const raw = value;
    const brief = text(raw.brief, 5000);
    if (!brief)
        return null;
    const urgency = raw.urgency === "urgent" || raw.urgency === "soon" ? raw.urgency : "routine";
    const keyDates = (Array.isArray(raw.keyDates) ? raw.keyDates : [])
        .slice(0, 12)
        .map((item) => ({ label: text(item?.label, 120), date: text(item?.date, 10) }))
        .filter((item) => item.label && isDate(item.date));
    const deadline = text(raw.deadline, 10);
    return {
        brief,
        caseType: text(raw.caseType, 80),
        oppositeParty: text(raw.oppositeParty, 200),
        keyDates,
        outcome: text(raw.outcome, 1000),
        urgency,
        deadline: isDate(deadline) ? deadline : "",
    };
}
mattersRoutes.post("/", async (c) => {
    const body = (await c.req.json().catch(() => null));
    // A matter can be started with nothing but papers: it is named after what they show once they have been read.
    const title = text(body?.title, 200) || UNNAMED_MATTER;
    const intake = cleanIntake(body?.intake);
    if (body?.intake && !intake)
        return c.json({ error: "Tell your counsel a little about the case first." }, 400);
    const nextDate = text(body?.nextDate, 32) || intake?.deadline || "";
    const matter = await createMatter({
        userId: c.get("user").id, // never taken from the request body
        title,
        client: text(body?.client, 200),
        court: text(body?.court, 200),
        nextDate,
        notes: text(body?.notes, 5000),
        intake,
    });
    return c.json({ matter }, 201);
});
/** One matter with its timeline. Someone else's matter is reported as not found. */
mattersRoutes.get("/:id", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    return c.json({ matter, events: await listMatterEvents(matter.id, userId) });
});
/** The case file built from this matter's documents (null until a build has been started). */
mattersRoutes.get("/:id/case-file", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    return c.json({ caseFile: await getCaseFile(userId, matter.id) });
});
/**
 * Starts building the case file, or carries on with a build in progress. Each call works for a short while and
 * returns; call again while the status is "building". `restart: true` throws away a finished one and reads again.
 */
mattersRoutes.post("/:id/case-file/build", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    const body = (await c.req.json().catch(() => null));
    const restart = body?.restart === true;
    const retryFailed = body?.retryFailed === true;
    // Reading happens on the server in the background; this returns at once and the page watches the status.
    startCaseFileJob(userId, matter.id, { restart, retryFailed });
    const current = await getCaseFile(userId, matter.id).catch(() => null);
    if (restart || !current || (retryFailed && current.unread.length)) {
        return c.json({ caseFile: { status: "building", progress: { done: 0, total: 0, failed: 0 }, unread: [], content: null, skipped: [], checkpointEventId: null, error: null, updatedAt: Date.now() } });
    }
    return c.json({ caseFile: current });
});
/** Puts papers the user already uploaded into this matter. No chat is started. */
mattersRoutes.post("/:id/documents", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    const body = (await c.req.json().catch(() => null));
    const ids = (Array.isArray(body?.fileIds) ? body.fileIds : []).filter((v) => typeof v === "string").slice(0, 100);
    const attached = await attachDocumentsToMatter(userId, ids, matter.id);
    // The papers are read on the server from here, whether or not the page stays open.
    if (attached > 0) {
        // Papers added to a matter that was already read are queued on their own, so only they are read and the case tree gains just their items.
        if (!caseFileJobRunning(matter.id))
            await queueNewPapers(userId, matter.id).catch(() => false);
        startCaseFileJob(userId, matter.id);
    }
    return c.json({ attached });
});
/**
 * What the master made of the papers: which specialist took each document, who the documents name as accused, victim,
 * complainant and witnesses, and which side the lawyer has said we are on (null until they answer).
 */
mattersRoutes.get("/:id/analysis", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    const [docs, caseFile, ourSide] = await Promise.all([listMatterDocuments(userId, matter.id), getCaseFile(userId, matter.id), getMatterSide(userId, matter.id)]);
    const sides = caseFile?.content ? inferSides(caseFile.content.parties) : null;
    const details = sides ? { ...(caseFile?.details ?? deriveDetails(sides, docs.map((d) => d.kind ?? "other"), "")), oppositeParty: ourSide ? oppositeOf(sides, ourSide.side) : "" } : null;
    const content = caseFile?.content ?? null;
    const highlights = content
        ? {
            chronology: [...content.chronology].sort((a, b) => a.date.localeCompare(b.date)).slice(0, 15).map((e) => ({ date: e.date, what: e.what, source: e.source })),
            facts: content.facts.slice(0, 10).map((f) => ({ text: f.text, source: f.source })),
            claims: content.claims.slice(0, 8).map((f) => ({ text: f.text, source: f.source })),
            counts: { documents: content.documents.length, parties: content.parties.length, events: content.chronology.length, facts: content.facts.length },
        }
        : null;
    return c.json({
        highlights,
        details,
        nextHearing: content ? nextHearing(content.chronology, new Date().toISOString().slice(0, 10)) : null,
        routing: routeDocuments(docs.map((d) => ({ id: d.id, name: d.name, kind: d.kind, status: d.status, duplicateOf: d.duplicateOf }))),
        caseFile: caseFile ? { status: caseFile.status, progress: caseFile.progress, unread: caseFile.unread, error: caseFile.error } : null,
        sides,
        clear: sides ? sidesAreClear(sides) : false,
        ourSide,
        // The question to put to the lawyer: asked as soon as the papers have been read, and until it is answered.
        civil: content ? isCivil(content.parties) : false,
        mustAskSide: caseFile?.status === "ready" && !ourSide,
    });
});
/** The lawyer's answer to "are we for the accused or for the victim?". */
mattersRoutes.put("/:id/side", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    const body = (await c.req.json().catch(() => null));
    if (body?.side === null) {
        await clearMatterSide(userId, matter.id);
        return c.json({ ourSide: null });
    }
    if (!isSide(body?.side))
        return c.json({ error: "Say whether we act for the accused or for the victim." }, 400);
    const party = text(body?.party, 200);
    // Now we know who the client is, so the matter's client is filled in (only if it was left empty).
    if (party)
        await fillMatterDetails(matter.id, userId, { client: party }).catch(() => undefined);
    const before = await getMatterSide(userId, matter.id);
    const saved = await setMatterSide(userId, matter.id, body.side, party);
    // A case name the papers produced ("Manjunath Gowda v. Shivu") is rewritten around our client once we know who that is. A name the lawyer typed is left alone.
    if (party) {
        const view = await getCaseFile(userId, matter.id);
        // Only the first name on the other side goes in a case name ("Prakash Hegde v. Meera Iyer"), not everyone listed.
        const opposite = (view?.content ? oppositeOf(inferSides(view.content.parties), body.side) : "").split(", ")[0] ?? "";
        const derived = view?.details?.title;
        if (derived && matter.title === derived && opposite) {
            const title = body.side === "accused" ? `${opposite} v. ${party}` : `${party} v. ${opposite}`;
            await renameMatterIfTitle(matter.id, userId, matter.title, title).catch(() => undefined);
        }
    }
    // With the side known, arguments for it are drafted from the case in the background (and any drafted for the other side are cleared).
    void (async () => {
        if (before && before.side !== body.side)
            await clearDraftedArguments(userId, matter.id);
        await draftAndResearch(userId, matter.id);
    })().catch((err) => console.warn("[draft] could not draft arguments:", err.message));
    const caseFile = await getCaseFile(userId, matter.id);
    const opposite = caseFile?.content ? oppositeOf(inferSides(caseFile.content.parties), body.side) : "";
    return c.json({ ourSide: saved, oppositeParty: opposite });
});
// ---------------- The case knowledge tree ----------------
/** The tree for this matter (its starting sections are created on first use). */
mattersRoutes.get("/:id/nodes", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    let nodes = await listNodes(userId, matter.id);
    if (nodes.length === 0) {
        await ensureSections(userId, matter.id);
        nodes = await listNodes(userId, matter.id);
    }
    return c.json({ nodes });
});
mattersRoutes.post("/:id/nodes", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    const body = (await c.req.json().catch(() => null));
    const node = body ? await createNode(userId, matter.id, body) : null;
    if (!node)
        return c.json({ error: "A node needs a kind and a title, and its parent must be in this matter." }, 400);
    return c.json({ node }, 201);
});
/** Pulls what the papers say (parties, dates, facts, claims) into the tree as proposed nodes the lawyer can confirm. */
mattersRoutes.post("/:id/nodes/import", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    const { added } = await importCaseFile(userId, matter.id);
    return c.json({ added, nodes: await listNodes(userId, matter.id) });
});
/** Drafts the arguments for our side from the case, then has the research agent link them to what backs them up and add the law they rest on. */
mattersRoutes.post("/:id/nodes/research", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    const body = (await c.req.json().catch(() => null));
    const result = await draftAndResearch(userId, matter.id, { all: body?.all === true }).catch((err) => {
        console.warn("[research] failed:", err.message);
        return null;
    });
    if (!result)
        return c.json({ error: "The research agent could not finish. Please try again." }, 502);
    return c.json({ ...result, nodes: await listNodes(userId, matter.id) });
});
mattersRoutes.patch("/:id/nodes/:nodeId", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    const body = (await c.req.json().catch(() => null));
    const node = body ? await updateNode(userId, matter.id, c.req.param("nodeId"), body) : null;
    if (!node)
        return c.json({ error: "That node was not found, or the change is not allowed." }, 404);
    return c.json({ node });
});
mattersRoutes.delete("/:id/nodes/:nodeId", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    if (!(await deleteNode(userId, matter.id, c.req.param("nodeId"))))
        return c.json({ error: "Node not found." }, 404);
    return c.json({ ok: true, nodes: await listNodes(userId, matter.id) });
});
/** Changes a matter's status or nextDate. */
mattersRoutes.patch("/:id", async (c) => {
    const body = (await c.req.json().catch(() => null));
    const hasStatus = body !== null && Object.prototype.hasOwnProperty.call(body, "status");
    const hasNextDate = body !== null && Object.prototype.hasOwnProperty.call(body, "nextDate");
    const status = hasStatus ? MATTER_STATUSES.find((s) => s === body?.status) : undefined;
    if (hasStatus && !status)
        return c.json({ error: "Status must be active, on_hold, closed or archived." }, 400);
    let nextDate;
    if (hasNextDate) {
        const raw = body?.nextDate;
        if (raw === null || raw === "") {
            nextDate = "";
        }
        else if (typeof raw === "string" && isDate(raw.trim())) {
            nextDate = raw.trim();
        }
        else {
            return c.json({ error: "nextDate must be YYYY-MM-DD or empty." }, 400);
        }
    }
    if (!status && nextDate === undefined) {
        return c.json({ error: "Provide status or nextDate to update." }, 400);
    }
    const userId = c.get("user").id;
    const id = c.req.param("id");
    let matter = null;
    if (status) {
        matter = await setMatterStatus(id, userId, status);
        if (!matter)
            return c.json({ error: "Matter not found." }, 404);
    }
    if (nextDate !== undefined) {
        matter = await setMatterNextDate(id, userId, nextDate);
        if (!matter)
            return c.json({ error: "Matter not found." }, 404);
    }
    return c.json({ matter });
});
/** Deletes a matter for good, with its timeline, case file and papers. Every chat under it is deleted too. */
mattersRoutes.delete("/:id", async (c) => {
    const ok = await deleteMatter(c.req.param("id"), c.get("user").id);
    if (!ok)
        return c.json({ error: "Matter not found." }, 404);
    return c.json({ ok: true });
});
mattersRoutes.post("/:id/checkpoints/:eventId", async (c) => {
    const userId = c.get("user").id;
    const matter = await getMatterForUser(c.req.param("id"), userId);
    if (!matter)
        return c.json({ error: "Matter not found." }, 404);
    const body = (await c.req.json().catch(() => null));
    const resolution = body?.resolution === "approved" || body?.resolution === "changes" ? body.resolution : null;
    if (!resolution)
        return c.json({ error: "Approve it or ask for changes." }, 400);
    const note = text(body?.note, 2000);
    if (resolution === "changes" && !note)
        return c.json({ error: "Say what should change." }, 400);
    const event = await resolveMatterCheckpoint(c.req.param("eventId"), matter.id, userId, resolution, note);
    if (!event)
        return c.json({ error: "That checkpoint is no longer waiting." }, 409);
    return c.json({ event, events: await listMatterEvents(matter.id, userId) });
});
