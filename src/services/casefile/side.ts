/** Which side the lawyer's firm is on in a matter. Asked once, after the documents have been read, and kept here. */
import { getSql } from "../db/postgres.js";
import { withSchemaLock } from "../db/schema-lock.js";
import { isSide, type OurSide } from "./analysis.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS matter_sides (
  matter_id TEXT PRIMARY KEY,
  user_id   TEXT NOT NULL,
  side      TEXT NOT NULL,
  party     TEXT NOT NULL DEFAULT '',
  set_at    BIGINT NOT NULL
);
`;

let ready: Promise<void> | null = null;
async function pg() {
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
  return sql;
}

export interface MatterSide {
  side: OurSide;
  /** The client's name, when the lawyer chose one of the people the documents name. */
  party: string;
  setAt: number;
}

export async function getMatterSide(userId: string, matterId: string): Promise<MatterSide | null> {
  const sql = await pg();
  const rows = await sql`SELECT side, party, set_at FROM matter_sides WHERE matter_id = ${matterId} AND user_id = ${userId} LIMIT 1`;
  const row = rows[0];
  return row && isSide(row.side) ? { side: row.side, party: String(row.party ?? ""), setAt: Number(row.set_at) } : null;
}

export async function setMatterSide(userId: string, matterId: string, side: OurSide, party: string): Promise<MatterSide> {
  const sql = await pg();
  const now = Date.now();
  await sql`
    INSERT INTO matter_sides (matter_id, user_id, side, party, set_at) VALUES (${matterId}, ${userId}, ${side}, ${party.trim().slice(0, 200)}, ${now})
    ON CONFLICT (matter_id) DO UPDATE SET side = EXCLUDED.side, party = EXCLUDED.party, set_at = EXCLUDED.set_at
    WHERE matter_sides.user_id = EXCLUDED.user_id`;
  return { side, party: party.trim().slice(0, 200), setAt: now };
}

export async function clearMatterSide(userId: string, matterId: string): Promise<void> {
  const sql = await pg();
  await sql`DELETE FROM matter_sides WHERE matter_id = ${matterId} AND user_id = ${userId}`;
}
