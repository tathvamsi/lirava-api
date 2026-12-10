import crypto from "node:crypto";
import { config } from "../../config.js";
const embeddingCache = new Map();
const MAX_CACHE_SIZE = 500;
/**
 * Deterministic vector generator for offline fallback when LLM server is unreachable or in test environments.
 * Maps text tokens into a 1024-dimensional space with L2 normalization.
 * Texts sharing relevant legal keywords yield higher cosine similarity.
 */
export function generateDeterministicVector(text, dimensions = 1024) {
    const vec = new Float64Array(dimensions);
    const normalized = text.toLowerCase().trim();
    if (!normalized) {
        return new Array(dimensions).fill(0);
    }
    // Tokenize by non-alphanumeric
    const words = normalized.split(/[^a-z0-9_]+/).filter(Boolean);
    // Overall text hash for dense background baseline
    const overallHash = crypto.createHash("sha256").update(normalized).digest();
    for (let i = 0; i < dimensions; i++) {
        const byte = overallHash[i % overallHash.length];
        vec[i] = ((byte / 255) - 0.5) * 0.05;
    }
    // Word token projection
    for (const word of words) {
        const wordHash = crypto.createHash("md5").update(word).digest();
        const bucket = wordHash.readUInt16BE(0) % dimensions;
        const sign = (wordHash[2] & 1) === 0 ? 1 : -1;
        const weight = 1.0 + Math.min(word.length / 5, 2.0);
        vec[bucket] += sign * weight;
        // Subword / prefix matching
        if (word.length >= 4) {
            const prefix = word.slice(0, 4);
            const prefixHash = crypto.createHash("md5").update(prefix).digest();
            const pBucket = prefixHash.readUInt16BE(0) % dimensions;
            const pSign = (prefixHash[2] & 1) === 0 ? 1 : -1;
            vec[pBucket] += pSign * 0.5;
        }
    }
    // L2 normalization
    let sumSq = 0;
    for (let i = 0; i < dimensions; i++) {
        sumSq += vec[i] * vec[i];
    }
    const norm = Math.sqrt(sumSq);
    const result = new Array(dimensions);
    if (norm > 0) {
        for (let i = 0; i < dimensions; i++) {
            result[i] = Number((vec[i] / norm).toFixed(6));
        }
    }
    else {
        for (let i = 0; i < dimensions; i++) {
            result[i] = 0;
        }
    }
    return result;
}
/** The request body; NIM models also get input_type (query or passage) and the vector size when configured. */
function embeddingBody(input, kind) {
    return {
        model: config.embeddingModelName,
        input,
        ...(config.embeddingInputType ? { input_type: kind, truncate: "END" } : {}),
        ...(config.embeddingSendDimensions ? { dimensions: config.embeddingDimensions || 1024 } : {}),
    };
}
export async function embedText(text, kind = "query") {
    const normalized = text.trim();
    const dim = config.embeddingDimensions || 1024;
    if (!normalized) {
        return new Array(dim).fill(0);
    }
    const cacheKey = `${kind}:${normalized}`;
    const cached = embeddingCache.get(cacheKey);
    if (cached) {
        return cached;
    }
    // If in test environment without endpoint or customLlmBaseUrl is dummy, produce deterministic vector
    if (process.env.NODE_ENV === "test" && (!config.customLlmBaseUrl || config.customLlmBaseUrl.includes("example.com"))) {
        const fallback = generateDeterministicVector(normalized, dim);
        embeddingCache.set(cacheKey, fallback);
        return fallback;
    }
    const endpoint = `${config.embeddingBaseUrl.replace(/\/+$/, "")}/embeddings`;
    try {
        const res = await fetch(endpoint, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${config.embeddingApiKey}`,
            },
            body: JSON.stringify(embeddingBody(normalized, kind)),
            signal: AbortSignal.timeout(config.upstreamTimeoutMs),
        });
        if (!res.ok) {
            throw new Error(`Embedding request failed with HTTP ${res.status}: ${await res.text()}`);
        }
        const json = (await res.json());
        const vector = json.data?.[0]?.embedding;
        if (!vector || !Array.isArray(vector)) {
            throw new Error("Invalid embedding response structure from server");
        }
        if (embeddingCache.size >= MAX_CACHE_SIZE) {
            const oldestKey = embeddingCache.keys().next().value;
            if (oldestKey)
                embeddingCache.delete(oldestKey);
        }
        embeddingCache.set(cacheKey, vector);
        return vector;
    }
    catch (err) {
        // A made-up vector would match random law and look like a real answer, so a search with no embedding server finds nothing
        // (the search then reports that the library could not be reached) rather than returning wrong sections.
        if (process.env.NODE_ENV === "test") {
            const fallbackVec = generateDeterministicVector(normalized, dim);
            embeddingCache.set(cacheKey, fallbackVec);
            return fallbackVec;
        }
        throw new Error(`The embedding server could not be reached (${err?.message ?? err}).`);
    }
}
/** Many texts in few requests. Order of the results matches the input. */
export async function embedMany(texts, kind = "passage", batchSize = 16) {
    const dim = config.embeddingDimensions || 1024;
    const endpoint = `${config.embeddingBaseUrl.replace(/\/+$/, "")}/embeddings`;
    const out = [];
    for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize).map((t) => t.trim() || " ");
        try {
            if (process.env.NODE_ENV === "test" && (!config.customLlmBaseUrl || config.customLlmBaseUrl.includes("example.com"))) {
                for (const item of batch) {
                    out.push(generateDeterministicVector(item, dim));
                }
                continue;
            }
            const res = await fetch(endpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.embeddingApiKey}` },
                body: JSON.stringify(embeddingBody(batch, kind)),
                signal: AbortSignal.timeout(Math.max(config.upstreamTimeoutMs, 30_000)),
            });
            if (!res.ok)
                throw new Error(`Embedding request failed with HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
            const json = (await res.json());
            const sorted = [...(json.data || [])].sort((a, b) => a.index - b.index);
            if (sorted.length !== batch.length)
                throw new Error("The embedding server returned the wrong number of vectors.");
            for (const item of sorted)
                out.push(item.embedding);
        }
        catch (err) {
            // Never write made-up vectors into the library: stop and say why.
            if (process.env.NODE_ENV !== "test")
                throw new Error(`The embedding server could not be reached (${err?.message ?? err}).`);
            for (const item of batch)
                out.push(generateDeterministicVector(item, dim));
        }
    }
    return out;
}
export async function embedBatch(texts) {
    const results = [];
    for (const text of texts) {
        const vec = await embedText(text, "passage");
        results.push(vec);
    }
    return results;
}
