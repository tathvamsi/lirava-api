/**
 * Reads a matter's papers on the server, with no browser needed. The build is resumable (casefile/index.ts), so this just keeps
 * calling it until it is done. Closing the tab, or restarting the server, loses nothing: a restart picks unfinished builds up again.
 */
import { advanceCaseFile, listBuildingCaseFiles, queueNewPapers } from "./index.js";
import { importCaseFile } from "../casebrain/index.js";
import { draftAndResearch } from "../casebrain/draft.js";
const jobs = new Map();
const MAX_ROUNDS = 60;
/** Starts reading in the background and returns at once. Does nothing if this matter is already being read. */
export function startCaseFileJob(userId, matterId, options = {}) {
    if (jobs.has(matterId))
        return;
    const job = (async () => {
        try {
            let view = await advanceCaseFile(userId, matterId, { restart: options.restart, retryFailed: options.retryFailed });
            const drain = async () => {
                for (let round = 0; round < MAX_ROUNDS && view.status === "building"; round++)
                    view = await advanceCaseFile(userId, matterId);
            };
            await drain();
            // A part the model failed on (a slow reply, a hiccup) is tried again, twice at most, so a pilot user is not left with gaps by chance.
            for (let retry = 0; retry < 2 && view.status === "ready" && view.unread.length > 0; retry++) {
                view = await advanceCaseFile(userId, matterId, { retryFailed: true });
                await drain();
            }
            // Papers added while this was reading are read next, so the case never stays behind what was uploaded.
            for (let more = 0; more < 5 && view.status === "ready" && (await queueNewPapers(userId, matterId)); more++) {
                view = await advanceCaseFile(userId, matterId);
                await drain();
            }
            // What the papers say goes into the case tree by itself .
            if (view.status === "ready") {
                const { added } = await importCaseFile(userId, matterId).catch((err) => {
                    console.warn("[casefile] could not fill the case tree:", err.message);
                    return { added: 0 };
                });
                if (added)
                    console.log(`[casefile] ${added} item(s) added to the case tree of ${matterId}`);
                // Then arguments for our side are drafted from the case and the research agent backs them up. This runs after every read, so new papers
                // bring new evidence, arguments and law. Every argument is looked at again (not only unbacked ones), because the re-read replaces the
                // untouched items and their links, and because new papers may back or cut against arguments that were already there.
                const found = await draftAndResearch(userId, matterId, { all: true }).catch((err) => {
                    console.warn("[casefile] research agent failed:", err.message);
                    return null;
                });
                if (found && (found.checked || found.drafted))
                    console.log(`[casefile] drafted ${found.drafted} argument(s); research agent: ${found.linked} link(s), ${found.law} law item(s), ${found.unsupported} still unsupported`);
            }
        }
        catch (err) {
            console.warn("[casefile] background read failed:", err.message);
        }
        finally {
            jobs.delete(matterId);
        }
    })();
    jobs.set(matterId, job);
}
/** Called once when the server starts: carries on with any matter that was being read when it stopped. */
export async function resumeCaseFileJobs() {
    const pending = await listBuildingCaseFiles().catch(() => []);
    for (const { userId, matterId } of pending)
        startCaseFileJob(userId, matterId);
    if (pending.length)
        console.log(`[casefile] resuming ${pending.length} unfinished read(s)`);
}
export const caseFileJobRunning = (matterId) => jobs.has(matterId);
