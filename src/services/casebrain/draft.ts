/**
 * The drafting step of the case tree. Once the papers are read and the lawyer has said which side we act for, Lirava drafts the
 * arguments that side could make, from what is already on the case: the facts, events, evidence and people, and the other
 * side's allegations. Each drafted argument arrives as "to review", with the pages it rests on, tied to an issue where one fits,
 * and with the law it relies on from the legal library. The lawyer confirms the ones they will run and deletes the rest.
 *
 * It is held to the case: the model may only point at items already there, and an argument that no item backs is thrown away
 * rather than shown. So the Arguments section never holds a bare assertion, and nothing is stated as fact that the papers do not say.
 */
import crypto from "node:crypto";
import { getSql } from "../db/postgres.js";
import { getMatterForUser } from "../repo/index.js";
import { getCaseFile } from "../casefile/index.js";
import { getMatterSide } from "../casefile/side.js";
import { isCivil, sideDirective } from "../casefile/analysis.js";
import { listMatterDocuments } from "../documents/index.js";
import { deleteNode, ensureSections, listNodes, type CaseNode, type NodeSource } from "./index.js";
import { addLinks, askModel, researchArguments, researchLaw, type ResearchResult } from "./research.js";

const SUPPORT_KINDS = new Set(["fact", "event", "evidence", "party"]);
const MAX_DRAFTS = 6;
const MAX_ITEMS = 150;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/** Lower-case words only, so "Delay in the FIR." and "delay in the fir" count as the same argument. */
const normal = (s: string) => s.toLowerCase().replace(/[^a-z0-9ऀ-෿ ]+/g, " ").replace(/\s+/g, " ").trim();

export interface DraftedArgument {
  /** A new issue this argument answers, as 'new:N' (resolved to the Nth new issue), when the model named one. */
  newIssue?: number;
  title: string;
  reasoning: string;
  /** Ids of the items that back it: at least one, and all of them on the case already. */
  supports: string[];
  issueId: string | null;
}

function describe(n: CaseNode): string {
  const where = n.sources[0]?.name ? ` [${n.sources[0].name}${n.sources[0].page ? `, p. ${n.sources[0].page}` : ""}]` : "";
  return `${n.id} | ${n.kind}${n.date ? ` ${n.date}` : ""} | ${clip(n.title, 220)}${where}`;
}

export function draftPrompt(input: { directive: string; matterLine: string; brief: string; items: CaseNode[]; allegations: CaseNode[]; issues: CaseNode[]; existing: CaseNode[]; issuesWanted?: boolean }): string {
  return [
    "You are drafting counsel for a lawyer in India. From the case below, draft the arguments OUR SIDE could make.",
    input.directive,
    "",
    "Rules:",
    "- Use only the ITEMS and ALLEGATIONS listed. Do not state anything as a fact that is not in them. Do not invent dates, names, sections or cases.",
    "- Every argument must rest on at least one ITEM, given by its id. An argument you cannot tie to an item must not be drafted.",
    "- An argument must HELP our side. Check each one: if the item it rests on actually favours the other side, or is neutral, do not draft it. A point that only repeats a procedural step without a real consequence is not an argument.",
    "- Do not draft an argument about a document nobody has produced. Aim for four to six well-founded arguments when the case supports that many.",
    "- Prefer arguments that answer an ALLEGATION, or that turn on a weakness the items show (delay, contradiction, a missing step, no independent witness, doubtful recovery or proof).",
    "- Each argument is one sentence a lawyer could say in court, then one or two sentences of reasoning. No legal citations: the law is looked up separately.",
    `- Draft at most ${MAX_DRAFTS}, strongest first. Fewer is better than padding. Do not repeat the ARGUMENTS ALREADY ON THE CASE.`,
    "",
    `CASE: ${input.matterLine}`,
    input.brief ? `LAWYER'S BRIEF: ${clip(input.brief, 1500)}` : "",
    "",
    "ALLEGATIONS made in the papers (id | text):",
    ...(input.allegations.length ? input.allegations.map((a) => `${a.id} | ${clip(a.title, 220)}`) : ["(none)"]),
    "",
    "ISSUES (id | text):",
    ...(input.issues.length ? input.issues.map((i) => `${i.id} | ${clip(i.title, 200)}`) : ["(none)"]),
    "",
    "ARGUMENTS ALREADY ON THE CASE:",
    ...(input.existing.length ? input.existing.map((a) => `- ${clip(a.title, 200)}`) : ["(none)"]),
    "",
    "ITEMS (id | kind date | text [source]):",
    ...input.items.map(describe),
    "",
    input.issuesWanted
      ? `ISSUES: the case has few issues listed. Also list up to four ISSUES the court will have to decide, each as a short neutral question (for example "Whether the recovery of the weapon is reliable"). Give each argument the issue it answers as "new:1" (the first new issue), "new:2", and so on, or an existing issue id.`
      : "",
    'Reply with JSON only: {"new_issues":["..."],"arguments":[{"title":"...","reasoning":"...","supports":["<item id>"],"issue":"<issue id, new:N or null>"}]}',
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/** Reads the reply, dropping anything not tied to a real item and anything already on the case. Pure, so it can be tested without a model. */
export function parseDrafts(raw: string, items: CaseNode[], issues: CaseNode[], existing: CaseNode[]): DraftedArgument[] {
  let data: any;
  try {
    const text = raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    data = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    return [];
  }
  const itemIds = new Set(items.filter((n) => SUPPORT_KINDS.has(n.kind)).map((n) => n.id));
  const issueIds = new Set(issues.map((i) => i.id));
  const taken = existing.map((a) => normal(a.title));
  const out: DraftedArgument[] = [];
  for (const entry of Array.isArray(data?.arguments) ? data.arguments : []) {
    const title = typeof entry?.title === "string" ? entry.title.replace(/\s+/g, " ").trim().slice(0, 300) : "";
    if (title.length < 12) continue;
    const key = normal(title);
    if (taken.some((t) => t === key || (t.length > 20 && (t.includes(key) || key.includes(t))))) continue;
    const supports: string[] = Array.from(new Set<string>((Array.isArray(entry.supports) ? entry.supports : []).filter((id: unknown): id is string => typeof id === "string" && itemIds.has(id)))).slice(0, 6);
    if (!supports.length) continue; // nothing on the case backs it, so it is not offered
    taken.push(key);
    out.push({
      title,
      reasoning: typeof entry?.reasoning === "string" ? entry.reasoning.replace(/\s+/g, " ").trim().slice(0, 700) : "",
      supports,
      issueId: typeof entry?.issue === "string" && issueIds.has(entry.issue) ? entry.issue : null,
      ...(typeof entry?.issue === "string" && /^new:[1-4]$/.test(entry.issue) ? { newIssue: Number(entry.issue.slice(4)) } : {}),
    });
    if (out.length >= MAX_DRAFTS) break;
  }
  return out;
}

/** The new issues the model listed: short questions, a few at most, none repeating what is already on the case. */
export function parseNewIssues(raw: string, existing: CaseNode[]): string[] {
  try {
    const text = raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const data = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    const taken = existing.map((i) => normal(i.title));
    const out: string[] = [];
    for (const t of Array.isArray(data?.new_issues) ? data.new_issues : []) {
      const title = typeof t === "string" ? t.replace(/\s+/g, " ").trim().slice(0, 240) : "";
      if (title.length < 12 || taken.includes(normal(title))) continue;
      out.push(title);
      taken.push(normal(title));
      if (out.length >= 4) break;
    }
    return out;
  } catch {
    return [];
  }
}

export interface DraftResult {
  drafted: number;
  /** Drafting needs to know which side we act for. */
  needsSide: boolean;
}

/** Drafts the arguments for our side and files them in the Arguments section as "to review". */
export async function draftArguments(userId: string, matterId: string): Promise<DraftResult & { law: number }> {
  const side = await getMatterSide(userId, matterId);
  if (!side) return { drafted: 0, needsSide: true, law: 0 };
  const matter = await getMatterForUser(matterId, userId);
  if (!matter) return { drafted: 0, needsSide: false, law: 0 };
  const sql = getSql();
  if (!sql) return { drafted: 0, needsSide: false, law: 0 };

  await ensureSections(userId, matterId);
  const nodes = await listNodes(userId, matterId);
  const items = nodes.filter((n) => SUPPORT_KINDS.has(n.kind)).slice(0, MAX_ITEMS);
  if (!items.some((n) => n.kind !== "party")) return { drafted: 0, needsSide: false, law: 0 }; // nothing but names: not enough to argue from
  const issues = nodes.filter((n) => n.kind === "issue");
  const allegations = nodes.filter((n) => n.kind === "allegation").slice(0, 30);
  const existing = nodes.filter((n) => n.kind === "argument");
  const caseFile = await getCaseFile(userId, matterId).catch(() => null);
  // A criminal paper (FIR, charge sheet, police notice) makes it a criminal matter even when a civil suit sits alongside it.
  const docs = await listMatterDocuments(userId, matterId).catch(() => []);
  const criminal = docs.some((d) => ["fir", "charge_sheet", "statement_161", "statement_164", "remand", "bail_application"].includes(d.kind ?? "other"));
  const civil = isCivil(caseFile?.content?.parties ?? []) && !criminal;
  // The Negotiable Instruments Act is the law of a cheque case even though it is prosecuted like a crime.
  const chequeCase = docs.some((d) => /cheque|negotiable|section\s*138/i.test(d.name));
  const matterLine = [matter.title, matter.court && `Court: ${matter.court}`, caseFile?.details?.caseType && `Kind of case: ${caseFile.details.caseType}`].filter(Boolean).join(" | ");

  const prompt = draftPrompt({ directive: sideDirective(side.side, side.party, civil), matterLine, brief: matter.intake?.brief ?? matter.notes ?? "", items, allegations, issues, existing, issuesWanted: issues.length < 2 });
  // A slow or failed reply (the model is shared and can be busy) is tried again, so a case is not left without arguments by chance.
  let raw = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    raw = await askModel(prompt, 3000);
    if (raw.includes("{") && /"arguments"/.test(raw)) break;
    await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
  }
  const drafts = parseDrafts(raw, items, issues, existing);
  // New issues, when the case had few: filed under Issues as "to review", and the arguments that answer them are tied to them.
  const issueSection = nodes.find((n) => n.kind === "section" && n.title === "Issues")?.id ?? null;
  const newIssueIds: string[] = [];
  if (issues.length < 2 && drafts.length) {
    for (const title of parseNewIssues(raw, issues)) {
      const key = `draft:issue:${crypto.createHash("sha1").update(normal(title)).digest("hex").slice(0, 16)}`;
      const rows = await sql`
        INSERT INTO case_nodes (id, matter_id, user_id, parent_id, kind, title, body, date, sources, links, status, origin, origin_key, position, created_at, updated_at)
        VALUES (${`node_${crypto.randomUUID()}`}, ${matterId}, ${userId}, ${issueSection}, 'issue', ${title}, '', NULL, ${sql.json([] as any)}, ${sql.json([] as any)}, 'proposed', 'research', ${key}, ${issues.length + newIssueIds.length}, ${Date.now()}, ${Date.now()})
        ON CONFLICT (matter_id, origin_key) WHERE origin_key IS NOT NULL DO NOTHING RETURNING id`;
      const id = rows[0]?.id ?? (await sql`SELECT id FROM case_nodes WHERE matter_id = ${matterId} AND user_id = ${userId} AND origin_key = ${key}`)[0]?.id;
      newIssueIds.push(id ?? "");
    }
  }
  const section = nodes.find((n) => n.kind === "section" && n.title === "Arguments")?.id ?? null;
  const lawSection = nodes.find((n) => n.kind === "section" && n.title === "Law and authorities")?.id ?? null;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const now = Date.now();
  let drafted = 0;
  let law = 0;

  for (const d of drafts) {
    // The pages the argument rests on, taken from the items that back it.
    const sources: NodeSource[] = [];
    for (const id of d.supports) for (const src of byId.get(id)?.sources ?? []) if (src.documentId && sources.length < 4 && !sources.some((x) => x.documentId === src.documentId && x.page === src.page)) sources.push(src);
    const key = `draft:arg:${crypto.createHash("sha1").update(normal(d.title)).digest("hex").slice(0, 16)}`;
    const issueTo = d.issueId ?? (d.newIssue ? newIssueIds[d.newIssue - 1] || null : null);
    const links = issueTo ? [{ to: issueTo, relation: "supports" as const }] : [];
    const rows = await sql`
      INSERT INTO case_nodes (id, matter_id, user_id, parent_id, kind, title, body, date, sources, links, status, origin, origin_key, position, created_at, updated_at)
      VALUES (${`node_${crypto.randomUUID()}`}, ${matterId}, ${userId}, ${section}, 'argument', ${d.title}, ${d.reasoning}, NULL, ${sql.json(sources as any)}, ${sql.json(links as any)},
              'proposed', 'research', ${key}, ${existing.length + drafted}, ${now}, ${now})
      ON CONFLICT (matter_id, origin_key) WHERE origin_key IS NOT NULL DO NOTHING RETURNING id`;
    if (!rows.length) continue;
    drafted++;
    const arg = (await listNodes(userId, matterId)).find((n) => n.id === rows[0].id)!;
    for (const id of d.supports) {
      const item = byId.get(id);
      if (item) await addLinks(userId, matterId, item, [{ to: arg.id, relation: "supports" }]);
    }
    law += await researchLaw(userId, matterId, arg, lawSection, await listNodes(userId, matterId), !civil && !chequeCase);
  }
  return { drafted, needsSide: false, law };
}

/** When the lawyer changes which side we act for, the arguments drafted for the other side no longer apply: remove those they have not touched. */
export async function clearDraftedArguments(userId: string, matterId: string): Promise<void> {
  for (const n of await listNodes(userId, matterId)) {
    if (n.kind === "argument" && n.origin === "research" && n.status === "proposed") await deleteNode(userId, matterId, n.id);
  }
}

export interface CaseResearchResult extends ResearchResult {
  drafted: number;
  needsSide: boolean;
}

/** The whole job: draft the arguments for our side, then link and research any argument still without backing. */
export async function draftAndResearch(userId: string, matterId: string, options: { all?: boolean } = {}): Promise<CaseResearchResult> {
  // One run per matter at a time: a second request (a re-read, or choosing a side) waits for the first rather than drafting twice.
  const running = inFlight.get(matterId);
  if (running) return running;
  const job = (async () => {
    const draft = await draftArguments(userId, matterId);
    const research = await researchArguments(userId, matterId, options);
    return { ...research, law: research.law + draft.law, drafted: draft.drafted, needsSide: draft.needsSide };
  })().finally(() => inFlight.delete(matterId));
  inFlight.set(matterId, job);
  return job;
}
const inFlight = new Map<string, Promise<CaseResearchResult>>();
