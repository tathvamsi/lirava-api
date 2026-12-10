/**
 * Decides which mined parallel-citation pairs (see scripts/judgments/mine_parallel_cites.ts) may become citation keys.
 *
 * A pair says "this SCR (or INSC) citation and this SCC (or AIR...) citation are the same case", because a judgment printed them
 * side by side. A wrong pair would let a wrong citation verify, so a pair is dropped unless every check passes:
 *   1. the SCR/INSC citation resolves to exactly one case in the library;
 *   2. when a case name was printed beside the pair, it shares a word with the library's title for that case;
 *   3. the pair was printed at least `minCount` times (one stray typo in one judgment is not enough);
 *   4. a case never ends up with two competing citations of the same series, unless one clearly dominates;
 *   5. no citation ends up claimed by two different cases.
 * Pure: no database and no network, so the rules can be tested.
 */
const STOP = new Set(["state", "union", "india", "another", "others", "anr", "ors", "versus", "of", "the", "and", "through", "its", "secretary", "ltd", "limited", "pvt", "private", "company", "government", "govt", "from", "with", "under", "case", "law", "cited"]);
const tokens = (s) => new Set(s
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 4 && !STOP.has(t)));
/** True when the printed name and the library title share no word at all, so they are probably different cases. */
export function namesDisagree(printed, title) {
    const wanted = tokens(title);
    const usable = printed.map(tokens).filter((t) => t.size > 0);
    if (!usable.length || !wanted.size)
        return false; // nothing to compare: not a reason to reject
    return usable.every((t) => ![...t].some((w) => wanted.has(w)));
}
const series = (key) => key.split(":")[0];
export function selectPairs(edges, resolve, options = {}) {
    const minCount = options.minCount ?? 2;
    const rejected = { anchor_unknown: 0, anchor_ambiguous: 0, name_mismatch: 0, too_few_sightings: 0, conflict_same_case: 0, conflict_same_citation: 0 };
    const examples = {};
    const reject = (reason, e) => {
        rejected[reason]++;
        const list = (examples[reason] ??= []);
        if (list.length < 5)
            list.push(e);
    };
    // Steps 1-3, one edge at a time.
    const passed = [];
    for (const e of edges) {
        const r = resolve(e.anchor);
        if (r === null)
            reject("anchor_unknown", e);
        else if (r === "ambiguous")
            reject("anchor_ambiguous", e);
        else if (namesDisagree(e.names, r.title))
            reject("name_mismatch", e);
        else if (e.count < minCount)
            reject("too_few_sightings", e);
        else
            passed.push({ edge: e, caseId: r.id });
    }
    // Step 4: one citation per series for a case. Where several compete, one must clearly dominate.
    const perCaseSeries = new Map();
    for (const p of passed) {
        const k = `${p.caseId}|${series(p.edge.other)}`;
        perCaseSeries.set(k, [...(perCaseSeries.get(k) ?? []), p]);
    }
    const afterCase = [];
    for (const group of perCaseSeries.values()) {
        const distinct = new Map();
        for (const g of group) {
            const seen = distinct.get(g.edge.other);
            distinct.set(g.edge.other, { ...g, count: (seen?.count ?? 0) + g.edge.count });
        }
        const ranked = [...distinct.values()].sort((a, b) => b.count - a.count);
        if (ranked.length === 1 || ranked[0].count >= 3 * ranked[1].count)
            afterCase.push({ edge: { ...ranked[0].edge, count: ranked[0].count }, caseId: ranked[0].caseId });
        else
            for (const r of ranked)
                reject("conflict_same_case", r.edge);
    }
    // Step 5: a citation belongs to one case only.
    const owners = new Map();
    for (const a of afterCase)
        owners.set(a.edge.other, new Set([...(owners.get(a.edge.other) ?? []), a.caseId]));
    const accepted = [];
    for (const a of afterCase) {
        if ((owners.get(a.edge.other)?.size ?? 0) > 1)
            reject("conflict_same_citation", a.edge);
        else
            accepted.push({ key: a.edge.other, caseId: a.caseId, count: a.edge.count });
    }
    return { accepted, rejected, examples };
}
