import { keysFromCitationString } from "./cite-parse.js";
/** A library held in memory. Used by the tests, and handy for trying the verifier without a database. */
export class MemoryLibraryStore {
    cases = new Map();
    keys = new Map();
    paras = new Map();
    provisions = new Map();
    addCase(record, citations, paras = []) {
        this.cases.set(record.id, { ...record, para_count: paras.length });
        this.paras.set(record.id, paras.map((p) => ({ case_id: record.id, ...p })));
        for (const text of citations) {
            for (const key of keysFromCitationString(text)) {
                if (!this.keys.has(key))
                    this.keys.set(key, new Set());
                this.keys.get(key).add(record.id);
            }
        }
        return this;
    }
    addProvision(p) {
        this.provisions.set(`${p.act_code.toUpperCase()}:${p.section_num.toUpperCase()}`, p);
        return this;
    }
    async findCases(key) {
        return [...(this.keys.get(key) ?? [])].map((id) => this.cases.get(id)).filter(Boolean);
    }
    async getCase(id) {
        return this.cases.get(id) ?? null;
    }
    async getParas(caseId) {
        return this.paras.get(caseId) ?? [];
    }
    async holdsAct(actCode) {
        const code = actCode.toUpperCase();
        return [...this.provisions.values()].some((p) => p.act_code.toUpperCase() === code);
    }
    async findProvision(actCode, sectionNum) {
        return this.provisions.get(`${actCode.toUpperCase()}:${sectionNum.toUpperCase()}`) ?? null;
    }
}
