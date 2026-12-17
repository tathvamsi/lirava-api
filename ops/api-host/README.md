# Running the API as one always-on process

## Why

The chat shows an answer as it is written only when the server that runs the question is the same one that holds the browser's live
event stream. The event bus, the list of running answers and the queue all live in one process's memory. On Vercel the API runs as
serverless instances, so a question and a stream can end up on different instances: the answer is saved but never pushed, and the page
shows it only after a reload. (The web app now falls back to reading the saved chat, so the answer still appears without a reload,
but not word by word.)

Run the API as a single process (this folder) and the stream and the run are always together.

It has **not** been confirmed that this is happening on the Vercel deployment: the Hobby plan keeps no runtime logs. Run
`scripts/stream-probe.mjs` against the Vercel URL and against the new host to compare (see "Check it" below).

## What it needs

- A Linux machine that stays on, with Docker and the Compose plugin. 1 GB of RAM is enough for the API alone (the container is capped at
  600 MB); keep the OCR and document-conversion services on a different machine.
- The same settings the Vercel deployment uses, in `.env` at the repo root (`DATABASE_URL` for the existing Neon database, `SESSION_SECRET`,
  `CORS_ORIGINS`, `CUSTOM_LLM_BASE_URL`, `ADMIN_EMAILS`, the signup gate, and the model keys). Copy them from the Vercel project's
  environment; never commit the file. The server refuses to start in production with anything missing (see the README at the repo root).
- A way for the web app to reach it over HTTPS. The container only listens on the machine's own address. The simplest is a Cloudflare tunnel
  on the same machine pointing a hostname such as `api.<your domain>` at `http://127.0.0.1:4000`. Confirm the chosen host permits the tunnel's
  required outbound connections before migrating.

## Steps

```sh
git clone https://github.com/tathvamsi/lirava-api.git && cd lirava-api
# put the production settings in .env, then:
cd ops/api-host
docker compose up -d --build
curl -fsS http://127.0.0.1:4000/ready      # succeeds once PostgreSQL answers
docker compose logs -f api                 # "listening on http://0.0.0.0:4000 (production)"
```

Then point a tunnel hostname at `http://127.0.0.1:4000`.

## Switch the web app over

1. In the Vercel project `lirava` set `BACKEND_URL` (and `NEXT_PUBLIC_BACKEND_URL` if it is set) to the new HTTPS address.
2. In the API's `.env`, `CORS_ORIGINS` must include the web app's address, and set `TRUST_PROXY=true` (the API is reached through a proxy).
3. Redeploy the web project. To go back, put the old `BACKEND_URL` back and redeploy: the Vercel API deployment can stay up until you are happy.

The web app's own `/api/events` route (on Vercel) still relays the stream, and a Vercel function ends after its time limit. The page
reopens the stream by itself and receives a fresh snapshot, so this is invisible apart from a brief reconnect.

## Check it

```sh
# against the new host (creates a throwaway account and asks 4 real questions)
node scripts/stream-probe.mjs https://api.<your domain> 4
```

Every question should report `finalOnStream: true`. Run the same command against the Vercel API address to see whether it drops some.
Delete the `stream_probe_*` account afterwards.

## Things to know

- Run **one** copy. Two copies would split the event bus again.
- **Scheduled automations start only in this process.** The scheduler is started by `src/server.ts`, which Vercel does not run, and there
  are no Vercel cron jobs. So scheduled automations (routines) do not fire in production today; once this host is the API they will, for
  the first time. Look at what is scheduled in the app before switching.
- The process-local event bus, active answer state, answer queue, and rate-limit counters still require one API process for correct live streaming. Scheduled automation claims use a PostgreSQL compare-and-swap, but the scheduler itself starts only in `server.ts`. Do not increase API replicas until live events, jobs, and rate limits have shared coordination.
- User uploads are stored as PostgreSQL `BYTEA` data (`app_files.data` and `app_admin_documents.data`). The `./data:/data` Compose mount is not the current upload store and must not be treated as an upload backup. Back up PostgreSQL with the database provider's backup/PITR feature and test a restore. Qdrant contains derived vectors; confirm the source corpus and embedding configuration are available before relying on a rebuild.
- The web app's `pnpm e2e` includes the core browser flow. Compare streaming behavior against a deployed Vercel/API host with `scripts/stream-probe.mjs`; source and local tests do not prove production streaming behavior.
- Oracle's Always Free machines may be reclaimed when idle, and the AMD micro shape has a small share of a CPU; the API is mostly waiting
  on the model, so that is fine for the API, but not for the OCR service.
