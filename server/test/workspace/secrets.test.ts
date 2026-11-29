import { randomBytes } from 'node:crypto';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  decryptSecret,
  encryptSecret,
  ensureLocalSecretKey,
  keyIdOf,
  parseSecretKey,
  SECRET_KEY_MISSING_MESSAGE,
  SECRET_KEY_WRONG_MESSAGE,
  SecretKeyError,
} from '../../src/workspace/secrets';

function key(): Buffer {
  return randomBytes(32);
}

describe('workspace tool secrets', () => {
  it('round-trips a token and records a key id', () => {
    const secretKey = key();
    const encrypted = encryptSecret('super-secret-token', secretKey);
    expect(encrypted.keyId).toBe(keyIdOf(secretKey));
    expect(encrypted.secret.toString('utf8')).not.toContain('super-secret-token');
    expect(decryptSecret(encrypted, secretKey)).toBe('super-secret-token');
  });

  it('refuses a token saved under another key with a reconnect message', () => {
    const encrypted = encryptSecret('token', key());
    try {
      decryptSecret(encrypted, key());
      throw new Error('expected a wrong-key failure');
    } catch (error) {
      expect(error).toBeInstanceOf(SecretKeyError);
      expect((error as SecretKeyError).problem).toBe('wrong-key');
      expect((error as Error).message).toBe(SECRET_KEY_WRONG_MESSAGE);
    }
  });

  it('fails with the setup message when the key is missing or not 32 bytes', () => {
    expect(() => parseSecretKey(undefined)).toThrowError(SECRET_KEY_MISSING_MESSAGE);
    expect(() => parseSecretKey('')).toThrowError(SECRET_KEY_MISSING_MESSAGE);
    expect(() => parseSecretKey(Buffer.from('short').toString('base64'))).toThrowError(
      SECRET_KEY_MISSING_MESSAGE,
    );
  });

  it('generates and reloads a mode-0600 local secret key without printing the key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaki-local-key-'));
    const filePath = join(dir, '.live-logs', 'local-secret-key');
    const logSpy = vi.spyOn(console, 'log');
    const errorSpy = vi.spyOn(console, 'error');
    try {
      const firstEnv: NodeJS.ProcessEnv = {};
      ensureLocalSecretKey({ env: firstEnv, filePath });
      expect(firstEnv.KAKI_SECRET_KEY).toBeDefined();
      const parsed = parseSecretKey(firstEnv.KAKI_SECRET_KEY);
      expect(parsed.length).toBe(32);

      if (process.platform !== 'win32') {
        expect(statSync(filePath).mode & 0o777).toBe(0o600);
      }

      const secondEnv: NodeJS.ProcessEnv = {};
      ensureLocalSecretKey({ env: secondEnv, filePath });
      expect(secondEnv.KAKI_SECRET_KEY).toBe(firstEnv.KAKI_SECRET_KEY);

      const explicitKey = key().toString('base64');
      const thirdEnv: NodeJS.ProcessEnv = { KAKI_SECRET_KEY: explicitKey };
      ensureLocalSecretKey({ env: thirdEnv, filePath });
      expect(thirdEnv.KAKI_SECRET_KEY).toBe(explicitKey);

      const printed = [...logSpy.mock.calls, ...errorSpy.mock.calls].flat().join(' ');
      expect(printed).not.toContain(firstEnv.KAKI_SECRET_KEY!);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
