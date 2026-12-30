import type { NextFunction, Request, Response } from "express";
import { SESSION_COOKIE, authConfigured, findAccount, readSession, sessionIsLive, type Account } from "./auth.js";
import { getStore } from "./store.js";

// Who is signed in on a request, and whether they may open an owned record.

export function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // A malformed cookie from another app on this host: ignore it.
    }
  }
  return out;
}

export const production = () => process.env.NODE_ENV === "production";

/** In production the cookie takes the __Host- prefix: HTTPS only, this host only, whole site. */
export const sessionCookieName = () => (production() ? `__Host-${SESSION_COOKIE}` : SESSION_COOKIE);

export async function signedIn(req: Request): Promise<{ account: Account; sid: string } | null> {
  if (!authConfigured()) return null;
  const claim = readSession(cookies(req)[sessionCookieName()]);
  if (!claim) return null;
  const account = await findAccount(getStore(), claim.k);
  return account && (await sessionIsLive(getStore(), account, claim.s)) ? { account, sid: claim.s } : null;
}

export const bearerToken = (req: Request) => {
  const header = req.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
};

export const SIGN_IN_FIRST = "This belongs to an account. Sign in to that account to open it.";

/**
 * Workspaces and board questions opened with a token also need their owner's
 * session once they have an owner, so a leaked token alone opens nothing.
 *
 * Records made before this rule, or while signed out, have no owner. The first
 * signed-in account to open one with its token becomes the owner.
 * Returns the record to use, or null when this person may not open it.
 */
export async function withOwner<T extends { ownerId?: string }>(req: Request, record: T, save: (claimed: T) => Promise<void>): Promise<T | null> {
  const who = await signedIn(req);
  if (record.ownerId) return who?.account.id === record.ownerId ? record : null;
  if (!who) return record;
  const claimed = { ...record, ownerId: who.account.id };
  await save(claimed);
  return claimed;
}

/** With REQUIRE_ACCOUNT=on, starting anything that stores data or calls the AI needs an account. */
export async function accountIfRequired(req: Request, res: Response, next: NextFunction) {
  try {
    if ((process.env.REQUIRE_ACCOUNT ?? "off").toLowerCase() !== "on" || (await signedIn(req))) return next();
    res.status(401).json({ error: "Create an account or sign in to use your board." });
  } catch (err) {
    next(err);
  }
}
