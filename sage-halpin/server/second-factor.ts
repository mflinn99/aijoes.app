import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Two-step sign-in codes (TOTP, RFC 6238: SHA-1, 6 digits, 30 seconds, which is
// what Microsoft Authenticator and the other common apps support) and recovery
// codes. Pure functions: storage and sealing are in auth.ts.

const STEP_MS = 30_000;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(bytes: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(value >>> bits) & 31];
      value &= (1 << bits) - 1;
    }
  }
  return bits ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

export function fromBase32(text: string): Buffer {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of text) {
    const v = BASE32.indexOf(ch);
    if (v < 0) throw new Error("invalid base32");
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 255);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

export const newTotpSecret = () => base32(randomBytes(20));

export function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", fromBase32(secret)).update(counter).digest();
  const offset = mac[19] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

export const currentStep = (now = Date.now()) => Math.floor(now / STEP_MS);

/**
 * The time step a code is valid for, or null. Allows one step either side for
 * clock drift, and never a step at or before `lastStep`, so a code that has
 * been used (or watched being typed) can't be used again.
 */
export function matchTotp(secret: string, code: string, lastStep: number, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const at = currentStep(now);
  for (const step of [at, at - 1, at + 1]) {
    if (step > lastStep && timingSafeEqual(Buffer.from(totpAt(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

export function otpauthUri(secret: string, email: string): string {
  return `otpauth://totp/${encodeURIComponent(`Sentinel8:${email}`)}?secret=${secret}&issuer=Sentinel8&algorithm=SHA1&digits=6&period=30`;
}

// ─── Recovery codes ─────────────────────────────────────────────────────────
// Ten single-use codes of 80 random bits. That is far beyond guessing, so a
// plain SHA-256 is enough at rest, and it doesn't depend on SESSION_SECRET: they
// keep working if that secret is rotated and the TOTP secret becomes unreadable.

export const RECOVERY_CODES = 10;

export const normaliseRecoveryCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const hashRecoveryCode = (code: string) => createHash("sha256").update(`recovery:${normaliseRecoveryCode(code)}`).digest("base64url");
export const looksLikeRecoveryCode = (code: string) => /^[A-Z2-7]{16}$/.test(normaliseRecoveryCode(code));

export function newRecoveryCodes(): { codes: string[]; hashes: string[] } {
  const codes = Array.from({ length: RECOVERY_CODES }, () => base32(randomBytes(10)).match(/.{4}/g)!.join("-"));
  return { codes, hashes: codes.map(hashRecoveryCode) };
}
