import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes, bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export { bytesToHex, hexToBytes, randomBytes };

export interface SigningKeyPair { publicKey: string; privateKey: Uint8Array; }
export interface EncryptionKeyPair { publicKey: string; privateKey: Uint8Array; }
export interface SealedBox { epk: string; iv: string; ciphertext: string; }
export interface EncryptedPayload { iv: string; data: string; }

export function randomId(bytes = 16): string {
  return bytesToHex(randomBytes(bytes));
}

export function sha256HexOf(text: string, length = 64): string {
  return bytesToHex(sha256(utf8ToBytes(text))).slice(0, length);
}

export function generateSigningKeyPair(): SigningKeyPair {
  const privateKey = ed25519.utils.randomSecretKey();
  const publicKey = ed25519.getPublicKey(privateKey);
  return { publicKey: bytesToHex(publicKey), privateKey };
}

export function generateEncryptionKeyPair(): EncryptionKeyPair {
  const privateKey = x25519.utils.randomSecretKey();
  const publicKey = x25519.getPublicKey(privateKey);
  return { publicKey: bytesToHex(publicKey), privateKey };
}

export function signText(text: string, privateKey: Uint8Array): string {
  return bytesToHex(ed25519.sign(utf8ToBytes(text), privateKey));
}

export function verifyText(text: string, publicKeyHex: string, signatureHex: string): boolean {
  try {
    return ed25519.verify(hexToBytes(signatureHex), utf8ToBytes(text), hexToBytes(publicKeyHex));
  } catch {
    return false;
  }
}

async function aesGcmEncrypt(keyBytes: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource }, key, plaintext as BufferSource);
  return new Uint8Array(ct);
}

async function aesGcmDecrypt(keyBytes: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, ['decrypt']);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource }, key, ciphertext as BufferSource);
  return new Uint8Array(pt);
}

function deriveWrapKey(shared: Uint8Array, aad: string): Uint8Array {
  return hkdf(sha256, shared, new Uint8Array(0), utf8ToBytes(`shopping-lab/wrap/v1|${aad}`), 32);
}

export async function sealTo(recipientPublicKeyHex: string, plaintext: Uint8Array, aad: string): Promise<SealedBox> {
  const epkPriv = x25519.utils.randomSecretKey();
  const epkPub = x25519.getPublicKey(epkPriv);
  const shared = x25519.getSharedSecret(epkPriv, hexToBytes(recipientPublicKeyHex));
  const key = deriveWrapKey(shared, aad);
  const iv = randomBytes(12);
  const ciphertext = await aesGcmEncrypt(key, iv, plaintext, utf8ToBytes(aad));
  return { epk: bytesToHex(epkPub), iv: bytesToHex(iv), ciphertext: bytesToHex(ciphertext) };
}

export async function unsealWith(recipientPrivateKey: Uint8Array, box: SealedBox, aad: string): Promise<Uint8Array> {
  const shared = x25519.getSharedSecret(recipientPrivateKey, hexToBytes(box.epk));
  const key = deriveWrapKey(shared, aad);
  return aesGcmDecrypt(key, hexToBytes(box.iv), hexToBytes(box.ciphertext), utf8ToBytes(aad));
}

export async function encryptPayload(key: Uint8Array, plaintext: string, aad: string): Promise<EncryptedPayload> {
  const iv = randomBytes(12);
  const data = await aesGcmEncrypt(key, iv, utf8ToBytes(plaintext), utf8ToBytes(aad));
  return { iv: bytesToHex(iv), data: bytesToHex(data) };
}

export async function decryptPayload(key: Uint8Array, payload: EncryptedPayload, aad: string): Promise<string> {
  const pt = await aesGcmDecrypt(key, hexToBytes(payload.iv), hexToBytes(payload.data), utf8ToBytes(aad));
  return new TextDecoder().decode(pt);
}

export function generateSymmetricKey(): Uint8Array {
  return randomBytes(32);
}
