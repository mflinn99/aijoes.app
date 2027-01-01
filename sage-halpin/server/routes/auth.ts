import { Router, type Request, type Response, type NextFunction } from "express";
import { randomBytes } from "node:crypto";
import { getStore } from "../store.js";
import { isEmail } from "../../shared/board.js";
import {
  ACCOUNT_DATA_MAX,
  PASSWORD_MAX,
  PASSWORD_MIN,
  accountRow,
  authConfigured,
  burnPasswordCheck,
  clearFailedSignIns,
  createSession,
  createTicket,
  deleteAccount,
  endAllSessions,
  endSession,
  findAccount,
  hashPassword,
  normaliseEmail,
  openTotp,
  readAccountData,
  readSession,
  readTicket,
  recordFailedSignIn,
  recordSession,
  saveAccount,
  sealTotp,
  signInLockedUntil,
  useRecoveryCode,
  useSecondFactor,
  verifyPassword,
  withAccountLock,
  writeAccountData,
  type Account,
} from "../auth.js";
import { cookies, production, sessionCookieName, signedIn } from "../session.js";
import { securityEvent } from "../audit.js";
import { deleteOwnedRecords, replaceOwnedKeys } from "../ownership.js";
import { passwordProblem } from "../password-policy.js";
import { matchTotp, newRecoveryCodes, newTotpSecret, otpauthUri } from "../second-factor.js";

// Sign up, sign in, sign out, and the account's saved workspace.

const router = Router();

// Without SESSION_SECRET in production, accounts are off rather than insecure.
router.use(["/auth", "/account"], (_req, res, next) => {
  if (authConfigured()) return next();
  res.status(503).json({ error: "Accounts aren't switched on yet. Please try again later." });
});

/** Saved keys are the browser's own storage names for the account's workspace. */
const DATA_KEY = /^[a-z0-9_]{1,80}$/;

const cookieOptions = () => ({ httpOnly: true, sameSite: "lax" as const, secure: production(), path: "/" });

async function startSession(res: Response, account: Account) {
  const { value, sid, maxAgeMs, expiresAt } = createSession(accountRow(account.email));
  await recordSession(getStore(), account, sid, expiresAt);
  res.cookie(sessionCookieName(), value, { ...cookieOptions(), maxAge: maxAgeMs });
  return sid;
}

function clearSession(res: Response) {
  res.clearCookie(sessionCookieName(), cookieOptions());
}

const publicAccount = (a: Account) => ({
  id: a.id, email: a.email, name: a.name, createdAt: a.createdAt, twoStep: Boolean(a.mfa), recoveryCodesLeft: a.recovery?.length ?? 0,
});

function newPasswordProblem(password: string, who: { email: string; name: string }): string | null {
  if (password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  return passwordProblem(password, who);
}

/**
 * Changes must come from this site as JSON: a form or image on another site
 * can't send JSON without the browser asking first, and an Origin from
 * elsewhere is refused outright.
 */
function sameSite(req: Request, res: Response, next: NextFunction) {
  const origin = req.get("origin");
  if (origin) {
    let host = "";
    try { host = new URL(origin).host; } catch { /* refused below */ }
    if (host !== req.get("host")) {
      res.status(403).json({ error: "Requests must come from this site." });
      return;
    }
  }
  if (!req.is("application/json")) {
    res.status(415).json({ error: "Send JSON." });
    return;
  }
  next();
}

async function requireAccount(req: Request, res: Response, next: NextFunction) {
  try {
    const who = await signedIn(req);
    if (!who) {
      if (cookies(req)[sessionCookieName()]) clearSession(res);
      res.status(401).json({ error: "Your session has ended. Please sign in again." });
      return;
    }
    res.locals.account = who.account;
    res.locals.sid = who.sid;
    next();
  } catch (err) {
    next(err);
  }
}

const account = (res: Response) => res.locals.account as Account;

function str(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value.trim() : null;
}

router.post("/auth/signup", sameSite, async (req, res, next) => {
  try {
    const name = str(req.body?.name, 120);
    const email = str(req.body?.email, 254);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const fields: Record<string, string> = {};
    if (!name) fields.name = "Enter your name.";
    if (!email || !isEmail(email)) fields.email = "Enter a valid email address.";
    if (password.length < PASSWORD_MIN) fields.password = `Use at least ${PASSWORD_MIN} characters.`;
    else if (password.length > PASSWORD_MAX) fields.password = `Use at most ${PASSWORD_MAX} characters.`;
    else {
      const problem = passwordProblem(password, { email: email ?? "", name: name ?? "" });
      if (problem) fields.password = problem;
    }
    if (Object.keys(fields).length) return res.status(422).json({ error: "Check the highlighted fields.", fields });

    const store = getStore();
    const row = accountRow(email!);
    if (await findAccount(store, row)) {
      return res.status(409).json({ error: "An account already exists for this email. Sign in instead.", fields: { email: "Already registered." } });
    }
    const created: Account = {
      id: randomBytes(12).toString("base64url"),
      email: normaliseEmail(email!),
      name: name!,
      passwordHash: await hashPassword(password),
      createdAt: new Date().toISOString(),
    };
    await saveAccount(store, created);
    await startSession(res, created);
    securityEvent(req, "account_created", created.id);
    res.status(201).json({ account: publicAccount(created) });
  } catch (err) {
    next(err);
  }
});

const LOCKED = "Too many sign-in attempts for this account. Please wait 15 minutes and try again.";

router.post("/auth/signin", sameSite, async (req, res, next) => {
  try {
    const store = getStore();
    const email = str(req.body?.email, 254) ?? "";
    const password = typeof req.body?.password === "string" ? req.body.password.slice(0, PASSWORD_MAX) : "";
    if (email && (await signInLockedUntil(store, email))) {
      await burnPasswordCheck(password); // same timing as a real attempt
      securityEvent(req, "sign_in_locked", (await findAccount(store, accountRow(email)))?.id ?? null);
      return res.status(429).json({ error: LOCKED });
    }
    const found = email ? await findAccount(store, accountRow(email)) : null;
    const ok = found ? await verifyPassword(password, found.passwordHash) : (await burnPasswordCheck(password), false);
    if (!found || !ok) {
      if (email) await recordFailedSignIn(store, email);
      securityEvent(req, "sign_in_failed", found?.id ?? null);
      return res.status(401).json({ error: "That email and password don't match an account." });
    }
    if (found.mfa) {
      // Failed attempts are only forgiven once the second step passes too, so
      // knowing the password doesn't buy unlimited guesses at the code.
      return res.json({ twoStep: true, ticket: createTicket(found) });
    }
    await clearFailedSignIns(store, email);
    await startSession(res, found);
    securityEvent(req, "signed_in", found.id, { method: "password" });
    res.json({ account: publicAccount(found) });
  } catch (err) {
    next(err);
  }
});

const code = (req: Request) => (typeof req.body?.code === "string" ? req.body.code.slice(0, 64) : "");
const WRONG_CODE = { error: "That code isn't right. Check your app for the current one, or use a recovery code.", fields: { code: "Not right." } };

/** The second step: an authenticator code, or a recovery code. */
router.post("/auth/signin/code", sameSite, async (req, res, next) => {
  try {
    const store = getStore();
    const ticketed = await readTicket(store, typeof req.body?.ticket === "string" ? req.body.ticket.slice(0, 1000) : "");
    if (!ticketed) return res.status(401).json({ error: "That took too long. Enter your email and password again.", restart: true });
    const row = accountRow(ticketed.email);
    await withAccountLock(row, async () => {
      if (await signInLockedUntil(store, ticketed.email)) return res.status(429).json({ error: LOCKED });
      const me = await findAccount(store, row);
      const used = me && (await useSecondFactor(store, me, code(req)));
      if (!me || !used) {
        await recordFailedSignIn(store, ticketed.email);
        securityEvent(req, "second_step_failed", me?.id ?? null);
        return res.status(401).json(WRONG_CODE);
      }
      await clearFailedSignIns(store, me.email);
      await startSession(res, me);
      securityEvent(req, "signed_in", me.id, { method: used === "recovery" ? "recovery" : "app" });
      res.json({ account: publicAccount(me), usedRecoveryCode: used === "recovery" });
    });
  } catch (err) {
    next(err);
  }
});

/**
 * A forgotten password: the email, one unused recovery code and a new password.
 * It doesn't sign anyone in, so two-step sign-in still applies afterwards. The
 * answer is the same whether the account exists or the code is wrong.
 */
router.post("/auth/recover", sameSite, async (req, res, next) => {
  try {
    const store = getStore();
    const email = str(req.body?.email, 254) ?? "";
    const chosen = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
    const problem = newPasswordProblem(chosen, { email, name: "" });
    if (problem) return res.status(422).json({ error: "Check the highlighted fields.", fields: { newPassword: problem } });
    if (!email) return res.status(422).json({ error: "Check the highlighted fields.", fields: { email: "Enter your email address." } });
    const row = accountRow(email);
    await withAccountLock(row, async () => {
      if (await signInLockedUntil(store, email)) return res.status(429).json({ error: LOCKED });
      const passwordHash = await hashPassword(chosen); // the same work whoever is asking
      const me = await findAccount(store, row);
      if (!me || !(await useRecoveryCode(store, me, code(req)))) {
        await recordFailedSignIn(store, email);
        securityEvent(req, "password_recovery_failed", me?.id ?? null);
        return res.status(401).json({ error: "That email and recovery code don't match an account, or the code has been used." });
      }
      await saveAccount(store, { ...me, passwordHash });
      await endAllSessions(store, me);
      await clearFailedSignIns(store, email);
      securityEvent(req, "password_recovered", me.id);
      res.json({ ok: true });
    });
  } catch (err) {
    next(err);
  }
});

/** Runs a security change on a fresh copy of the account, after checking the password again (and the code, if two-step is on). */
function securityChange(needsCode: boolean, fn: (me: Account, req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const store = getStore();
      const row = accountRow(account(res).email);
      await withAccountLock(row, async () => {
        const me = await findAccount(store, row);
        if (!me) return res.status(401).json({ error: "Your session has ended. Please sign in again." });
        if (await signInLockedUntil(store, me.email)) return res.status(429).json({ error: LOCKED });
        const password = typeof req.body?.password === "string" ? req.body.password.slice(0, PASSWORD_MAX) : "";
        if (!(await verifyPassword(password, me.passwordHash))) {
          await recordFailedSignIn(store, me.email);
          securityEvent(req, "password_check_failed", me.id);
          return res.status(403).json({ error: "That password is not correct.", fields: { password: "Not correct." } });
        }
        if (needsCode && me.mfa && !(await useSecondFactor(store, me, code(req)))) {
          await recordFailedSignIn(store, me.email);
          securityEvent(req, "second_step_failed", me.id);
          return res.status(403).json(WRONG_CODE);
        }
        await fn(me, req, res);
      });
    } catch (err) {
      next(err);
    }
  };
}

const PENDING_MS = 10 * 60 * 1000;

/** Starts setting up an authenticator app. Nothing changes until its first code is confirmed. */
router.post("/auth/two-step/start", sameSite, requireAccount, securityChange(false, async (me, _req, res) => {
  if (me.mfa) return res.status(409).json({ error: "Two-step sign-in is already on. Turn it off first to use a different app." });
  const secret = newTotpSecret();
  await saveAccount(getStore(), { ...me, mfaPending: { sealed: sealTotp(secret), expiresAt: Date.now() + PENDING_MS } });
  res.json({ secret, uri: otpauthUri(secret, me.email) });
}));

/** Confirms the app works, turns two-step on, signs out other devices and issues recovery codes (shown once). */
router.post("/auth/two-step/confirm", sameSite, requireAccount, async (req, res, next) => {
  try {
    const store = getStore();
    const row = accountRow(account(res).email);
    await withAccountLock(row, async () => {
      const me = await findAccount(store, row);
      const pending = me?.mfaPending && me.mfaPending.expiresAt > Date.now() ? openTotp(me.mfaPending.sealed) : null;
      if (!me || !pending || me.mfa) return res.status(409).json({ error: "That set-up has expired. Start again.", restart: true });
      const step = matchTotp(pending, code(req).replace(/\s/g, ""), 0);
      if (step === null) return res.status(422).json({ error: "That code isn't right. Wait for a new one in your app and try again.", fields: { code: "Not right." } });
      const { codes, hashes } = newRecoveryCodes();
      const { mfaPending: _done, ...rest } = me;
      const updated: Account = { ...rest, mfa: { sealed: sealTotp(pending), lastStep: step, since: new Date().toISOString() }, recovery: hashes };
      await saveAccount(store, updated);
      await endAllSessions(store, updated, res.locals.sid as string);
      securityEvent(req, "two_step_on", me.id);
      res.json({ account: publicAccount(updated), recoveryCodes: codes });
    });
  } catch (err) {
    next(err);
  }
});

router.post("/auth/two-step/off", sameSite, requireAccount, securityChange(true, async (me, req, res) => {
  const { mfa: _off, mfaPending: _pending, ...rest } = me;
  await saveAccount(getStore(), rest);
  securityEvent(req, "two_step_off", me.id);
  res.json({ account: publicAccount(rest) });
}));

/** A fresh set of recovery codes; the old ones stop working. Useful without two-step too: they reset a forgotten password. */
router.post("/auth/recovery-codes", sameSite, requireAccount, securityChange(true, async (me, req, res) => {
  const { codes, hashes } = newRecoveryCodes();
  const updated: Account = { ...me, recovery: hashes };
  await saveAccount(getStore(), updated);
  securityEvent(req, "recovery_codes_replaced", me.id);
  res.json({ account: publicAccount(updated), recoveryCodes: codes });
}));

router.post("/auth/signout", sameSite, async (req, res, next) => {
  try {
    // End the server record too, so a copied cookie stops working.
    const claim = readSession(cookies(req)[sessionCookieName()]);
    const found = claim ? await findAccount(getStore(), claim.k) : null;
    if (found) {
      await endSession(getStore(), found, claim!.s);
      securityEvent(req, "signed_out", found.id);
    }
    clearSession(res);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** Sign out on every device, this one included. */
router.post("/auth/signout-everywhere", sameSite, requireAccount, async (req, res, next) => {
  try {
    const ended = await endAllSessions(getStore(), account(res));
    securityEvent(req, "signed_out_everywhere", account(res).id, { count: ended });
    clearSession(res);
    res.json({ ok: true, ended });
  } catch (err) {
    next(err);
  }
});

/** Change the password: needs the current one, and ends every other session. */
router.post("/auth/password", sameSite, requireAccount, async (req, res, next) => {
  try {
    const me = account(res);
    const current = typeof req.body?.currentPassword === "string" ? req.body.currentPassword.slice(0, PASSWORD_MAX) : "";
    const chosen = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
    if (!(await verifyPassword(current, me.passwordHash))) {
      await recordFailedSignIn(getStore(), me.email);
      securityEvent(req, "password_check_failed", me.id);
      return res.status(401).json({ error: "That password is not correct.", fields: { currentPassword: "Not correct." } });
    }
    const problem = newPasswordProblem(chosen, me);
    if (problem) return res.status(422).json({ error: "Check the highlighted fields.", fields: { newPassword: problem } });

    const updated: Account = { ...me, passwordHash: await hashPassword(chosen) };
    const store = getStore();
    await saveAccount(store, updated);
    await endAllSessions(store, updated);
    await startSession(res, updated);
    securityEvent(req, "password_changed", me.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.get("/auth/me", requireAccount, (_req, res) => {
  res.json({ account: publicAccount(account(res)) });
});

router.get("/account/data", requireAccount, async (_req, res, next) => {
  try {
    res.json({ data: await readAccountData(getStore(), account(res)) });
  } catch (err) {
    next(err);
  }
});

router.put("/account/data", sameSite, requireAccount, async (req, res, next) => {
  try {
    const data = req.body?.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return res.status(422).json({ error: "data must be an object" });
    const clean: Record<string, string> = {};
    let size = 0;
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (!DATA_KEY.test(k) || typeof v !== "string") return res.status(422).json({ error: `invalid entry: ${k.slice(0, 80)}` });
      size += k.length + v.length;
      clean[k] = v;
    }
    if (size > ACCOUNT_DATA_MAX) return res.status(413).json({ error: "Your saved workspace is too large to store." });
    await writeAccountData(getStore(), account(res), clean);
    res.json({ ok: true, savedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
});

/** New access keys for every workspace and board question this account owns; the old keys stop working at once. */
router.post("/account/access-keys", sameSite, requireAccount, async (req, res, next) => {
  try {
    const keys = await replaceOwnedKeys(getStore(), account(res).id);
    securityEvent(req, "access_keys_replaced", account(res).id, { count: Object.keys(keys.workspaces).length + Object.keys(keys.consultations).length });
    res.json(keys);
  } catch (err) {
    next(err);
  }
});

router.delete("/account", sameSite, requireAccount, async (req, res, next) => {
  try {
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!(await verifyPassword(password, account(res).passwordHash))) {
      securityEvent(req, "password_check_failed", account(res).id);
      return res.status(401).json({ error: "That password is not correct." });
    }
    await deleteOwnedRecords(getStore(), account(res).id);
    await deleteAccount(getStore(), account(res));
    securityEvent(req, "account_deleted", account(res).id);
    clearSession(res);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
