/**
 * Case analysis: pure logic with no database and no model, so it can be tested offline.
 *
 *  1. Routing: each uploaded document goes to the specialist whose work it is (the master's job).
 *  2. Roles: the role the documents give each person ("accused no. 1", "informant", "deceased") is read into one of a few groups.
 *  3. Sides: people named in several documents are merged, and the case is laid out as accused, victim, complainant, witnesses.
 *
 * Nothing here decides which side the lawyer is on. That is asked of the lawyer, and the answer is stored (see side.ts).
 */
import type { CaseParty, SourceRef } from "./extract.js";

export type AgentId = "pramaan" | "nyaya" | "vakil" | "docket" | "soli";

export const AGENT_NAME: Record<AgentId, string> = { pramaan: "Pramaan", nyaya: "Nyaya", vakil: "Vakil", docket: "Docket", soli: "Lirava Master" };

/** Which specialist reads which kind of document, and what they take from it. Kinds are those of documents/classify.ts. */
const ROUTES: Record<string, { agent: AgentId; task: string }> = {
  fir: { agent: "pramaan", task: "Who complains, who is accused, what is alleged, and when" },
  charge_sheet: { agent: "pramaan", task: "Accused named, sections charged, witnesses and evidence relied on" },
  statement_161: { agent: "pramaan", task: "What each witness says, to check against later statements" },
  statement_164: { agent: "pramaan", task: "The sworn version before the Magistrate, to check against earlier ones" },
  deposition: { agent: "pramaan", task: "Evidence given in court and contradictions with earlier statements" },
  medical: { agent: "pramaan", task: "Injuries or cause of death, who was examined, and when" },
  forensic: { agent: "pramaan", task: "What was tested, the result and the chain of custody" },
  panchnama: { agent: "pramaan", task: "What was seized, where, when and before whom" },
  complaint: { agent: "pramaan", task: "Who complains against whom, and the allegations" },
  notice: { agent: "docket", task: "Dates that start limitation or a response period" },
  remand: { agent: "docket", task: "Custody dates and the next date of hearing" },
  order: { agent: "docket", task: "What the court directed, and the next dates" },
  bail_application: { agent: "vakil", task: "What relief was asked for and on what grounds" },
  affidavit: { agent: "vakil", task: "What is sworn, by whom and for what purpose" },
  judgment: { agent: "nyaya", task: "The law applied and the principles laid down" },
};

export interface RoutedDocument {
  documentId: string;
  name: string;
  kind: string;
  agent: AgentId;
  agentName: string;
  task: string;
}

export interface RoutableDocument {
  id: string;
  name: string;
  kind?: string | null;
  status?: string;
  duplicateOf?: string | null;
}

/** A paper the classifier left as "other" can still be handed to the right specialist by what its file name says. */
function byName(name: string): { agent: AgentId; task: string } | null {
  if (/statement|deposition|witness|inquest|mahazar|panchnama|post-?mortem|autopsy|report|cheque|invoice|ledger|e-?mail|correspondence|certificate|acknowledg|tracking|receipt|memo|company details/i.test(name)) return { agent: "pramaan", task: "What was said or found, who was involved, and when" };
  if (/order|remand|hearing|roznama|cause-?list/i.test(name)) return { agent: "docket", task: "What the court directed, and the next dates" };
  if (/bail|petition|application|affidavit|draft/i.test(name)) return { agent: "vakil", task: "What relief was asked for and on what grounds" };
  if (/judg(?:e)?ment|citation|precedent/i.test(name)) return { agent: "nyaya", task: "The law applied and the principles laid down" };
  return null;
}

/** The master's hand-out: every readable, non-duplicate document goes to one specialist. Unrecognised kinds stay with the master. */
export function routeDocuments(docs: RoutableDocument[]): RoutedDocument[] {
  return docs
    .filter((d) => !d.duplicateOf && (d.status === undefined || d.status === "ready"))
    .map((d) => {
      const kind = d.kind || "other";
      const route = ROUTES[kind] ?? byName(d.name) ?? { agent: "soli" as const, task: "Read and sort into the case file" };
      return { documentId: d.id, name: d.name, kind, agent: route.agent, agentName: AGENT_NAME[route.agent], task: route.task };
    });
}

// ---------------- Roles ----------------

export type RoleGroup = "accused" | "victim" | "complainant" | "witness" | "authority" | "client" | "other";

// Checked in this order: "accused" before "complainant" so "complainant / accused in cross-case" is not silently one or the other.
const ROLE_RULES: Array<[RoleGroup, RegExp]> = [
  // "advocate for the accused" is a lawyer, not the accused.
  ["authority", /\b(?:advocate|counsel|lawyer|pleader)\b/i],
  // Civil files: the party sued is on the "accused" side of the question, the party suing on the complainant side.
  ["accused", /\b(accused|a\s?-?\s?\d{1,2}\b|co-?accused|suspect|arrestee|arrested|offender|drawer|detained by police|respondent[- ]accused|defendants?|opposite part(?:y|ies)|judgment[- ]debtor|non-?applicant)/i],
  ["victim", /\b(victim|deceased|dead|injured|survivor|prosecutrix|aggrieved|detenu|detained person|corpus|illegally detained|late|patient)\b/i],
  ["complainant", /\b(complainant|accuser|informant|first informant|payee|petitioner[- ]complainant|de[- ]?facto complainant|lodged (?:the )?(?:fir|complaint)|plaintiffs?|claimants?|decree[- ]holder)/i],
  ["client", /\b(our client|my client|client)\b/i],
  ["witness", /\b(witness|pw\s?-?\d*|eye-?witness|panch|doctor|neighbou?r|relative)\b/i],
  ["authority", /\b(investigating officer|\bio\b|police|sho|inspector|magistrate|judge|court|prosecutor|public prosecutor|spp|app\b|officer|constable)\b/i],
];

/** Reads the role a document gives someone into a group. */
export function classifyRole(role: string): RoleGroup {
  const text = role.trim();
  if (!text) return "other";
  for (const [group, re] of ROLE_RULES) if (re.test(text)) return group;
  return "other";
}

/** What a document calls someone before the name: "A1:", "PW-2", "CW-3", "Accused No. 1". Not part of the name. */
const LABEL_PREFIX = /^(?:(?:a|cw|pw|dw|lw|w)\s*-?\s*\d{1,2}|accused\s*(?:no\.?)?\s*\d{1,2}|witness\s*(?:no\.?)?\s*\d{1,2})\s*[:.)-]?\s*/i;
/** Words a document uses in place of a name. They say who someone is, not what they are called. */
const NOT_A_NAME = /^accused\b.*(?:\bnos?\b|\d)|^(?:the\s+)?(?:deceased|informant|victim|complainant|accused|client|state|police|court|prosecution|prosecutor|two children|children|mother|father|wife|husband|family|public prosecutor|investigating officer|magistrate|judge|unknown(?: person| persons)?|persons? unknown)$/i;

/** The name as it should be shown: the document's label removed. Empty when the text is a role and not a name. */
export function cleanName(name: string): string {
  const stripped = name.trim().replace(LABEL_PREFIX, "").trim();
  return NOT_A_NAME.test(stripped) || stripped.length < 2 ? "" : stripped;
}

/** "Mr. Ravi Shankar Naik" and "RAVI SHANKAR NAIK" are the same person; titles and punctuation are dropped. */
export function personKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(mr|mrs|ms|miss|smt|shri|sri|dr|late|adv|m\/s)\b\.?/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------- Sides ----------------

export interface PersonEntry {
  name: string;
  /** The roles the documents gave this person, as written, each once. */
  roles: string[];
  group: RoleGroup;
  /** Where each role was read (at most three). */
  sources: SourceRef[];
}

export interface CaseSides {
  accused: PersonEntry[];
  victims: PersonEntry[];
  complainants: PersonEntry[];
  witnesses: PersonEntry[];
  /** Named by the documents, but not clearly on any side (police, court, unclear roles). */
  others: PersonEntry[];
  /** The person the papers call "our client" and the side that implies, when there is one. Only a hint: the lawyer is still asked. */
  suggested: { name: string; side: "accused" | "victim" } | null;
  /** Everyone the papers call "our client" (even when the papers do not say which side that is). */
  clients: string[];
  /** Someone the documents call both accused and victim/complainant (a cross-case): the lawyer has to say which. */
  conflicts: string[];
}

const GROUP_RANK: RoleGroup[] = ["accused", "victim", "complainant", "witness", "authority", "client", "other"];

/** Merges the people named across documents and sorts them into the sides of the case. */
export function inferSides(parties: CaseParty[]): CaseSides {
  const byPerson = new Map<string, { name: string; roles: Map<string, RoleGroup>; sources: SourceRef[] }>();
  for (const p of parties) {
    const shown = cleanName(p.name);
    const key = personKey(shown);
    if (!key || key.length < 2) continue;
    const entry = byPerson.get(key) ?? { name: shown, roles: new Map<string, RoleGroup>(), sources: [] as SourceRef[] };
    // Keep the fullest spelling of the name.
    if (shown.length > entry.name.length) entry.name = shown;
    const role = p.role.trim();
    if (role && !entry.roles.has(role.toLowerCase())) entry.roles.set(role.toLowerCase(), classifyRole(role));
    if (entry.sources.length < 3 && !entry.sources.some((s) => s.documentId === p.source.documentId && s.page === p.source.page)) entry.sources.push(p.source);
    byPerson.set(key, entry);
  }

  const sides: CaseSides = { accused: [], victims: [], complainants: [], witnesses: [], others: [], conflicts: [], suggested: null, clients: [] };
  for (const { name, roles, sources } of byPerson.values()) {
    const groups = new Set(roles.values());
    // A person is placed in the most significant group any document gave them, and flagged if two opposing groups appear.
    const group = GROUP_RANK.find((g) => groups.has(g)) ?? "other";
    const entry: PersonEntry = { name, roles: Array.from(roles.keys()), group, sources };
    if (groups.has("client")) sides.clients.push(name);
    if (groups.has("client") && !sides.suggested) {
      const side = groups.has("accused") ? "accused" : groups.has("victim") || groups.has("complainant") ? "victim" : null;
      if (side) sides.suggested = { name, side };
    }
    if (groups.has("accused") && (groups.has("victim") || groups.has("complainant"))) sides.conflicts.push(name);
    if (group === "accused") sides.accused.push(entry);
    else if (group === "victim") sides.victims.push(entry);
    else if (group === "complainant") sides.complainants.push(entry);
    else if (group === "witness") sides.witnesses.push(entry);
    else sides.others.push(entry);
  }
  return sides;
}

/** True when the papers use civil terms for the parties (plaintiff, defendant, claimant, opposite party), so the side question and the standing instruction speak of a civil case. */
export function isCivil(parties: Array<{ role: string }>): boolean {
  const civil = /\b(plaintiffs?|defendants?|claimants?|opposite part(?:y|ies)|decree[- ]holder|judgment[- ]debtor)\b/i;
  const criminal = /\b(accused|complainant|informant|victim|deceased|prosecution)\b/i;
  return parties.some((p) => civil.test(p.role)) && !parties.some((p) => criminal.test(p.role));
}

/** True when the documents name both someone accused and someone on the other side, so the question to the lawyer can offer real names. */
export function sidesAreClear(s: CaseSides): boolean {
  return s.accused.length > 0 && s.victims.length + s.complainants.length > 0;
}

// ---------------- Our side ----------------

export const SIDES = ["accused", "victim"] as const;
export type OurSide = (typeof SIDES)[number];
export const isSide = (v: unknown): v is OurSide => typeof v === "string" && (SIDES as readonly string[]).includes(v);

/** The standing instruction every agent gets once the lawyer has said which side we are on. */
export function sideDirective(side: OurSide, party: string, civil = false): string {
  const who = party ? ` (${party})` : "";
  if (civil) {
    return side === "accused"
      ? `OUR SIDE: We act for the DEFENDANT / opposite party${who} in a civil matter. Work as defence counsel: test the plaintiff's case and proof, limitation, jurisdiction, maintainability and pleadings, and frame the written statement, objections and cross-examination points. Never argue for the plaintiff.`
      : `OUR SIDE: We act for the PLAINTIFF / claimant${who} in a civil matter. Work as counsel for the claimant: build the cause of action, proof, relief and limitation points, and anticipate the defendant's objections. Never argue for the defendant.`;
  }
  if (side === "accused") {
    return `OUR SIDE: We act for the ACCUSED${who}. Work as defence counsel: test the prosecution's case, look for contradictions, delay, procedural lapses and weak evidence, and frame bail, discharge, quashing and cross-examination points for the accused. Never argue for the prosecution, and never suggest the accused is guilty. In every draft for a court, write the prosecution's case as allegation ("it is alleged that…", "according to the prosecution…"), never as a fact the accused did; and never mention or rely on the client's confidential instructions or any admission in them unless the lawyer expressly tells you to.`;
  }
  return `OUR SIDE: We act for the VICTIM / COMPLAINANT${who}. Work as counsel for the complainant side: support the prosecution's case, anticipate the defence's arguments, and frame opposition to bail, compensation and evidence points for the victim. Never argue for the accused.`;
}

// ---------------- What the matter is, read from the papers ----------------

export interface DerivedDetails {
  /** "Complainant v. Accused", or "" when the papers do not name both. */
  title: string;
  court: string;
  caseType: string;
  oppositeParty: string;
}

const CRIMINAL_KINDS = new Set(["fir", "charge_sheet", "statement_161", "statement_164", "deposition", "panchnama", "remand", "bail_application", "medical", "forensic"]);
const COURT_PATTERNS: RegExp[] = [
  /\bHigh Court of [A-Z][A-Za-z]+(?: [A-Z][A-Za-z]+){0,2}/g,
  /\bSupreme Court of India\b/g,
  /\b(?:JMFC|ACJM|CJM|CMM|ACMM|MACT)(?:\s+Court)?,?\s+(?:at\s+)?[A-Z][a-z]+/g,
  /\b(?:[A-Z][a-z]+ ){0,2}(?:Principal |Additional |Chief |Senior )?(?:District (?:and|&) )?(?:Sessions|Judicial Magistrate|Magistrate|Civil|Family|Consumer)[A-Za-z ]{0,20}Court(?: (?:at|of) [A-Z][a-z]+(?: [A-Z][a-z]+)?)?/g,
];

/** The court most often named in the first pages of the papers, or "". */
export function findCourt(text: string): string {
  const count = new Map<string, number>();
  for (const re of COURT_PATTERNS) {
    for (const m of text.matchAll(re)) {
      const name = m[0].replace(/\s+/g, " ").trim();
      count.set(name, (count.get(name) ?? 0) + 1);
    }
  }
  // A court named with its place ("Sessions Court at Karwar") beats a bare one; then the most mentioned; then the fuller name.
  const place = (n: string) => (/\b(?:at|of) [A-Z]/.test(n) ? 1 : 0);
  return Array.from(count.entries()).sort((a, b) => place(b[0]) - place(a[0]) || b[1] - a[1] || b[0].length - a[0].length)[0]?.[0] ?? "";
}

/** The title, forum, kind of case and opposite party the papers show, so the lawyer does not have to type them. */
export function deriveDetails(sides: CaseSides, kinds: string[], courtText: string): DerivedDetails {
  const accused = sides.accused[0]?.name ?? "";
  const other = sides.victims[0]?.name ?? sides.complainants[0]?.name ?? "";
  return {
    // Both sides when the papers name them; otherwise at least our client, so the matter has a name a lawyer would recognise.
    title: accused && other ? `${other} v. ${accused}` : (sides.clients[0] ?? ""),
    court: findCourt(courtText),
    caseType: /Negotiable Instruments|\bsection 138\b|\bNI Act\b/i.test(courtText) ? "Criminal (cheque dishonour)" : kinds.some((k) => CRIMINAL_KINDS.has(k)) || /\b(?:BNS|BNSS|IPC|CrPC)\b/.test(courtText) ? "Criminal" : "",
    oppositeParty: "",
  };
}

/** The opposite party is whoever is on the other side from the client we act for. */
export function oppositeOf(sides: CaseSides, side: OurSide): string {
  return (side === "accused" ? [...sides.victims, ...sides.complainants] : sides.accused).map((p) => p.name).slice(0, 3).join(", ");
}

// ---------------- Next hearing ----------------

export interface NextHearing {
  date: string;
  what: string;
  source: SourceRef;
}

/**
 * The next hearing the papers name: the earliest dated event that is today or later and reads like a listing (hearing,
 * listed, adjourned, posted, next date, appear before the court). `today` is an ISO date, passed in so this stays testable.
 */
export function nextHearing(events: Array<{ date: string; what: string; source: SourceRef }>, today: string): NextHearing | null {
  const listing = /\b(?:hearing|listed|list(?:ing)? on|adjourn\w*|posted|next date|appear(?:ance)?|arguments|evidence|cross[- ]?examination|return(?:able)?|report|compliance|mention)\b/i;
  const upcoming = events
    .filter((e) => /^\d{4}-\d{2}-\d{2}$/.test(e.date) && e.date >= today && listing.test(e.what))
    .sort((a, b) => a.date.localeCompare(b.date));
  return upcoming[0] ? { date: upcoming[0].date, what: upcoming[0].what, source: upcoming[0].source } : null;
}
