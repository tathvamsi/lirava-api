import { Hono } from "hono";
import { parseVakilId } from "../services/agent/vakil-id.js";
import { requireAuth } from "../middleware/auth.js";
import { ChatError, listConversations, getConversation, createConversation, deleteConversation, renameConversation, setConversationMatter, moveConversation, setConversationFlags, listMessages, listMessagesAfter, setMessageFeedback, } from "../services/chats/store.js";
export const conversationsRoutes = new Hono();
// Every chat endpoint requires a signed-in user, and every query is scoped to that user.
conversationsRoutes.use("*", requireAuth);
function fail(c, err, fallback) {
    if (err instanceof ChatError)
        return c.json({ error: err.message }, err.status);
    console.error("[conversations]", err);
    return c.json({ error: fallback }, 500);
}
conversationsRoutes.get("/", async (c) => {
    const userId = c.get("user").id;
    const raw = c.req.query("vakilId");
    const matterId = c.req.query("matterId")?.trim() || undefined;
    const vakilId = parseVakilId(raw);
    if (raw !== undefined && !vakilId)
        return c.json({ error: "Invalid vakilId" }, 400);
    try {
        const rawLimit = c.req.query("limit");
        const limit = Number(rawLimit);
        const offset = Number(c.req.query("offset") || 0);
        if (rawLimit !== undefined) {
            if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0) {
                return c.json({ error: "Invalid conversation page." }, 400);
            }
            const conversations = await listConversations(userId, vakilId ?? undefined, matterId, { limit: limit + 1, offset });
            return c.json({ conversations: conversations.slice(0, limit), hasMore: conversations.length > limit });
        }
        return c.json({ conversations: await listConversations(userId, vakilId ?? undefined, matterId) });
    }
    catch (err) {
        return fail(c, err, "Failed to load conversations");
    }
});
conversationsRoutes.get("/:id", async (c) => {
    const userId = c.get("user").id;
    try {
        const conv = await getConversation(c.req.param("id"), userId);
        // Someone else's chat looks exactly like a chat that does not exist.
        if (!conv)
            return c.json({ error: "Conversation not found" }, 404);
        const messages = await listMessages(conv.id, userId);
        return c.json({ conversation: conv, messages });
    }
    catch (err) {
        return fail(c, err, "Failed to load conversation");
    }
});
conversationsRoutes.get("/:id/messages", async (c) => {
    const userId = c.get("user").id;
    const afterMessageId = c.req.query("after");
    if (!afterMessageId)
        return c.json({ error: "An after message id is required." }, 400);
    try {
        const conv = await getConversation(c.req.param("id"), userId);
        if (!conv)
            return c.json({ error: "Conversation not found" }, 404);
        return c.json({ messages: await listMessagesAfter(conv.id, userId, afterMessageId) });
    }
    catch (err) {
        return fail(c, err, "Failed to load new messages");
    }
});
conversationsRoutes.post("/", async (c) => {
    const userId = c.get("user").id;
    try {
        const body = await c.req.json();
        const vakilId = parseVakilId(body.vakilId);
        if (!vakilId)
            return c.json({ error: "A valid vakilId is required" }, 400);
        const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 200) : undefined;
        const id = typeof body.id === "string" && body.id.trim() ? body.id.trim() : undefined;
        const matterId = typeof body.matterId === "string" && body.matterId ? body.matterId : null;
        const conv = await createConversation(vakilId, title, userId, id, matterId);
        return c.json({ success: true, conversation: conv });
    }
    catch (err) {
        return fail(c, err, "Failed to create conversation");
    }
});
conversationsRoutes.delete("/:id", async (c) => {
    const userId = c.get("user").id;
    const id = c.req.param("id");
    try {
        const success = await deleteConversation(id, userId);
        if (!success)
            return c.json({ error: "Conversation not found" }, 404);
        return c.json({ success, id });
    }
    catch (err) {
        return fail(c, err, "Failed to delete conversation");
    }
});
conversationsRoutes.patch("/:id", async (c) => {
    const userId = c.get("user").id;
    const id = c.req.param("id");
    try {
        const body = await c.req.json();
        const { title, matterId } = body;
        if (typeof body.pinned === "boolean" || typeof body.archived === "boolean") {
            const flagged = await setConversationFlags(id, userId, {
                pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
                archived: typeof body.archived === "boolean" ? body.archived : undefined,
            });
            if (!flagged)
                return c.json({ error: "Conversation not found" }, 404);
            return c.json({ success: true, conversation: flagged });
        }
        if (typeof title !== "string" && matterId !== null && typeof matterId !== "string") {
            return c.json({ error: "title, matterId, pinned or archived is required" }, 400);
        }
        const conv = typeof title === "string"
            ? await renameConversation(id, userId, title.trim().slice(0, 200))
            : await setConversationMatter(id, userId, matterId);
        if (!conv)
            return c.json({ error: "Conversation not found" }, 404);
        return c.json({ success: true, conversation: conv });
    }
    catch (err) {
        return fail(c, err, "Failed to update conversation");
    }
});
conversationsRoutes.post("/:id/move", async (c) => {
    const userId = c.get("user").id;
    const id = c.req.param("id");
    try {
        const body = await c.req.json();
        const targetVakilId = parseVakilId(body.targetVakilId);
        if (!targetVakilId) {
            return c.json({ error: "A valid targetVakilId or targetVakilId is required" }, 400);
        }
        const conv = await moveConversation(id, userId, targetVakilId);
        if (!conv)
            return c.json({ error: "Conversation not found" }, 404);
        return c.json({ success: true, conversation: conv });
    }
    catch (err) {
        return fail(c, err, "Failed to move conversation");
    }
});
/** The lawyer's thumbs on one answer: { rating: "up" | "down" | null, reason?, comment?, shareContext? }. null clears it. */
conversationsRoutes.put("/:id/messages/:messageId/feedback", async (c) => {
    const userId = c.get("user").id;
    try {
        const body = (await c.req.json().catch(() => null));
        const rating = body?.rating;
        if (rating !== "up" && rating !== "down" && rating !== null)
            return c.json({ error: "rating must be up, down or null." }, 400);
        const feedback = await setMessageFeedback(userId, c.req.param("id"), c.req.param("messageId"), {
            rating, reason: body?.reason, comment: body?.comment, shareContext: body?.shareContext,
        });
        return c.json({ feedback });
    }
    catch (err) {
        return fail(c, err, "Could not save your feedback.");
    }
});
