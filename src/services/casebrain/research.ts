/**
 * The research agent for the case tree. For each argument on a matter it finds what backs it up or cuts against it (the facts,
 * evidence and events already on the case), says which issue it answers, and looks up the law it rests on in the legal library.
 * The lawyer no longer links things by hand: they check what the agent did and correct it.
 *
 * What the model is allowed to do is deliberately narrow: it can only pick from items already on the case, by their id, and the
 * result is checked here (unknown ids, self-links and repeats are dropped). It cannot add facts. New law items come only from the
 * legal library's own search, never from the model's memory, and arrive as "to review".
 */
import crypto from "node:crypto";
import { getLlmClient } from "../agent/client.js";
import { llmModel } from "../agent/providers.js";
import { searchStatutes } from "../legal/qdrant.js";
import { getSql } from "../db/postgres.js";
import { listMatterDocuments } from "../documents/index.js";

const CRIMINAL_DOC_KINDS = new Set(["fir", "charge_sheet", "statement_161", "statement_164", "panchnama", "remand", "bail_application", "medical", "forensic"]);
import { ensureSections, listNodes, type CaseNode, type NodeLink, type NodeRelation } from "./index.js";

const RELATIONS: NodeRelation[] = ["supports", "contradicts", "cites"];
const CANDIDATE_KINDS = new Set(["fact", "event", "evidence", "party", "law"]); // never "note": the client's privileged account must not be linked as evidence
const MAX_ARGUMENTS = 12;
const MAX_CANDIDATES = 150;
const MAX_LINKS_PER_ARGUMENT = 6;
const CALL_TIMEOUT_MS = 45_000;

export interface ArgumentPlan {
  argumentId: string;
  /** Items that back the argument up or cut against it. They are linked from the item to the argument. */
  links: Array<{ from: string; relation: NodeRelation }>;
  /** The issue this argument answers, when the model named one that exists. */
  issueId: string | null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** What the model is shown for one item: its id, what it is, and its text, so it can point at it. */
function describe(n: CaseNode): string {
  const where = n.sources[0]?.name ? ` [${n.sources[0].name}${n.sources[0].page ? `, p. ${n.sources[0].page}` : ""}]` : "";
  return `${n.id} | ${n.kind}${n.date ? ` ${n.date}` : ""} | ${clip(n.title, 200)}${where}`;
}

export function researchPrompt(args: CaseNode[], candidates: CaseNode[], issues: CaseNode[]): string {
  return [
    "You are the research agent for a lawyer's case. For each ARGUMENT below, say which ITEMS on the case support it, which cut against it, and which ISSUE it answers.",
    "Use only the ids listed. Do not invent items. If nothing listed bears on an argument, give an empty list: that is a useful answer, because it shows the argument is unsupported.",
    "An item supports an argument only if it makes the argument more likely to be true. An item that is merely on the same subject does not.",
    "",
    "ARGUMENTS (id | text):",
    ...args.map((a) => `${a.id} | ${clip(a.title, 300)}`),
    "",
    "ISSUES (id | text):",
    ...(issues.length ? issues.map((i) => `${i.id} | ${clip(i.title, 200)}`) : ["(none)"]),
    "",
    "ITEMS (id | kind date | text [source]):",
    ...candidates.map(describe),
    "",
    'Reply with JSON only: {"arguments":[{"id":"<argument id>","supports":["<item id>"],"contradicts":["<item id>"],"issue":"<issue id or null>"}]}',
  ].join("\n");
}

/** Turns the model's reply into a plan, keeping only ids that exist and relations that make sense. Pure, so it is easy to test. */
export function parsePlan(raw: string, args: CaseNode[], candidates: CaseNode[], issues: CaseNode[]): ArgumentPlan[] {
  let data: any;
  try {
    const text = raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    data = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    return [];
  }
  const argIds = new Set(args.map((a) => a.id));
  const itemIds = new Set(candidates.map((c) => c.id));
  const issueIds = new Set(issues.map((i) => i.id));
  const out: ArgumentPlan[] = [];
  for (const entry of Array.isArray(data?.arguments) ? data.arguments : []) {
    const id = typeof entry?.id === "string" ? entry.id : "";
    if (!argIds.has(id)) continue;
    const seen = new Set<string>();
    const links: ArgumentPlan["links"] = [];
    for (const relation of ["supports", "contradicts"] as const) {
      for (const from of Array.isArray(entry[relation]) ? entry[relation] : []) {
        if (typeof from !== "string" || from === id || !itemIds.has(from) || seen.has(from)) continue;
        seen.add(from);
        links.push({ from, relation });
      }
    }
    const issue = typeof entry?.issue === "string" && issueIds.has(entry.issue) ? entry.issue : null;
    out.push({ argumentId: id, links: links.slice(0, MAX_LINKS_PER_ARGUMENT), issueId: issue });
  }
  return out;
}

/** True when something already links this argument to the rest of the case, in either direction. */
export function isBacked(arg: CaseNode, all: CaseNode[]): boolean {
  const kinds = new Map(all.map((n) => [n.id, n.kind]));
  if (arg.links.some((l) => l.relation === "supports" && kinds.get(l.to) !== "issue")) return true;
  return all.some((n) => n.id !== arg.id && n.kind !== "issue" && n.links.some((l) => l.to === arg.id && l.relation === "supports"));
}

export async function askModel(prompt: string, maxTokens = 1500): Promise<string> {
  const client = getLlmClient();
  for (const strict of [true, false]) {
    try {
      const res = await client.chat.completions.create(
        { model: llmModel(), messages: [{ role: "user", content: prompt }], temperature: 0, max_tokens: maxTokens, ...(strict ? { response_format: { type: "json_object" as const } } : {}) },
        { timeout: CALL_TIMEOUT_MS },
      );
      const text = res.choices[0]?.message?.content ?? "";
      if (text.trim()) return text;
    } catch (err) {
      console.warn("[research] model call failed:", (err as Error).message);
    }
  }
  return "";
}

export interface ResearchResult {
  /** Links added between items and arguments. */
  linked: number;
  /** Law items added from the legal library. */
  law: number;
  /** Arguments the agent looked at. */
  checked: number;
  /** Arguments still with nothing behind them after the look (so they are genuinely unsupported). */
  unsupported: number;
}

export async function addLinks(userId: string, matterId: string, node: CaseNode, add: NodeLink[]): Promise<void> {
  const fresh = add.filter((l) => !node.links.some((x) => x.to === l.to && x.relation === l.relation));
  if (!fresh.length) return;
  const sql = getSql();
  if (!sql) return;
  await sql`UPDATE case_nodes SET links = ${sql.json([...node.links, ...fresh] as any)}, updated_at = ${Date.now()} WHERE id = ${node.id} AND user_id = ${userId} AND matter_id = ${matterId}`;
  node.links = [...node.links, ...fresh];
}

/** Describes one library hit for the model: what it is and what it says. */
function describeLaw(p: Record<string, any>): string {
  const act = String(p.act ?? "");
  const head = /precedent/i.test(act) ? String(p.title ?? "") : `${act}, ${p.section ?? p.section_num ?? ""}: ${p.title ?? ""}`;
  return `${head}. ${String(p.ratio ?? p.statutoryText ?? "").slice(0, 160)}`;
}

/** Which of the candidate provisions and cases actually bear on the argument. Any failure means none, never a guess. */
export async function pickRelevantLaw(arg: CaseNode, candidates: Array<{ payload?: unknown }>): Promise<number[]> {
  if (!candidates.length) return [];
  const prompt = [
    "A lawyer in India is building this argument. Below are provisions and cases found by a similarity search. Many will only sound similar.",
    "Choose only those that DIRECTLY bear on the argument in the kind of proceeding it is made in. If none does, choose none. At most two.",
    "",
    `ARGUMENT: ${arg.title}. ${arg.body}`.slice(0, 600),
    "",
    "CANDIDATES:",
    ...candidates.map((c, i) => `${i + 1}. ${describeLaw((c.payload ?? {}) as Record<string, any>)}`),
    "",
    'Reply with JSON only: {"relevant":[<numbers>]}',
  ].join("\n");
  try {
    const raw = await askModel(prompt, 200);
    const data = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    return (Array.isArray(data?.relevant) ? data.relevant : []).filter((n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= candidates.length).slice(0, 2);
  } catch {
    return [];
  }
}

/** Looks up the law an argument rests on in the legal library and adds each provision once, as "to review". */
export async function researchLaw(userId: string, matterId: string, arg: CaseNode, lawSection: string | null, all: CaseNode[], criminal = false): Promise<number> {
  const sql = getSql();
  if (!sql || !lawSection) return 0;
  let results: Awaited<ReturnType<typeof searchStatutes>> = [];
  try {
    results = await searchStatutes(`${arg.title}. ${arg.body}`.slice(0, 400), 8);
  } catch {
    return 0; // the library is not reachable: the argument is simply left without law
  }
  let added = 0;
  const now = Date.now();
  // Repealed codes (the old CrPC, IPC and Evidence Act) are not offered: the case is argued under the BNSS, BNS and BSA.
  const REPEALED = /Code of Criminal Procedure, 1973|Indian Penal Code|Indian Evidence Act/i;
  // In a criminal matter the civil and cheque-bounce Acts only sound similar; they are not offered.
  const CIVIL_ONLY = /Civil Procedure|Negotiable Instruments|Specific Relief|Contract Act|Limitation Act|Transfer of Property/i;
  const candidates = results.filter((x) => x.score >= 0.5 && !REPEALED.test(String((x.payload as any)?.act ?? "")) && !(criminal && CIVIL_ONLY.test(String((x.payload as any)?.act ?? "")))).slice(0, 6);
  // A similar-sounding section is not a relevant one (a cheque-bounce defence turned up under a murder argument), so the model
  // is asked to keep only the candidates that directly bear on the argument, and none is a fine answer.
  const keep = await pickRelevantLaw(arg, candidates);
  for (const r of candidates.filter((_, i) => keep.includes(i + 1)).slice(0, 2)) {
    const p = (r.payload ?? {}) as Record<string, any>;
    const act = String(p.act ?? "").trim();
    const section = String(p.section ?? p.section_num ?? "").trim();
    const title = String(p.title ?? "").trim();
    const isCase = /precedent/i.test(act) || p.category === "judicial_precedent";
    if (!act || !(isCase ? title : section)) continue;
    const label = isCase ? title : `${act}, ${section}${title ? `: ${title}` : ""}`;
    const key = `research:law:${crypto.createHash("sha1").update(`${act}|${section}`).digest("hex").slice(0, 16)}`;
    const existing = all.find((n) => n.kind === "law" && n.title === label);
    let lawId = existing?.id;
    if (!lawId) {
      const id = `node_${crypto.randomUUID()}`;
      const rows = await sql`
        INSERT INTO case_nodes (id, matter_id, user_id, parent_id, kind, title, body, date, sources, links, status, origin, origin_key, position, created_at, updated_at)
        VALUES (${id}, ${matterId}, ${userId}, ${lawSection}, 'law', ${label.slice(0, 300)}, ${String(p.statutoryText ?? p.text ?? "").slice(0, 2000)}, NULL, ${sql.json([] as any)}, ${sql.json([] as any)},
                'proposed', 'research', ${key}, ${all.length}, ${now}, ${now})
        ON CONFLICT (matter_id, origin_key) WHERE origin_key IS NOT NULL DO NOTHING RETURNING id`;
      lawId = rows[0]?.id ?? (await sql`SELECT id FROM case_nodes WHERE matter_id = ${matterId} AND user_id = ${userId} AND origin_key = ${key}`)[0]?.id;
      if (rows[0]) added++;
    }
    const law = lawId ? (await listNodes(userId, matterId)).find((n) => n.id === lawId) : null;
    if (law) await addLinks(userId, matterId, law, [{ to: arg.id, relation: "supports" }]);
  }
  return added;
}

/**
 * Researches the matter's arguments: links each to what backs it up, ties it to an issue, and adds the law it rests on.
 * By default only arguments that have nothing behind them yet are looked at (so the lawyer's own links are never redone);
 * `all` looks at every argument.
 */
export async function researchArguments(userId: string, matterId: string, options: { all?: boolean } = {}): Promise<ResearchResult> {
  await ensureSections(userId, matterId);
  let nodes = await listNodes(userId, matterId);
  const targets = nodes.filter((n) => n.kind === "argument" && (options.all || !isBacked(n, nodes))).slice(0, MAX_ARGUMENTS);
  const result: ResearchResult = { linked: 0, law: 0, checked: targets.length, unsupported: 0 };
  if (!targets.length) return result;

  const issues = nodes.filter((n) => n.kind === "issue");
  const candidates = nodes.filter((n) => CANDIDATE_KINDS.has(n.kind)).slice(0, MAX_CANDIDATES);
  if (candidates.length) {
    const plans = parsePlan(await askModel(researchPrompt(targets, candidates, issues)), targets, candidates, issues);
    for (const plan of plans) {
      const arg = nodes.find((n) => n.id === plan.argumentId)!;
      for (const l of plan.links) {
        const item = nodes.find((n) => n.id === l.from)!;
        const before = item.links.length;
        await addLinks(userId, matterId, item, [{ to: arg.id, relation: l.relation }]);
        if (item.links.length > before) result.linked++;
      }
      if (plan.issueId) await addLinks(userId, matterId, arg, [{ to: plan.issueId, relation: "supports" }]);
    }
  }

  nodes = await listNodes(userId, matterId);
  const lawSection = nodes.find((n) => n.kind === "section" && n.title === "Law and authorities")?.id ?? null;
  const docs = await listMatterDocuments(userId, matterId).catch(() => []);
  const criminal = docs.some((d) => CRIMINAL_DOC_KINDS.has(d.kind ?? "other")) && !docs.some((d) => /cheque|negotiable/i.test(d.name));
  for (const arg of targets) result.law += await researchLaw(userId, matterId, arg, lawSection, nodes, criminal);

  nodes = await listNodes(userId, matterId);
  result.unsupported = targets.filter((t) => !isBacked(nodes.find((n) => n.id === t.id) ?? t, nodes)).length;
  return result;
}
