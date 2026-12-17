/**
 * Where a piece of work goes. A plan or strategy opens as an artifact (a structured plan the user can follow and
 * tick off); a notice, draft, petition, agreement or set of arguments opens in the document editor, where the
 * user can change the wording. The choice is made from the request itself with plain rules, because the small
 * model that writes the answer cannot be trusted to choose. A question, an explanation or a chat reply is neither.
 */
import { withEnglishHints } from "../legal/indic-terms.js";
/** Things a lawyer files, sends or signs. */
const DOCUMENT_NOUN = /\b(legal notice|demand notice|notice|petition|plaint|written statement|affidavit|agreement|contract|deed|memorandum|memo of|application|vakalatnama|power of attorney|undertaking|settlement|complaint|appeal|revision|counter|reply|rejoinder|rebuttal|submissions?|arguments?|synopsis|brief|opinion|letter|draft)\b/i;
/** Things a lawyer plans with. */
const PLAN_NOUN = /\b(plan|strategy|strategies|roadmap|game ?plan|checklist|timeline|action items?|approach|schedule|steps to|way forward|battle plan|case plan)\b/i;
/** A request has to ask for the work to be produced; "what is a notice?" is a question. */
const ASKS_FOR_WORK = /\b(draft|prepare|write|create|make|give me|build|put together|frame|compose|generate|need|want|help me (?:with|draft|write|prepare|plan)|plan|outline|map out|work out|suggest|come up with|set out)\b/i;
const QUESTION_START = /^\s*(what|why|how|when|who|which|is|are|can|does|do|should|explain|tell me|define)\b/i;
export function classifyOutput(request) {
    // A request in Kannada, Hindi, Marathi, Tamil or Telugu is read with the English terms for its legal words added (indic-terms.ts).
    const text = withEnglishHints(request.trim());
    if (text.length < 8 || text.length > 1500)
        return null;
    if (!ASKS_FOR_WORK.test(text))
        return null;
    // "What is a legal notice?" or "Explain the bail strategy" asks for knowledge, not for a piece of work.
    if (QUESTION_START.test(text) && !/\b(draft|prepare|write|create|make|give me|plan)\b/i.test(text))
        return null;
    const wantsPlan = PLAN_NOUN.test(text);
    const wantsDocument = DOCUMENT_NOUN.test(text);
    // "A plan to reply to the notice" is a plan; "draft a reply" is a document. The thing asked for is the noun
    // nearest the front, so compare where each kind first appears.
    if (wantsPlan && wantsDocument) {
        const plan = text.search(PLAN_NOUN);
        const doc = text.search(DOCUMENT_NOUN);
        return plan <= doc ? "plan" : "document";
    }
    if (wantsPlan)
        return "plan";
    if (wantsDocument)
        return "document";
    return null;
}
/** Added to the answering prompt so the reply has the shape its mode needs. */
export function modeDirective(mode) {
    if (mode === "plan") {
        return `OUTPUT MODE: PLAN. The user asked for a plan or strategy. It will open in a separate plan panel, so write only the plan, with no greeting and no closing remarks. Start with a single "# " title line, then these "## " sections in order: Objective (one or two sentences), Key facts and issues (short bullets), Strategy (numbered steps; say who does each and by when where known), Risks and how to handle them, To-dos, Task prompts. Under "To-dos" put only what a person must do in the real world (file, attend, collect a certified copy, call a witness, get the client's signature): a checklist, each line written as "- [ ] action", with who and by when where known. Under "Task prompts" put only work Lirava itself can do right now (draft a paper, prepare a chronology, research a point, summarise a document): each line is a plain bullet "- " holding one complete instruction addressed to Lirava, in the imperative, naming the client, court, sections and case details from the file, for example "- Draft the application for regular bail under Section 483 BNSS for Rakesh Sharma". Never put real-world work under Task prompts, never put work Lirava can do under To-dos, and never write a checkbox under Task prompts. Keep every bullet to one or two lines.`;
    }
    return `OUTPUT MODE: DOCUMENT. The user asked for a legal document. It will open in a document editor, so write only the document itself, from its own heading to its signature block, with no greeting, no explanation before it and no notes after it. Begin with a "# " title line that names the paper, never the court heading (for example "# Application for Regular Bail" or "# Legal Notice for Recovery of Money"), then the document in full, laid out the way it is filed in an Indian court: the court heading ("IN THE COURT OF ..."), the case number line, the parties ("BETWEEN ... AND ..."), the title of the application with its section, "MOST RESPECTFULLY SHEWETH:", then numbered paragraphs ("1.", "2.", ...), then "PRAYER", then place, date and the advocate's signature block. Put every heading, every numbered paragraph and every prayer on its own line with a blank line between them. Never run several paragraphs together on one line. Use [PLACEHOLDERS] for facts you were not given and never invent a fact, an Act or a section.

LANGUAGE OF THE DOCUMENT: when the document is to be written in Kannada, Hindi, Marathi, Tamil or Telugu, write every heading, label and sentence in that language, not only the body: the court heading (for example "ಬೆಂಗಳೂರಿನ ಸೆಷನ್ಸ್ ನ್ಯಾಯಾಧೀಶರ ನ್ಯಾಯಾಲಯದಲ್ಲಿ"), the parties, "ಗೌರವಪೂರ್ವಕವಾಗಿ ಸಲ್ಲಿಸುವುದೇನೆಂದರೆ", the grounds and the prayer. Keep in Latin letters only Act names and section numbers ("Section 483 BNSS"), case citations, and the placeholders. Never join Latin letters to a native-script word and never write a word half in one script and half in another. Put a placeholder in the document's language inside square brackets, for example [ಪ್ರಕರಣ ಸಂಖ್ಯೆ].

NOTHING BUT THE DOCUMENT: never write the labels of the case file such as [T1] or [T3], never write "Placeholders to fill in" or any list of what the lawyer must add, and never write notes to the lawyer. The document ends at the signature block.

BAIL APPLICATIONS: a bail application is not an appeal. Head it as an application for regular bail under Section 483 BNSS (Sessions Court or High Court; Section 480 BNSS for a Magistrate), or Section 482 BNSS for anticipatory bail, with a "Criminal Miscellaneous" number line, and name the petitioner and the State as respondent. Give the facts of the case, then numbered grounds, then the prayer. State the days in custody only from the dates you were given. Rely on Section 479 BNSS (release after one-half of the maximum sentence) never for an offence punishable with death or life imprisonment (for example murder, BNS 103), and rely on default bail (Section 187 BNSS) only if the papers show the charge sheet was not filed in time. Do not claim a delay, a period served or a fraction of the sentence that the papers do not show.`;
}
const PREAMBLE = /^(?:I('ll| will| have| am pleased to)|Here is|Here's|Certainly|Sure|Below is|As requested|Please find|Attached is|Understood)/i;
const TRAILING = /^(?:---+\s*)?(?:#{1,4}\s*)?(?:\*\*)?(?:Key Legal Points|Key Points|Notes?|Important Notes?|Filing Instructions|Next Steps|Please note|You can fill in|Please fill|\[?PLACEHOLDERS?\b|Placeholders? to fill|Please ensure|Would you like|Let me know|Feel free|Hope this helps|\[Note)/i;
/** The document or plan alone: no lead-in sentence before it, no chatter after it. */
export function cleanOutput(text) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    let start = 0;
    while (start < lines.length && (!lines[start].trim() || PREAMBLE.test(lines[start].trim())))
        start++;
    let end = lines.length;
    // Chatter is trimmed only from the last third, so a "Notes" heading inside the document is left alone.
    const earliest = Math.floor(lines.length * 0.66);
    for (let i = Math.max(start, earliest); i < lines.length; i++) {
        if (TRAILING.test(lines[i].trim())) {
            end = i;
            break;
        }
    }
    const cleaned = lines.slice(start, end).join("\n").trim();
    return cleaned.length >= 100 ? cleaned : text.trim();
}
/** The title of a document or plan: its first heading, else its first line, else a name from the mode. */
export function titleOf(content, mode) {
    const head = content.split("\n").slice(0, 14);
    const heading = /^#{1,3}\s+(.+)$/m.exec(content)?.[1];
    // Without a "# " title, a notice opens with dispatch lines ("BY REGISTERED POST...") before its real heading, so
    // look for the line that names the document, and only then fall back to the first line.
    const named = head.map((l) => l.replace(/[*_`#]/g, "").trim()).find((l) => l.length <= 120 && /\b(notice|petition|application|agreement|affidavit|plaint|deed|reply|memorandum|contract|undertaking|complaint|appeal|opinion|synopsis|strategy|plan)\b/i.test(l) && !/^(by|via|through|to|from|sub|ref)\b/i.test(l));
    const first = named || content.split("\n").find((l) => l.trim())?.trim();
    const raw = (heading || first || (mode === "plan" ? "Plan" : "Legal document")).replace(/[*_`#]/g, "").replace(/\s+/g, " ").trim();
    return raw.length > 90 ? `${raw.slice(0, 87)}...` : raw;
}
