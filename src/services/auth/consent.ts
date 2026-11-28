import { getSql } from "../db/postgres.js";
import { withSchemaLock } from "../db/schema-lock.js";

export const PRIVACY_NOTICE_VERSION = "2026-11" as const;
export const CONSENT_PURPOSES = ["account_and_authentication", "legal_ai_workspace", "security_and_support"] as const;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS app_user_consents (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  notice_version  TEXT NOT NULL,
  purposes        JSONB NOT NULL,
  consented_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  withdrawn_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS app_user_consents_user_idx ON app_user_consents (user_id, consented_at DESC);
`;

let ready: Promise<void> | null = null;

async function ensureConsentStore(): Promise<void> {
  const sql = getSql();
  if (!sql) throw new Error("DATABASE_URL is not configured.");
  if (!ready) {
    ready = withSchemaLock(sql, async (tx) => {
      await tx.unsafe(SCHEMA);
    }).catch((err) => {
      ready = null;
      throw err;
    });
  }
  await ready;
}

export async function recordUserConsent(input: { userId: string; noticeVersion: string }): Promise<void> {
  if (input.noticeVersion !== PRIVACY_NOTICE_VERSION) throw new Error("Unsupported privacy notice version.");
  const sql = getSql();
  if (!sql) throw new Error("DATABASE_URL is not configured.");
  await ensureConsentStore();
  await sql`
    INSERT INTO app_user_consents (id, user_id, notice_version, purposes)
    VALUES (${crypto.randomUUID()}, ${input.userId}, ${input.noticeVersion}, ${sql.json(CONSENT_PURPOSES)})`;
}
import crypto from "node:crypto";
