import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store } from "./store.js";

// The access key for a workspace or board question. Only its hash is stored.
//
// A record starts with its key's hash inside the record itself. Replacing the
// key writes the new hash to its own row, which then takes over. Keeping it
// apart matters: a long job (a horizon scan, an AI step) saves the whole
// record when it ends, and would otherwise bring the old key back to life.

const KEY = "access-key";
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function keyOpens(store: Store, partition: string, token: string, originalHash: string): Promise<boolean> {
  if (!token) return false;
  const replaced = await store.get<{ hash: string }>(partition, KEY);
  return timingSafeEqual(Buffer.from(hash(token), "hex"), Buffer.from(replaced?.hash ?? originalHash, "hex"));
}

/** Gives the record a new key. The old one stops working at once. */
export async function replaceKey(store: Store, partition: string): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  await store.put(partition, KEY, { hash: hash(token), replacedAt: new Date().toISOString() });
  return token;
}
