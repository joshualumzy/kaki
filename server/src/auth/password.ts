import { createHash } from 'node:crypto';

/** The only form of a session token the database is allowed to hold. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
