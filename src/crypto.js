import crypto from 'node:crypto';

/**
 * AES-256-GCM helper used to encrypt Telegram session strings at rest.
 * Format: v1:<iv>:<tag>:<ciphertext>  (all base64url)
 */
export function makeCipher(secret) {
  if (!secret || secret.length < 16) {
    throw new Error('SESSION_SECRET must be at least 16 characters');
  }
  const key = crypto.scryptSync(secret, 'telegram-auto-fwd/session/v1', 32);
  const b64 = (buf) => buf.toString('base64url');

  return {
    encrypt(plain) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
      return ['v1', b64(iv), b64(cipher.getAuthTag()), b64(enc)].join(':');
    },
    decrypt(blob) {
      const [v, iv, tag, enc] = String(blob).split(':');
      if (v !== 'v1' || !iv || !tag || enc === undefined) throw new Error('Unrecognised session format');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(enc, 'base64url')), decipher.final()]).toString('utf8');
    },
  };
}

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
