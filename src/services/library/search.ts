/**
 * Finds sections of the official statute library by their words, so a question about a topic ("limitation to recover money lent")
 * reaches the right provision without the user naming its number.
 *
 * The chat used to search only the small hand-typed set (legal_provisions); the 3,800-odd official sections in library_provisions were
 * read only when a question named one ("Section 482 BNSS"). A topic question therefore never saw Article 19 of the Limitation Act's
 * Schedule, the row that answers it, and got the nearest seed row instead.
 *
 * Why titles: searching the whole text with every question word ORed returns anything that shares a common word ("murder" found
 * "Contents of charge"), and took one to three seconds. A section's title says what it is about, and an Article of the Limitation Act's
 * Schedule is its title ("For money payable for money lent."), so the search matches the title (short, so fast), then keeps only the
 * candidates whose text also holds at least three of the question's subject words. A provision whose title shares nothing with the
 * question is not found this way; the exact lookup by number and the existing search still cover those.
 *
 * The ranking is by words, not meaning: the caller still decides what is relevant enough to show (see selectRelevant in legal/rag.ts).
 */
import { getSql } from "../db/postgres.js";
import { searchTerms } from "../documents/index.js";

export interface LibraryHit {
  act_code: string;
  section_num: string;
  act_title: string;
  title: string;
  text: string;
  source_url: string | null;
  /** How many of the question's distinct subject words the title and text hold. */
  overlap: number;
  /** The overlap plus one more for each subject word that is in the title; used only to order hits. */
  score: number;
}

/** How an Act is named next to a section in a prompt or a source list: its code, except the two parts of the Limitation Act, which are spelled out. */
export function actLabel(actCode: string): string {
  if (actCode === "LIMITART") return "Limitation Act, 1963 (Schedule)";
  if (actCode === "LIMIT") return "Limitation Act, 1963";
  return actCode;
}

/** The label a lawyer uses for the unit: the Constitution and the Limitation Act's Schedule have Articles, the other Acts Sections. */
export function provisionLabel(actCode: string, sectionNum: string): string {
  return `${actCode === "COI" || actCode === "LIMITART" ? "Article" : "Section"} ${sectionNum}`;
}

/** Act names and the words of a request: a title that merely cites "the Bharatiya Nyaya Sanhita" says nothing about the subject asked. */
const NOT_SUBJECT = new Set(
  "bharatiya nyaya nagarik suraksha sanhita sakshya adhiniyam bnss bns bsa ipc crpc cpc penal criminal civil procedure code evidence negotiable instruments contract act acts section sections article articles rule rules india indian law legal which what under provision provisions deals deal replace replaced replaces period court courts supreme high state states government central person persons case cases order orders power powers authority direct directed held hold did does about".split(" "),
);

export async function searchLibraryProvisions(question: string, limit = 4): Promise<LibraryHit[]> {
  const terms = searchTerms(question).filter((t) => !NOT_SUBJECT.has(t));
  if (!terms.length) return [];
  const sql = getSql();
  if (!sql) return [];
  const query = terms.join(" | ");
  const rows = await sql<Array<{ act_code: string; section_num: string; act_title: string; title: string; text: string; source_url: string | null }>>`
    SELECT act_code, section_num, act_title, title, text, source_url
    FROM library_provisions
    WHERE to_tsvector('english', title) @@ to_tsquery('english', ${query})
    ORDER BY ts_rank(to_tsvector('english', title), to_tsquery('english', ${query})) DESC
    LIMIT 40`;

  const stems = terms.map((t) => t.slice(0, 5));
  const need = Math.min(3, terms.length);
  const hits: LibraryHit[] = rows.map((r) => {
    const title = r.title.toLowerCase();
    const body = `${title} ${r.text.slice(0, 3000).toLowerCase()}`;
    let overlap = 0;
    let inTitle = 0;
    for (const s of stems) {
      if (body.includes(s)) overlap++;
      if (title.includes(s)) inTitle++;
    }
    return { ...r, overlap, score: overlap + inTitle };
  });
  // The title must share at least two subject words with the question (one, when the question has only one), and the text three.
  const titleNeed = Math.min(2, terms.length);
  return hits
    .filter((h) => h.overlap >= need && h.score - h.overlap >= titleNeed)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
