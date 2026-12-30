/**
 * Cryptographic primitives for the executable security model.
 *
 * These are real primitives from Node's crypto module (Ed25519 signatures,
 * X25519 key agreement, HKDF-SHA256, AES-256-GCM), not mock checks. They live
 * in the verification harness rather than the production app; the model shows
 * what the protocol must prove before it is wired into the browser sync layer.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';

export interface SigningKeyPair {
  /** SPKI DER, base64. */
  publicKey: string;
  privateKey: KeyObject;
}

export interface EncryptionKeyPair {
  /** SPKI DER, base64. */
  publicKey: string;
  privateKey: KeyObject;
}

export interface SealedBox {
  /** Ephemeral X25519 public key (SPKI base64). */
  epk: string;
  iv: string;
  /** Ciphertext followed by the 16-byte GCM tag, base64. */
  ciphertext: string;
}

export interface EncryptedPayload {
  iv: string;
  data: string;
}

export function sha256Hex(value: string | Buffer, length = 64): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

export function randomId(bytes = 16): string {
  return randomBytes(bytes).toString('base64url');
}

export function generateSigningKeyPair(): SigningKeyPair {
  const pair = generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: pair.privateKey,
  };
}

export function generateEncryptionKeyPair(): EncryptionKeyPair {
  const pair = generateKeyPairSync('x25519');
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: pair.privateKey,
  };
}

export function signText(text: string, privateKey: KeyObject): string {
  return sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64');
}

export function verifyText(text: string, publicKeySpki: string, signature: string): boolean {
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(publicKeySpki, 'base64'),
      format: 'der',
      type: 'spki',
    });
    return verify(null, Buffer.from(text, 'utf8'), publicKey, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

function deriveWrapKey(sharedSecret: Buffer, aad: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', sharedSecret, Buffer.alloc(0), Buffer.from(`shopping-lab/wrap/v1|${aad}`, 'utf8'), 32),
  );
}

/**
 * Seals a symmetric key to a recipient X25519 public key using an ephemeral
 * key pair, HKDF-SHA256 and AES-256-GCM with associated data.
 */
export function sealTo(recipientWrapPublicKey: string, plaintext: Buffer, aad: string): SealedBox {
  const ephemeral = generateEncryptionKeyPair();
  const shared = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: createPublicKey({
      key: Buffer.from(recipientWrapPublicKey, 'base64'),
      format: 'der',
      type: 'spki',
    }),
  });
  const symmetricKey = deriveWrapKey(Buffer.from(shared), aad);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', symmetricKey, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return {
    epk: ephemeral.publicKey,
    iv: iv.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function unsealWith(recipientWrapPrivateKey: KeyObject, box: SealedBox, aad: string): Buffer {
  const shared = diffieHellman({
    privateKey: recipientWrapPrivateKey,
    publicKey: createPublicKey({
      key: Buffer.from(box.epk, 'base64'),
      format: 'der',
      type: 'spki',
    }),
  });
  const symmetricKey = deriveWrapKey(Buffer.from(shared), aad);
  return decryptAesGcm(symmetricKey, { iv: box.iv, data: box.ciphertext }, aad);
}

function decryptAesGcm(key: Buffer, payload: EncryptedPayload, aad: string): Buffer {
  const combined = Buffer.from(payload.data, 'base64');
  if (combined.length < 16) throw new Error('Ciphertext is too short.');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(combined.subarray(combined.length - 16));
  return Buffer.concat([decipher.update(combined.subarray(0, combined.length - 16)), decipher.final()]);
}

export function encryptPayload(key: Buffer, plaintext: string, aad: string): EncryptedPayload {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { iv: iv.toString('base64'), data: data.toString('base64') };
}

export function decryptPayload(key: Buffer, payload: EncryptedPayload, aad: string): string {
  return decryptAesGcm(key, payload, aad).toString('utf8');
}

export function newNonce(): string {
  return randomUUID();
}

export function generateSymmetricKey(): Buffer {
  return randomBytes(32);
}
