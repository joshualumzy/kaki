import { createHash, randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);

const ALGORITHM = 'scrypt';
const SALT_BYTES = 16;
const KEY_BYTES = 64;

/** Hash a password with scrypt and a fresh random salt; the result is safe to store. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = (await scrypt(password, salt, KEY_BYTES)) as Buffer;
  return `${ALGORITHM}:${salt.toString('hex')}:${hash.toString('hex')}`;
}

/** The only form of a session token the database is allowed to hold. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
