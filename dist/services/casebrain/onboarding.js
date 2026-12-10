import { isPlaceholder } from "./context.js";
const clean = (value, max) => value.trim().slice(0, max);
/**
 * Makes the lawyer's handover brief inspectable: each essential detail becomes a
 * confirmed node under the appropriate branch of the case knowledge tree.
 */
export function buildOnboardingNodes(matter) {
    const intake = matter.intake;
    const nodes = [];
    const add = (section, kind, title, extra = {}) => {
        const value = clean(title, 300);
        if (value)
            nodes.push({ section, kind, title: value, status: "confirmed", ...extra });
    };
    // "Yet to know", "N/A" and the like mean the lawyer has nothing to record yet: leave the entry out instead of storing
    // the placeholder as a confirmed name that every later answer would repeat as fact.
    const known = (value, max) => {
        const text = clean(value, max);
        return isPlaceholder(text) ? "" : text;
    };
    if (known(matter.client, 200))
        add("Parties", "party", `Client: ${known(matter.client, 200)}`);
    if (known(intake.oppositeParty, 200))
        add("Parties", "party", `Opposite party: ${known(intake.oppositeParty, 200)}`);
    if (clean(intake.brief, 5000))
        add("Facts", "fact", "Case summary", { body: clean(intake.brief, 5000) });
    if (clean(intake.caseType, 80))
        add("Facts", "fact", `Case type: ${clean(intake.caseType, 80)}`);
    if (clean(matter.court, 200))
        add("Facts", "fact", `Court / forum: ${clean(matter.court, 200)}`);
    for (const date of intake.keyDates.slice(0, 12)) {
        const title = clean(date.label, 120);
        const value = clean(date.date, 10);
        if (title && /^\d{4}-\d{2}-\d{2}$/.test(value))
            add("Chronology", "event", title, { date: value });
    }
    if (clean(intake.outcome, 1000))
        add("Issues", "issue", "Objective", { body: clean(intake.outcome, 1000) });
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean(intake.deadline, 10)))
        add("Chronology", "event", "Deadline", { date: intake.deadline });
    return nodes;
}
