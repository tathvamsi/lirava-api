# Lirava backend

Hono + TypeScript service behind the Lirava web app. It owns authentication, chats, matters, documents, uploads, the agent runtime and legal search.

## Storage

Everything is stored in **PostgreSQL** (`DATABASE_URL`), each row tied to its owner and every query filtered by it. Nothing is kept on the server's disk or in the browser:

- users, sessions and **all chats** (`chat_conversations`, `chat_messages`, with the sources each answer used; chats can be pinned or archived)
- Vakils, matters, saved documents and **uploaded files** (`app_vakils`, `app_matters`, `app_artifacts`, `app_files`; file bytes are in the database, so a second instance sees the same files)
- the page-by-page **search index of matter documents** (`matter_documents`, `document_chunks`) and the **statute library** (`legal_provisions`, plus the uploaded Acts in `app_admin_documents`)
- administrator settings (models, nodes, API keys, audit log), connector and plugin settings, and per-user preferences (`user_preferences`: when each Vakil was last read, the document preview width)

Tables are created on startup, with a PostgreSQL advisory lock so several instances starting together set up one at a time. Data stored under the older names ("dot", "agent") is renamed to "Vakil" automatically.

If an older installation kept data in a local file (`dots.db` in `LEGACY_DATA_DIR`), that file is read **once** and its rows with a known owner are copied into PostgreSQL. It is never written to again, and a new installation never creates it.

A "Vakil" is the AI advocate a user chats with (Lirava Master, Nyaya, Vakil, Pramaan, Docket, or one they create).

## How answers are made

1. **Your documents:** files attached to a chat are read page by page and indexed. A question searches the documents of that chat and of its matter, and the matching passages (with their page) go to the model as labelled excerpts. The answer shows them under "Sources consulted", linking to the page.
2. **Statutes:** provisions come from the statute library by full-text search and, when the embedding server is up, by semantic search too. Administrators can upload an Act (PDF, Word or text) in the admin console; readable numbered sections are extracted and added to the library. Scanned documents need OCR before ingestion. **You supply the official text**: the built-in set is a small starter, not a complete or automatically updated source of law.
3. **Background replies:** a message is saved and returned at once; the answer streams in through the live event stream. At most `MAX_RUNS_PER_USER` (2) answers per user and `MAX_CONCURRENT_RUNS` (4) overall are generated at a time; the rest show as "waiting". Stop keeps the part already written.
4. With no sources found, or the model down, the answer says so plainly instead of citing anything.

## Run locally

```bash
pnpm install
cp .env.example .env      # development only needs DATABASE_URL (and the model/Qdrant addresses to get real answers)
pnpm dev                  # http://localhost:4000
pnpm test                 # needs a reachable PostgreSQL in DATABASE_URL
```

## Production

`NODE_ENV=production` makes the server **refuse to start** unless `SESSION_SECRET` (32+ characters, same as the web app), `DATABASE_URL`, `CORS_ORIGINS`, `CUSTOM_LLM_BASE_URL`, `ADMIN_EMAILS` and a signup gate (`SIGNUP_INVITE_CODES` / `SIGNUP_ALLOWED_DOMAINS`, or `ALLOW_OPEN_SIGNUP=true`) are set. See `.env.example`.

- `GET /health` is liveness; `GET /ready` checks PostgreSQL. The Docker health check uses `/ready`.
- Set `TRUST_PROXY=true` only when the backend is reached through the web app or a trusted proxy.
- `docker build -t lirava-api .` then run with the env file. User uploads are stored in PostgreSQL; the image's `/data` volume is not the current upload store.
- The event bus and run state live in one process's memory, so live answers (and scheduled automations) need one always-on process, not several serverless instances: see `ops/api-host/README.md`.

## Coverage and known limits

- With the model server unreachable, the service answers with a clearly labelled reference summary from available statute material instead of an AI answer.
- Matter documents are extracted page by page and indexed in PostgreSQL (`matter_documents` / `document_chunks`); scan/OCR and file-format support depend on the configured conversion/OCR services. A file that cannot be read must not be treated as searchable.
- Admin Act uploads go through `services/admin/ingestion-pipeline.ts`. The document status is `ready` only when numbered sections were extracted; unsupported or scanned files can fail and require correction/OCR. The source of truth remains PostgreSQL; Qdrant is a derived semantic index.
- Legal-answer retrieval currently queries loaded provisions, landmark case summaries in `legal_cases`, and the configured legal Qdrant collection. The built-in seeder includes nine landmark precedent summaries. Full-text Supreme Court judgment indexing/search has separate code in `services/legal/judgments.ts`, but the standard `services/legal/rag.ts` answer-retrieval path does not call that full-text search yet. Do not describe Lirava as having comprehensive Supreme Court or High Court coverage; actual results depend on the records loaded into the deployment.
- Citation verification checks against the currently loaded library. A missing record means `unverified`, not that a citation is false. The verifier explicitly reports gaps for SCC, SCC OnLine, AIR, SCALE, High Court neutral citation forms, and CPC Orders and Rules when it cannot match them. Statute checks confirm the base section exists; they do not verify every sub-clause.
- PDF export covers Latin text. Documents with Hindi or other scripts export to Word (.docx) in full.

Use the admin corpus status and a deployment-specific coverage matrix to confirm which Acts, courts, citation forms, dates, and source texts are actually loaded. A code path or ingestion script alone is not evidence that its data is present in production.
