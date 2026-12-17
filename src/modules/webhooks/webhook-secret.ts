import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function encryptWebhookSecret(secret: string, key: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), nonce);
  const ciphertext = Buffer.concat([
    cipher.update(secret, 'utf8'),
    cipher.final(),
  ]);
  return `v1:${nonce.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${ciphertext.toString('base64url')}`;
}

export function decryptWebhookSecret(encrypted: string, key: string): string {
  const [version, nonce, tag, ciphertext] = encrypted.split(':');
  if (version !== 'v1' || !nonce || !tag || !ciphertext) {
    throw new Error('Invalid webhook secret envelope');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    Buffer.from(key, 'hex'),
    Buffer.from(nonce, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
