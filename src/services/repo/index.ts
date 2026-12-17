import crypto from "node:crypto";
import { emit } from "../bus/index.js";
import { deleteConversation, getConversation, listConversations, listRecentMessages } from "../chats/store.js";
import { pgData } from "../data/pg.js";
import { getPreferences } from "../preferences/index.js";
import { initializeMatterKnowledgeTree } from "../casebrain/index.js";

export type { Conversation, Message } from "../chats/store.js";

export interface Vakil {
  id: string;
  name: string;
  purpose: string;
  instructions: string;
  look: any;
  status: "idle" | "thinking" | "working" | "paused" | "error";
  activity?: string | null;
  localAccess?: boolean;
  model?: string | null;
  createdAt: number;
}

export interface Matter {
  id: string;
  userId: string;
  title: string;
  client: string;
  court: string;
  status: "active" | "on_hold" | "closed";
  nextDate: string | null;
  notes: string;
  stage: MatterStage;
  intake: MatterIntake | null;
  handedOverAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export const MATTER_STAGES = ["received", "reviewing", "drafting", "review", "closed"] as const;
export type MatterStage = (typeof MATTER_STAGES)[number];

/** What the person told counsel when handing the case over. */
export interface MatterIntake {
  brief: string;
  caseType: string;
  oppositeParty: string;
  keyDates: Array<{ label: string; date: string }>;
  outcome: string;
  urgency: "routine" | "soon" | "urgent";
  deadline: string;
}

export interface MatterEvent {
  id: string;
  matterId: string;
  type: "stage" | "note" | "checkpoint" | "deliverable";
  stage: MatterStage | null;
  title: string;
  body: string;
  conversationId: string | null;
  artifactId: string | null;
  /** Checkpoints only: waiting for the person, approved, or sent back with changes. */
  status: "open" | "approved" | "changes" | null;
  resolutionNote: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface DocumentArtifact {
  id: string;
  vakilId: string;
  conversationId?: string | null;
  title: string;
  filename: string;
  kind: string;
  content: string;
  summary?: string | null;
  metadata?: any;
  fileId?: string | null;
  pdfFileId?: string | null;
  docxFileId?: string | null;
  createdAt: number;
  updatedAt: number;
}

type Row = Record<string, any>;

// ---------------- AGENTS ----------------
const toVakil = (r: Row): Vakil => ({
  id: r.id,
  name: r.name,
  purpose: r.purpose || "",
  instructions: r.instructions || "",
  look: r.look && typeof r.look === "object" && Object.keys(r.look).length ? r.look : { color: "#3B82F6", shape: "circle" },
  status: (r.status as Vakil["status"]) || "idle",
  activity: null,
  localAccess: r.local_access === true,
  model: r.model || null,
  createdAt: Number(r.created_at) || Date.now(),
});

/** The user's own agents plus the shared built-in ones. */
export async function listVakils(userId: string): Promise<Vakil[]> {
  const sql = await pgData();
  const rows = await sql`SELECT * FROM app_vakils WHERE user_id = ${userId} OR user_id = '' ORDER BY created_at ASC, id ASC`;
  return rows.map(toVakil);
}

/** A Vakil is visible to its owner, and shared built-in agents (no owner) are visible to everyone. */
export async function getVakilForUser(id: string, userId: string): Promise<Vakil | null> {
  const sql = await pgData();
  const rows = await sql`SELECT * FROM app_vakils WHERE id = ${id} AND (user_id = ${userId} OR user_id = '') LIMIT 1`;
  return rows[0] ? toVakil(rows[0]) : null;
}

export async function createVakil(input: {
  name: string;
  purpose: string;
  instructions?: string;
  look?: any;
  userId: string;
}): Promise<Vakil> {
  if (!input.userId) throw new Error("A Vakil needs an owner.");
  const sql = await pgData();
  const id = `vakil_${crypto.randomUUID().slice(0, 8)}`;
  const look = input.look && typeof input.look === "object" ? input.look : { color: "#1E3A8A", shape: "circle" };
  const rows = await sql`
    INSERT INTO app_vakils (id, user_id, name, purpose, instructions, look, status, created_at)
    VALUES (${id}, ${input.userId}, ${input.name}, ${input.purpose}, ${input.instructions || ""}, ${sql.json(look)}, 'idle', ${Date.now()})
    RETURNING *`;
  const vakil = toVakil(rows[0]);
  emit({ type: "vakil", vakilId: vakil.id, userId: input.userId, data: vakil });
  return vakil;
}

/** Only the owner can delete a Vakil; shared built-in agents cannot be deleted. */
export async function deleteVakil(id: string, userId: string): Promise<boolean> {
  if (!userId) return false;
  const sql = await pgData();
  const rows = await sql`DELETE FROM app_vakils WHERE id = ${id} AND user_id = ${userId} RETURNING id`;
  if (rows.length) {
    emit({ type: "vakil_deleted", vakilId: id, userId, data: { id } });
    return true;
  }
  return false;
}

// ---------------- MATTERS ----------------
const toMatter = (r: Row): Matter => ({
  id: r.id,
  userId: r.user_id,
  title: r.title,
  client: r.client,
  court: r.court,
  status: r.status,
  nextDate: r.next_date ?? null,
  notes: r.notes,
  stage: (MATTER_STAGES as readonly string[]).includes(r.stage) ? r.stage : "received",
  intake: r.intake ?? null,
  handedOverAt: r.handed_over_at == null ? null : Number(r.handed_over_at),
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

export async function listMatters(userId: string): Promise<Matter[]> {
  if (!userId) return [];
  const sql = await pgData();
  const rows = await sql`SELECT * FROM app_matters WHERE user_id = ${userId} ORDER BY updated_at DESC`;
  return rows.map(toMatter);
}

export async function createMatter(input: { userId: string; title: string; client?: string; court?: string; nextDate?: string; notes?: string; intake?: MatterIntake | null }): Promise<Matter> {
  if (!input.userId) throw new Error("A matter needs an owner.");
  const sql = await pgData();
  const now = Date.now();
  const id = `matter_${crypto.randomUUID()}`;
  const handedOverAt = input.intake ? now : null;
  const rows = await sql`
    INSERT INTO app_matters (id, user_id, title, client, court, status, next_date, notes, stage, intake, handed_over_at, created_at, updated_at)
    VALUES (${id}, ${input.userId}, ${input.title.trim()}, ${input.client?.trim() || ""}, ${input.court?.trim() || ""}, 'active',
            ${input.nextDate || null}, ${input.notes?.trim() || ""}, 'received', ${input.intake ? sql.json(input.intake as any) : null}, ${handedOverAt}, ${now}, ${now})
    RETURNING *`;
  const matter = toMatter(rows[0]);
  if (input.intake) {
    await initializeMatterKnowledgeTree(input.userId, id, {
      title: matter.title,
      client: matter.client,
      court: matter.court,
      intake: input.intake,
    });
    await addMatterEvent({ matterId: id, userId: input.userId, type: "stage", stage: "received", title: "Case handed over", body: "Your counsel has your brief and is going through it." });
  }
  return matter;
}

export const MATTER_STATUSES = ["active", "on_hold", "closed", "archived"] as const;

/** Moves a matter between active, on hold, closed and archived. Someone else's matter is not found. */
export async function setMatterStatus(id: string, userId: string, status: (typeof MATTER_STATUSES)[number]): Promise<Matter | null> {
  const sql = await pgData();
  const rows = await sql`UPDATE app_matters SET status = ${status}, updated_at = ${Date.now()} WHERE id = ${id} AND user_id = ${userId} RETURNING *`;
  return rows[0] ? toMatter(rows[0]) : null;
}

export async function setMatterNextDate(id: string, userId: string, nextDate: string | null): Promise<Matter | null> {
  const sql = await pgData();
  const rows = await sql`UPDATE app_matters SET next_date = ${nextDate}, updated_at = ${Date.now()} WHERE id = ${id} AND user_id = ${userId} RETURNING *`;
  return rows[0] ? toMatter(rows[0]) : null;
}

/** The placeholder name a matter has until the papers have been read. */
export const UNNAMED_MATTER = "New case";

/**
 * Fills in what the papers showed. Only empty details (and the placeholder name) are filled: anything the lawyer typed or
 * edited is never overwritten.
 */
export async function fillMatterDetails(id: string, userId: string, found: { title?: string; client?: string; court?: string }): Promise<void> {
  const sql = await pgData();
  await sql`
    UPDATE app_matters SET
      title = CASE WHEN title = ${UNNAMED_MATTER} AND ${found.title || ""} <> '' THEN ${found.title || ""} ELSE title END,
      client = CASE WHEN client = '' AND ${found.client || ""} <> '' THEN ${found.client || ""} ELSE client END,
      court = CASE WHEN court = '' AND ${found.court || ""} <> '' THEN ${found.court || ""} ELSE court END,
      updated_at = ${Date.now()}
    WHERE id = ${id} AND user_id = ${userId}`;
}

/** Renames a matter only if it still has the title the papers gave it (a name the lawyer typed is never overwritten). */
export async function renameMatterIfTitle(id: string, userId: string, from: string, to: string): Promise<void> {
  const sql = await pgData();
  await sql`UPDATE app_matters SET title = ${to.slice(0, 200)}, updated_at = ${Date.now()} WHERE id = ${id} AND user_id = ${userId} AND title = ${from}`;
}

/**
 * Deletes a matter with its timeline, case file, papers and every chat under it. Notes and automations that pointed at it
 * are kept and simply detached.
 */
export async function deleteMatter(id: string, userId: string): Promise<boolean> {
  const sql = await pgData();
  const owned = await sql`SELECT 1 FROM app_matters WHERE id = ${id} AND user_id = ${userId} LIMIT 1`;
  if (!owned.length) return false;
  const { deleteDocumentsByIds, listMatterDocuments } = await import("../documents/index.js");
  const docs = await listMatterDocuments(userId, id).catch(() => []);
  if (docs.length) await deleteDocumentsByIds(userId, docs.map((d) => d.id)).catch(() => undefined);
  const detach = async (run: () => Promise<unknown>) => {
    try { await run(); } catch { /* the table does not exist when its feature was never used */ }
  };
  // The chats under the matter go with it, with their messages, artifacts and chat-only papers.
  const chats = await sql`SELECT id FROM chat_conversations WHERE matter_id = ${id} AND user_id = ${userId}`.catch(() => []);
  for (const chat of chats) await deleteConversation(chat.id as string, userId).catch((err) => console.warn("[matters] could not delete a chat:", (err as Error).message));
  await detach(() => sql`UPDATE user_notes SET matter_id = NULL WHERE matter_id = ${id} AND user_id = ${userId}`);
  await detach(() => sql`UPDATE automations SET matter_id = NULL WHERE matter_id = ${id} AND user_id = ${userId}`);
  await detach(async () => (await import("../casebrain/index.js")).deleteMatterNodes(userId, id));
  await detach(() => sql`DELETE FROM matter_sides WHERE matter_id = ${id} AND user_id = ${userId}`);
  await detach(() => sql`DELETE FROM matter_case_files WHERE matter_id = ${id} AND user_id = ${userId}`);
  await sql`DELETE FROM app_matter_events WHERE matter_id = ${id} AND user_id = ${userId}`;
  await sql`DELETE FROM app_matters WHERE id = ${id} AND user_id = ${userId}`;
  return true;
}

// ---------------- MATTER TIMELINE ----------------
const toEvent = (r: Row): MatterEvent => ({
  id: r.id,
  matterId: r.matter_id,
  type: r.type,
  stage: r.stage ?? null,
  title: r.title,
  body: r.body,
  conversationId: r.conversation_id ?? null,
  artifactId: r.artifact_id ?? null,
  status: r.status ?? null,
  resolutionNote: r.resolution_note ?? null,
  createdAt: Number(r.created_at),
  resolvedAt: r.resolved_at == null ? null : Number(r.resolved_at),
});

export async function listMatterEvents(matterId: string, userId: string): Promise<MatterEvent[]> {
  const sql = await pgData();
  const rows = await sql`SELECT * FROM app_matter_events WHERE matter_id = ${matterId} AND user_id = ${userId} ORDER BY created_at ASC`;
  return rows.map(toEvent);
}

/** Records something on a matter's timeline. A stage event also moves the matter to that stage. */
export async function addMatterEvent(input: {
  matterId: string;
  userId: string;
  type: MatterEvent["type"];
  stage?: MatterStage | null;
  title: string;
  body?: string;
  conversationId?: string | null;
  artifactId?: string | null;
}): Promise<MatterEvent> {
  const sql = await pgData();
  const now = Date.now();
  const id = `mev_${crypto.randomUUID()}`;
  const rows = await sql`
    INSERT INTO app_matter_events (id, matter_id, user_id, type, stage, title, body, conversation_id, artifact_id, status, created_at)
    VALUES (${id}, ${input.matterId}, ${input.userId}, ${input.type}, ${input.stage ?? null}, ${input.title.slice(0, 200)}, ${(input.body ?? "").slice(0, 2000)},
            ${input.conversationId ?? null}, ${input.artifactId ?? null}, ${input.type === "checkpoint" ? "open" : null}, ${now})
    RETURNING *`;
  if (input.stage) await sql`UPDATE app_matters SET stage = ${input.stage}, updated_at = ${now} WHERE id = ${input.matterId} AND user_id = ${input.userId}`;
  emit({ type: "matter_event", userId: input.userId, vakilId: "", data: { matterId: input.matterId, id } } as any);
  return toEvent(rows[0]);
}

/** The person answers a checkpoint: approve it, or send it back with a note. */
export async function resolveMatterCheckpoint(eventId: string, matterId: string, userId: string, resolution: "approved" | "changes", note: string): Promise<MatterEvent | null> {
  const sql = await pgData();
  const now = Date.now();
  const rows = await sql`
    UPDATE app_matter_events SET status = ${resolution}, resolution_note = ${note.slice(0, 2000) || null}, resolved_at = ${now}
    WHERE id = ${eventId} AND matter_id = ${matterId} AND user_id = ${userId} AND type = 'checkpoint' AND status = 'open'
    RETURNING *`;
  if (!rows[0]) return null;
  const event = toEvent(rows[0]);
  await addMatterEvent({
    matterId: event.matterId,
    userId,
    type: "note",
    stage: resolution === "approved" ? "reviewing" : "drafting",
    title: resolution === "approved" ? "You approved: " + event.title : "You asked for changes: " + event.title,
    body: note,
    conversationId: event.conversationId,
  });
  return event;
}

const plain = (text: string, max: number) => {
  const flat = text.replace(/```[\s\S]*?```/g, " ").replace(/[#*_`>|\[\]]/g, "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

/** Counsel has picked up a question on a matter: the matter moves from "received" (or "ready for review") to "reviewing". */
export async function noteMatterWorkStarted(matterId: string, userId: string, conversationId: string, question: string): Promise<void> {
  const matter = await getMatterForUser(matterId, userId);
  if (!matter || matter.stage === "reviewing" || matter.stage === "drafting" || matter.stage === "closed") return;
  await addMatterEvent({ matterId, userId, type: "stage", stage: "reviewing", title: "Counsel started work", body: plain(question, 200), conversationId });
}

/** Counsel finished an answer on a matter: a short update, and one checkpoint waiting for the person's say-so. */
export async function noteMatterAnswered(matterId: string, userId: string, conversationId: string, answer: string): Promise<void> {
  const summary = plain(answer, 320);
  if (!summary) return;
  await addMatterEvent({ matterId, userId, type: "note", title: "Update from counsel", body: summary, conversationId });
  // Only a substantial answer is worth stopping the person for; a one-line reply is not.
  if (answer.length >= 600 && !(await hasOpenCheckpoint(matterId, userId))) {
    await addMatterEvent({
      matterId,
      userId,
      type: "checkpoint",
      stage: "review",
      title: "Review counsel's findings",
      body: "Check that counsel has the facts right before the next step.",
      conversationId,
    });
  }
}

/** A finished document on a matter: it goes on the case file, and the person is asked to approve it. */
export async function noteMatterDeliverable(conversationId: string | null | undefined, userId: string, artifact: { id: string; title: string }): Promise<void> {
  if (!conversationId) return;
  const matterId = (await getConversation(conversationId, userId))?.matterId;
  if (!matterId) return;
  await addMatterEvent({ matterId, userId, type: "deliverable", stage: "drafting", title: artifact.title, body: "Added to the case file.", conversationId, artifactId: artifact.id });
  await addMatterEvent({ matterId, userId, type: "checkpoint", stage: "review", title: `Approve “${artifact.title}”`, body: "Read the draft and approve it, or tell counsel what to change.", conversationId, artifactId: artifact.id });
}

/** True when this matter already has a checkpoint waiting for the person. */
export async function hasOpenCheckpoint(matterId: string, userId: string): Promise<boolean> {
  const sql = await pgData();
  const rows = await sql`SELECT 1 FROM app_matter_events WHERE matter_id = ${matterId} AND user_id = ${userId} AND type = 'checkpoint' AND status = 'open' LIMIT 1`;
  return rows.length > 0;
}

/** One of this user's matters, for building a prompt; someone else's matter is simply not found. */
export async function getMatterForUser(id: string, userId: string): Promise<Matter | null> {
  const sql = await pgData();
  const rows = await sql`SELECT * FROM app_matters WHERE id = ${id} AND user_id = ${userId} LIMIT 1`;
  return rows[0] ? toMatter(rows[0]) : null;
}

// ---------------- ARTIFACTS ----------------
const toArtifact = (r: Row): DocumentArtifact => ({
  id: r.id,
  vakilId: r.vakil_id,
  conversationId: r.conversation_id || null,
  title: r.title,
  filename: r.filename || `${(r.title || "document").toLowerCase().replace(/[^a-z0-9]+/g, "_")}.pdf`,
  kind: r.kind || "document",
  content: r.content || "",
  summary: r.summary || null,
  metadata: r.metadata ?? null,
  fileId: r.file_id || null,
  pdfFileId: r.pdf_file_id || null,
  docxFileId: r.docx_file_id || null,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

export async function listArtifacts(userId: string, options?: { agentOnly?: boolean; conversationId?: string; limit?: number; offset?: number }): Promise<DocumentArtifact[]> {
  if (!userId) return [];
  const sql = await pgData();
  const rows = await sql`
    SELECT * FROM app_artifacts
    WHERE user_id = ${userId}
    ${options?.agentOnly ? sql`AND conversation_id IS NOT NULL AND vakil_id <> ''` : sql``}
    ${options?.conversationId ? sql`AND conversation_id = ${options.conversationId}` : sql``}
    ORDER BY created_at DESC, id DESC
    ${options?.limit == null ? sql`` : sql`LIMIT ${options.limit} OFFSET ${options.offset ?? 0}`}`;
  return rows.map(toArtifact);
}

/** Lightweight artifact rows for the workspace snapshot; full content is fetched only when opened. */
export async function listArtifactSummaries(userId: string, limit?: number, conversationId?: string, offset = 0): Promise<DocumentArtifact[]> {
  if (!userId) return [];
  const sql = await pgData();
  const rows = await sql`
    SELECT id, user_id, vakil_id, conversation_id, title, filename, kind, ''::text AS content, summary, metadata,
           file_id, pdf_file_id, docx_file_id, created_at, updated_at
    FROM app_artifacts
    WHERE user_id = ${userId}
      ${conversationId ? sql`AND conversation_id = ${conversationId}` : sql``}
    ORDER BY created_at DESC, id DESC
    ${limit == null ? sql`` : sql`LIMIT ${limit} OFFSET ${offset}`}`;
  return rows.map(toArtifact);
}

/** An artifact is returned only to the user who owns it. */
export async function getArtifactForUser(id: string, userId: string): Promise<DocumentArtifact | null> {
  if (!userId) return null;
  const sql = await pgData();
  const rows = await sql`SELECT * FROM app_artifacts WHERE id = ${id} AND user_id = ${userId} LIMIT 1`;
  return rows[0] ? toArtifact(rows[0]) : null;
}

export async function deleteArtifactForUser(id: string, userId: string): Promise<boolean> {
  if (!userId) return false;
  const sql = await pgData();
  const rows = await sql`DELETE FROM app_artifacts WHERE id = ${id} AND user_id = ${userId} RETURNING id`;
  if (rows.length) {
    emit({ type: "artifact_deleted", id, userId });
    return true;
  }
  return false;
}

/** The same document saved twice (a second click on "Open" or "Download") returns the first copy. */
export async function findDuplicateArtifact(userId: string, conversationId: string | null, title: string, content: string): Promise<DocumentArtifact | null> {
  if (!userId) return null;
  const sql = await pgData();
  const rows = await sql`
    SELECT * FROM app_artifacts
    WHERE user_id = ${userId} AND conversation_id IS NOT DISTINCT FROM ${conversationId} AND title = ${title} AND content = ${content}
    LIMIT 1`;
  return rows[0] ? toArtifact(rows[0]) : null;
}

/** The user's edit of their own document or plan: new text (and title), and the fresh PDF when there is one. */
export async function updateArtifactForUser(
  id: string,
  userId: string,
  changes: { title?: string; content?: string; pdfFileId?: string | null; metadata?: any },
): Promise<DocumentArtifact | null> {
  if (!userId) return null;
  const sql = await pgData();
  const rows = await sql`
    UPDATE app_artifacts SET
      title = COALESCE(${changes.title ?? null}, title),
      content = COALESCE(${changes.content ?? null}, content),
      pdf_file_id = COALESCE(${changes.pdfFileId ?? null}, pdf_file_id),
      metadata = COALESCE(${changes.metadata ? sql.json(changes.metadata) : null}, metadata),
      updated_at = ${Date.now()}
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING *`;
  // No "artifact" event here: the store opens the panel on that event, and an edit must not reopen a closed one.
  return rows[0] ? toArtifact(rows[0]) : null;
}

export async function saveArtifact(data: {
  vakilId: string;
  conversationId?: string | null;
  title: string;
  filename?: string;
  kind?: string;
  content: string;
  summary?: string | null;
  metadata?: any;
  fileId?: string | null;
  pdfFileId?: string | null;
  docxFileId?: string | null;
  userId: string;
}): Promise<DocumentArtifact> {
  if (!data.userId) throw new Error("A document needs an owner.");
  const sql = await pgData();
  const id = `art_${crypto.randomUUID()}`;
  const now = Date.now();
  const filename =
    data.filename ||
    `${(data.title || "document").toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 50)}.pdf`;

  const rows = await sql`
    INSERT INTO app_artifacts (id, user_id, vakil_id, conversation_id, title, filename, kind, content, summary, metadata, file_id, pdf_file_id, docx_file_id, created_at, updated_at)
    VALUES (${id}, ${data.userId}, ${data.vakilId}, ${data.conversationId || null}, ${data.title}, ${filename}, ${data.kind || "document"}, ${data.content},
            ${data.summary || null}, ${data.metadata ? sql.json(data.metadata) : null}, ${data.fileId || null}, ${data.pdfFileId || null},
            ${data.docxFileId || null}, ${now}, ${now})
    RETURNING *`;
  const artifact = toArtifact(rows[0]);
  emit({ type: "artifact", vakilId: data.vakilId, userId: data.userId, data: artifact });
  void noteMatterDeliverable(data.conversationId, data.userId, { id: artifact.id, title: artifact.title }).catch((err) => console.error("[matters] could not record the deliverable:", err instanceof Error ? err.message : err));
  return artifact;
}

// ---------------- COUNTS (admin overview) ----------------
export async function countData(): Promise<{ vakils: number; artifacts: number; files: number }> {
  const sql = await pgData();
  const [row] = await sql`
    SELECT (SELECT COUNT(*) FROM app_vakils)::int AS vakils,
           (SELECT COUNT(*) FROM app_artifacts)::int AS artifacts,
           (SELECT COUNT(*) FROM app_files)::int AS files`;
  return { vakils: Number(row.vakils), artifacts: Number(row.artifacts), files: Number(row.files) };
}

// ---------------- SNAPSHOT COMPILER ----------------
export async function getSnapshot(userId: string) {
  if (!userId) throw new Error("A signed-in user is required to build a snapshot.");
  const snapshotPageSize = 50;
  // Everything here comes from PostgreSQL and only includes this user's rows (plus the shared built-in agents).
  const [vakils, messages, conversationRows, artifactRows, preferences] = await Promise.all([
    listVakils(userId),
    listRecentMessages(userId, 100),
    listConversations(userId, undefined, undefined, { limit: snapshotPageSize + 1 }),
    listArtifactSummaries(userId, snapshotPageSize + 1),
    getPreferences(userId),
  ]);
  const conversations = conversationRows.slice(0, snapshotPageSize);
  const artifacts = artifactRows.slice(0, snapshotPageSize);

  return {
    preferences,
    vakils,
    messages,
    artifacts,
    conversations,
    hasMoreConversations: conversationRows.length > snapshotPageSize,
    routines: [],
    triggers: [],
    rules: [],
    memories: [],
    skills: [],
    passwords: [],
    channels: [],
    computer: {
      mode: "local",
      docker: false,
      image: "default",
      model: "qwen2.5-7b",
      models: ["qwen2.5-7b"],
      computerTool: "none",
      hasKey: true,
      keySource: "env",
      cloudKey: null,
      openRouter: null,
      nvidia: null,
      groq: null,
      antigravity: null,
      triggersKey: null,
      sky: false,
      composio: false,
    },
    apps: [],
  };
}
