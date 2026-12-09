import crypto from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function normalizeBase32(secret) {
  return String(secret || '')
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/=+$/, '');
}

export function decodeBase32(secret) {
  const clean = normalizeBase32(secret);
  if (!clean) {
    throw new Error('TOTP secret is empty.');
  }

  let bits = 0;
  let value = 0;
  const bytes = [];

  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) {
      throw new Error(`Invalid base32 character "${char}" in TOTP secret.`);
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  if (bytes.length === 0) {
    throw new Error('TOTP secret is too short to decode.');
  }
  return Buffer.from(bytes);
}

/**
 * RFC 6238 TOTP. Google Authenticator defaults: SHA-1, 6 digits, 30 second period.
 */
export function generateTotp(secret, options = {}) {
  const { digits = 6, period = 30, timestamp = Date.now(), algorithm = 'sha1' } = options;

  const key = decodeBase32(secret);
  const counter = Math.floor(timestamp / 1000 / period);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  const hmac = crypto.createHmac(algorithm, key).update(counterBuffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return String(binary % 10 ** digits).padStart(digits, '0');
}

/**
 * Seconds until the current code expires. An imminent expiry is worth waiting out, since a
 * code entered at second 29 of the window has usually already rotated server-side.
 */
export function secondsUntilNextCode(options = {}) {
  const { period = 30, timestamp = Date.now() } = options;
  return period - ((Math.floor(timestamp / 1000) % period) || 0);
}
