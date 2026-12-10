import "dotenv/config";
const nodeEnv = process.env.NODE_ENV || "development";
export const isProduction = nodeEnv === "production";
/** Same constant the web app uses in development, so the two services agree out of the box. Never used in production. */
const DEV_SESSION_SECRET = "development-only-soli-session-secret-change-before-production";
const list = (value) => (value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
export const config = {
    port: Number(process.env.PORT || 4000),
    // Listen on all interfaces only when told to (containers). Otherwise stay on loopback.
    host: process.env.HOST || (isProduction ? "0.0.0.0" : "127.0.0.1"),
    nodeEnv,
    logLevel: process.env.LOG_LEVEL || (isProduction ? "info" : "debug"),
    // CORS origins allowed to call this service from a browser.
    corsOrigins: list(process.env.CORS_ORIGINS || (isProduction ? "" : "http://localhost:3000,http://localhost:3100,http://localhost:3200")).map((s) => s.replace(/\/$/, "")),
    webUrl: (process.env.SOLI_WEB_URL || "http://localhost:3100").replace(/\/$/, ""),
    publicUrl: (process.env.SOLI_BACKEND_URL || "http://localhost:4000").replace(/\/$/, ""),
    databaseUrl: process.env.DATABASE_URL || "",
    // Inference & LLM (OpenAI-compatible servers). A chat can use three providers (Lirava's own server, NVIDIA, Sarvam), chosen
    // per message; their settings are in services/agent/providers.ts. These three values are Lirava's own server (CUSTOM_LLM_*),
    // which is also where embeddings and the case-file builds run.
    /** The provider a chat uses when none is picked: custom (our own server), nvidia or sarvam. */
    defaultLlmProvider: process.env.DEFAULT_LLM_PROVIDER || "sarvam",
    customLlmBaseUrl: process.env.CUSTOM_LLM_BASE_URL || "http://localhost:1618/v1",
    customLlmApiKey: process.env.CUSTOM_LLM_API_KEY || "not-needed",
    customLlmModel: process.env.CUSTOM_LLM_MODEL || "default",
    /**
     * How many tokens one request may use in total (prompt + answer). On your own server this is the size of ONE slot:
     * the server's context (-c / ctxSize) divided by its parallel slots (32768 / 4 = 8192). Chats are trimmed and
     * summarised to fit it, and the answer is never allowed to run past it.
     */
    contextWindowTokens: Number(process.env.CONTEXT_WINDOW_TOKENS || 8192),
    /** Most tokens one answer may use before it is continued in a second call. */
    answerMaxTokens: Number(process.env.ANSWER_MAX_TOKENS || 1500),
    /**
     * True when the model can look at images (the Lirava VL model on our own server). Attached PNG/JPEG/GIF files are
     * then sent to it with the question. Set LLM_VISION=false if your own server runs a model that cannot read images.
     */
    visionEnabled: process.env.LLM_VISION ? process.env.LLM_VISION === "true" : true,
    /** Window tokens held back for each image (a full-screen screenshot is about 1,100). */
    imageTokens: Number(process.env.IMAGE_TOKENS || 1500),
    /**
     * OCR service (Tesseract on our own server) that reads scanned PDFs and photos. Leave OCR_BASE_URL empty to turn it off:
     * scanned documents are then reported as unreadable, as before. OCR_LANG is "auto" or codes such as "eng+hin".
     */
    ocrBaseUrl: (process.env.OCR_BASE_URL || "").replace(/\/$/, ""),
    ocrApiKey: process.env.OCR_API_KEY || "",
    ocrLang: process.env.OCR_LANG || "auto",
    /** "nvidia" reads scans with NVIDIA NIM (nemoretriever-ocr) instead of our own Tesseract service. Needs NVIDIA_API_KEY and pdftoppm. */
    ocrProvider: (process.env.OCR_PROVIDER || "").toLowerCase(),
    /** With OCR_PROVIDER=nvidia, pages NIM reads poorly (Indian scripts) are re-read with Tesseract if it is installed. "off" disables that. */
    ocrTesseractFallback: (process.env.OCR_TESSERACT_FALLBACK || "").toLowerCase() !== "off",
    /** Tesseract language codes tried for those pages; only the ones installed are used. */
    ocrTesseractLangs: process.env.OCR_TESSERACT_LANGS || "eng+kan+hin+tam+tel+mar",
    nvidiaApiKey: process.env.NVIDIA_API_KEY || "",
    nvidiaOcrUrl: process.env.NVIDIA_OCR_URL || "https://ai.api.nvidia.com/v1/cv/nvidia/nemoretriever-ocr",
    /**
     * Document conversion service (Microsoft MarkItDown, on our own server). It turns Word, PowerPoint, Excel, HTML and
     * similar files into Markdown, keeping headings and tables. Leave MARKITDOWN_BASE_URL empty to turn it off: those files are
     * then read by the built-in readers (Word) or reported as unsupported (the rest), as before.
     */
    markitdownBaseUrl: (process.env.MARKITDOWN_BASE_URL || "").replace(/\/$/, ""),
    markitdownApiKey: process.env.MARKITDOWN_API_KEY || "",
    // Qdrant Vector Engine
    qdrantUrl: process.env.QDRANT_URL || "",
    qdrantApiKey: process.env.QDRANT_API_KEY || "",
    qdrantCollection: process.env.QDRANT_COLLECTION || "soli_legal_corpus",
    // RAG Configuration
    customEmbeddingModel: process.env.CUSTOM_EMBEDDING_MODEL || "default",
    /** Where the legal library's search vectors come from. Defaults to Lirava's own model server; set these to use another bge-m3 host. */
    embeddingBaseUrl: process.env.EMBEDDING_BASE_URL || process.env.CUSTOM_LLM_BASE_URL || "http://localhost:1618/v1",
    embeddingApiKey: process.env.EMBEDDING_API_KEY || process.env.CUSTOM_LLM_API_KEY || "",
    embeddingModelName: process.env.EMBEDDING_MODEL || process.env.CUSTOM_EMBEDDING_MODEL || "default",
    embeddingDimensions: Number(process.env.EMBEDDING_DIMENSIONS || 1024),
    /** NVIDIA NIM embedding models (nemotron-3.5-embed, nv-embedqa) need input_type query/passage and can shrink vectors with "dimensions". */
    embeddingInputType: /^(1|true|yes)$/i.test(process.env.EMBEDDING_INPUT_TYPE || ""),
    embeddingSendDimensions: /^(1|true|yes)$/i.test(process.env.EMBEDDING_SEND_DIMENSIONS || ""),
    chunkSize: Number(process.env.CHUNK_SIZE || 1200),
    chunkOverlap: Number(process.env.CHUNK_OVERLAP || 200),
    topK: Number(process.env.TOP_K || 5),
    /** Hard ceiling on any single call to the model/embedding/vector services. */
    upstreamTimeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS || 8000),
    // Security
    sessionSecret: process.env.SESSION_SECRET || (isProduction ? "" : DEV_SESSION_SECRET),
    adminEmails: list(process.env.ADMIN_EMAILS).map((e) => e.toLowerCase()),
    signupInviteCodes: list(process.env.SIGNUP_INVITE_CODES),
    allowOpenSignup: process.env.ALLOW_OPEN_SIGNUP === "true",
    signupAllowedDomains: list(process.env.SIGNUP_ALLOWED_DOMAINS).map((d) => d.toLowerCase().replace(/^@/, "")),
    composioApiKey: process.env.COMPOSIO_API_KEY || "",
    tokenEncryptionKey: process.env.TOKEN_ENCRYPTION_KEY || "",
    // Uploads
    maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES || 25 * 1024 * 1024),
};
/**
 * Refuse to start a production server with missing or unsafe settings. Called from
 * server.ts (not at import time, so tests and tooling can still import the app).
 */
export function assertProductionConfig() {
    if (!isProduction)
        return;
    const problems = [];
    if (config.sessionSecret.length < 32)
        problems.push("SESSION_SECRET must be set to a random value of at least 32 characters (and match the web app).");
    if (!config.databaseUrl)
        problems.push("DATABASE_URL is required: users, sessions and chats are stored in PostgreSQL.");
    if (!config.corsOrigins.length)
        problems.push("CORS_ORIGINS must list the web app origin(s).");
    if (!process.env.CUSTOM_LLM_BASE_URL)
        problems.push("CUSTOM_LLM_BASE_URL is required.");
    if (!config.signupInviteCodes.length && !config.signupAllowedDomains.length && !config.allowOpenSignup) {
        problems.push("Signup is open to anyone. Set SIGNUP_INVITE_CODES or SIGNUP_ALLOWED_DOMAINS, or set ALLOW_OPEN_SIGNUP=true to accept open registration.");
    }
    if (!config.adminEmails.length)
        problems.push("ADMIN_EMAILS must list at least one administrator email.");
    if (!/^[A-Za-z0-9+/=]{43,44}$/.test(config.tokenEncryptionKey)) {
        console.warn("[soli-backend] TOKEN_ENCRYPTION_KEY is not a base64 32-byte key: user-managed connector keys are disabled.");
    }
    if (problems.length) {
        throw new Error(`Invalid production configuration:\n  - ${problems.join("\n  - ")}`);
    }
}
