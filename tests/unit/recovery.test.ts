import { describe, expect, it } from 'vitest';
import { decryptBackup, encryptBackup, generateRecoveryPhrase, normalizeRecoveryPhrase, phraseToBytes, sha256Hex } from '../../src/lib/recovery';

describe('recovery phrase and encrypted backup', () => {
  it('generates a 12-word phrase and normalizes whitespace/case', () => {
    const phrase = generateRecoveryPhrase();
    expect(phrase.trim().split(/\s+/)).toHaveLength(12);
    expect(normalizeRecoveryPhrase(`  ${phrase.toUpperCase()}  `)).toBe(normalizeRecoveryPhrase(phrase));
  });

  it('converts phrase to bytes and rejects unknown words', () => {
    const phrase = generateRecoveryPhrase();
    const bytes = phraseToBytes(phrase);
    expect(bytes).toHaveLength(12);
    expect(() => phraseToBytes('not a valid phrase')).toThrow();
  });

  it('hashes phrase deterministically', async () => {
    const phrase = generateRecoveryPhrase();
    await expect(sha256Hex(normalizeRecoveryPhrase(phrase))).resolves.toBe(await sha256Hex(normalizeRecoveryPhrase(phrase)));
  });

  it('encrypts and decrypts a backup with the correct phrase', async () => {
    const phrase = generateRecoveryPhrase();
    const payload = { hello: 'world', n: 1 };
    const backup = await encryptBackup(phrase, payload);
    expect(backup.format).toBe('shopping-assistant-encrypted-backup');
    await expect(decryptBackup(phrase, backup)).resolves.toEqual(payload);
  });

  it('rejects wrong phrase or tampered backup', async () => {
    const phrase = generateRecoveryPhrase();
    const backup = await encryptBackup(phrase, { ok: true });
    await expect(decryptBackup(generateRecoveryPhrase(), backup)).rejects.toThrow();
    const tampered = { ...backup, data: backup.data.replace(/^./, backup.data[0] === 'a' ? 'b' : 'a') };
    await expect(decryptBackup(phrase, tampered)).rejects.toThrow();
  });
});
