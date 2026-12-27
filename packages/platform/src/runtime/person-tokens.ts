import { and, eq, sql } from "drizzle-orm";
import { apikey } from "../schema.js";
import type { Db } from "./shared.js";

// One person's API tokens taken together: how many still work, and ending them all.

// The tokens a request may still use, as far as the token itself says.
export const tokenWorks = and(
  sql`${apikey.enabled} is not false`,
  sql`(${apikey.expiresAt} is null or ${apikey.expiresAt} > now())`,
  sql`(${apikey.remaining} is null or ${apikey.remaining} > 0)`,
)!;

// What a new password did to the person's working API tokens, sent with its answer.
export interface TokensAfter {
  ended: number;
  kept: number;
}

export function countTokens(db: Db, userId: string): Promise<number> {
  return db.$count(apikey, and(eq(apikey.referenceId, userId), tokenWorks));
}

export async function endOrKeepTokens(db: Db, userId: string, end: boolean): Promise<TokensAfter> {
  if (!end) return { ended: 0, kept: await countTokens(db, userId) };
  const gone = await db.delete(apikey).where(eq(apikey.referenceId, userId)).returning({ worked: sql<boolean>`${tokenWorks}` });
  return { ended: gone.filter((t) => t.worked).length, kept: 0 };
}
