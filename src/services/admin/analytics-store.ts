import { getSql } from "../db/postgres.js";
import { withSchemaLock } from "../db/schema-lock.js";
import { initChatStore } from "../chats/store.js";

/**
 * One row per thing a person did (signed in, asked, was answered). The admin dashboard counts from here, so the
 * history stays when a chat is deleted or a session ends. Only the ids and the time are kept, never any text, and a
 * session id is stored hashed because it is a sign-in secret.
 *
 * The database writes the rows itself with triggers, so every server that shares it is counted, whatever code it runs.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS analytics_events (
  id         BIGSERIAL PRIMARY KEY,
  event      TEXT NOT NULL CHECK (event IN ('login', 'prompt', 'answer')),
  user_id    TEXT NOT NULL,
  source_id  TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE (event, source_id)
);
CREATE INDEX IF NOT EXISTS analytics_events_time_idx ON analytics_events (created_at);
CREATE INDEX IF NOT EXISTS analytics_events_user_idx ON analytics_events (user_id, created_at DESC);

CREATE OR REPLACE FUNCTION analytics_record_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role IN ('user', 'vakil') AND NEW.user_id <> '' THEN
    INSERT INTO analytics_events (event, user_id, source_id, created_at)
    VALUES (CASE NEW.role WHEN 'user' THEN 'prompt' ELSE 'answer' END, NEW.user_id, NEW.id, NEW.created_at)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER analytics_message AFTER INSERT ON chat_messages
  FOR EACH ROW EXECUTE FUNCTION analytics_record_message();

CREATE OR REPLACE FUNCTION analytics_record_login() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO analytics_events (event, user_id, source_id, created_at)
  VALUES ('login', NEW.user_id::text, md5(NEW.id::text), (EXTRACT(EPOCH FROM NEW.created_at) * 1000)::bigint)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER analytics_login AFTER INSERT ON sessions
  FOR EACH ROW EXECUTE FUNCTION analytics_record_login();
`;

/** Copies what happened before the table existed. Runs only while the table is still empty. */
const BACKFILL = `
INSERT INTO analytics_events (event, user_id, source_id, created_at)
SELECT * FROM (
  SELECT CASE role WHEN 'user' THEN 'prompt' ELSE 'answer' END, user_id, id, created_at
  FROM chat_messages WHERE role IN ('user', 'vakil') AND user_id <> ''
  UNION ALL
  SELECT 'login', user_id::text, md5(id::text), (EXTRACT(EPOCH FROM created_at) * 1000)::bigint FROM sessions
) past
WHERE NOT EXISTS (SELECT 1 FROM analytics_events)
ON CONFLICT DO NOTHING;
`;

let ready: Promise<void> | null = null;

/** Creates the table and its triggers once. Needs the chat tables, so those are set up first. */
export async function initAnalyticsStore(): Promise<void> {
  const sql = getSql();
  if (!sql) throw new Error("DATABASE_URL is not configured. Analytics are stored in PostgreSQL.");
  if (!ready) {
    ready = initChatStore()
      .then(() =>
        withSchemaLock(sql, async (tx) => {
          await tx.unsafe(SCHEMA);
          await tx.unsafe(BACKFILL);
        }),
      )
      .catch((err) => {
        ready = null;
        throw err;
      });
  }
  await ready;
}
