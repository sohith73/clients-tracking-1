/** AES-256-GCM for secrets at rest (WhatsApp session keys, Discord webhook tokens). */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

export const MIN_SECRET_LENGTH = 32;

export function createSecretBox(secret) {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`WHATSAPP_AUTH_SECRET is missing or shorter than ${MIN_SECRET_LENGTH} characters`);
  }
  const key = scryptSync(secret, 'flashfire-whatsapp-mirror', 32);
  return {
    seal(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
      return ['v1', iv, cipher.getAuthTag(), data].map((p) => (typeof p === 'string' ? p : p.toString('base64'))).join(':');
    },
    open(sealed) {
      const [version, iv, tag, data] = String(sealed).split(':');
      if (version !== 'v1' || !iv || !tag || data === undefined) throw new Error('Unreadable encrypted value');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'), { authTagLength: 16 });
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
    },
  };
}
