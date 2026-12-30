import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../server/app.js";
import { ACCOUNTS, accountRow, type Account } from "../server/auth.js";
import { base32, currentStep, fromBase32, matchTotp, newRecoveryCodes, totpAt } from "../server/second-factor.js";
import { getStore } from "../server/store.js";

// Two-step sign-in and recovery codes, through the real routes.

let n = 0;
const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "a much better passphrase";
let ip = 0;
// A new client address each time, so only the per-account protections apply.
const from = () => `198.18.${(ip >> 8) & 255}.${ip++ & 255}`;

async function person({ twoStep = true } = {}) {
  const app = createApp();
  const agent = request.agent(app);
  const email = `two${Date.now()}${n++}@acme.example`;
  const post = (path: string, body: object, who: { post: typeof agent.post } = agent) => who.post(`/api/auth/${path}`).set("X-Forwarded-For", from()).send(body);
  const anon = (path: string, body: object) => post(path, body, request(app) as unknown as typeof agent);
  await post("signup", { name: "Pat Chair", email, password: PASSWORD }).expect(201);
  let secret = "", codes: string[] = [];
  if (twoStep) {
    secret = (await post("two-step/start", { password: PASSWORD }).expect(200)).body.secret;
    // Confirm with the previous step, so tests can still use the current one.
    codes = (await post("two-step/confirm", { code: totpAt(secret, currentStep() - 1) }).expect(200)).body.recoveryCodes;
  }
  const stored = async () => (await getStore().get<Account>(ACCOUNTS, accountRow(email)))!;
  const ticket = async () => (await anon("signin", { email, password: PASSWORD }).expect(200)).body.ticket as string;
  return { app, agent, email, post, anon, secret, codes, stored, ticket };
}

afterEach(() => { vi.useRealTimers(); });

describe("authenticator codes", () => {
  it("match the published RFC 6238 examples", () => {
    const secret = base32(Buffer.from("12345678901234567890"));
    for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]] as const) {
      expect(totpAt(secret, Math.floor(seconds / 30))).toBe(code);
    }
    expect(fromBase32(secret).toString()).toBe("12345678901234567890");
  });
  it("allow a little clock drift, but no reuse", () => {
    const secret = base32(Buffer.alloc(20, 7)), now = 1_800_000_000_000, at = currentStep(now);
    expect(matchTotp(secret, totpAt(secret, at - 1), 0, now)).toBe(at - 1);
    expect(matchTotp(secret, totpAt(secret, at + 1), 0, now)).toBe(at + 1);
    expect(matchTotp(secret, totpAt(secret, at - 3), 0, now)).toBeNull();
    expect(matchTotp(secret, totpAt(secret, at), at, now)).toBeNull();
    expect(matchTotp(secret, "12345", 0, now)).toBeNull();
  });
});

describe("turning it on and off", () => {
  it("needs the password, then a working code, and stores nothing readable", async () => {
    const p = await person({ twoStep: false });
    await p.post("two-step/start", { password: "not my password" }).expect(403);
    const { body } = await p.post("two-step/start", { password: PASSWORD }).expect(200);
    expect(body.uri).toContain(`secret=${body.secret}`);
    await p.post("two-step/confirm", { code: "000000" }).expect(422);
    expect((await p.agent.get("/api/auth/me")).body.account.twoStep).toBe(false);
    const on = await p.post("two-step/confirm", { code: totpAt(body.secret, currentStep()) }).expect(200);
    expect(on.headers["cache-control"]).toBe("no-store");
    expect(on.body.recoveryCodes).toHaveLength(10);
    const raw = JSON.stringify(await p.stored());
    expect(raw).not.toContain(body.secret);
    for (const c of on.body.recoveryCodes) expect(raw).not.toContain(c);
    expect(JSON.stringify((await p.agent.get("/api/auth/me")).body)).not.toMatch(/sealed|recovery":|lastStep/);
  });
  it("signs out other devices but not this one", async () => {
    const p = await person({ twoStep: false });
    const other = request.agent(p.app);
    await other.post("/api/auth/signin").send({ email: p.email, password: PASSWORD }).expect(200);
    const { body } = await p.post("two-step/start", { password: PASSWORD });
    await p.post("two-step/confirm", { code: totpAt(body.secret, currentStep()) }).expect(200);
    await other.get("/api/auth/me").expect(401);
    await p.agent.get("/api/auth/me").expect(200);
  });
  it("can't be turned off, or replaced, with the password alone", async () => {
    const p = await person();
    await p.post("two-step/start", { password: PASSWORD }).expect(409);
    await p.post("two-step/off", { password: PASSWORD, code: "" }).expect(403);
    await p.post("recovery-codes", { password: PASSWORD, code: "123" }).expect(403);
    await p.post("two-step/off", { password: PASSWORD, code: totpAt(p.secret, currentStep()) }).expect(200);
    expect((await p.anon("signin", { email: p.email, password: PASSWORD })).body.account.twoStep).toBe(false);
  });
});

describe("signing in with a code", () => {
  it("gives no session until the code is right, and takes each code once", async () => {
    const p = await person();
    const first = await p.anon("signin", { email: p.email, password: PASSWORD });
    expect(first.body).toEqual({ twoStep: true, ticket: expect.any(String) });
    expect(first.headers["set-cookie"]).toBeUndefined();
    await request(p.app).get("/api/auth/me").set("Cookie", `s8_session=${first.body.ticket}`).expect(401); // a ticket isn't a session
    const code = totpAt(p.secret, currentStep());
    const both = await Promise.all([1, 2].map(() => p.anon("signin/code", { ticket: first.body.ticket, code })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]); // the same code twice at once
    expect(both.find((r) => r.status === 200)!.headers["set-cookie"]).toBeDefined();
  });
  it("refuses forged and expired tickets, and tickets from before a password change", async () => {
    const p = await person();
    const ticket = await p.ticket();
    await p.anon("signin/code", { ticket: ticket.slice(0, -3) + "abc", code: p.codes[0] }).expect(401);
    await p.anon("signin/code", { ticket: "", code: p.codes[0] }).expect(401);
    vi.useFakeTimers({ now: Date.now() + 6 * 60_000, toFake: ["Date"] });
    expect((await p.anon("signin/code", { ticket, code: p.codes[0] }).expect(401)).body.restart).toBe(true);
    vi.useRealTimers();
    const older = await p.ticket();
    await p.anon("recover", { email: p.email, code: p.codes[1], newPassword: NEW_PASSWORD }).expect(200);
    await p.anon("signin/code", { ticket: older, code: p.codes[2] }).expect(401);
  });
  it("locks after repeated wrong codes, even for someone who knows the password", async () => {
    const p = await person();
    for (let i = 0; i < 10; i++) await p.anon("signin/code", { ticket: await p.ticket(), code: "000000" }).expect(401);
    await p.anon("signin", { email: p.email, password: PASSWORD }).expect(429);
  });
  it("accepts a recovery code once, however it's typed", async () => {
    const p = await person();
    const typed = p.codes[0].toLowerCase().replaceAll("-", " ");
    const ok = await p.anon("signin/code", { ticket: await p.ticket(), code: typed }).expect(200);
    expect(ok.body).toMatchObject({ usedRecoveryCode: true, account: { recoveryCodesLeft: 9 } });
    await p.anon("signin/code", { ticket: await p.ticket(), code: typed }).expect(401);
  });
  it("still lets people in with a recovery code after SESSION_SECRET is rotated", async () => {
    const before = process.env.SESSION_SECRET;
    try {
      process.env.SESSION_SECRET = "first-secret-0123456789abcdef-0123456789";
      const p = await person();
      process.env.SESSION_SECRET = "second-secret-0123456789abcdef-012345678";
      await p.anon("signin/code", { ticket: await p.ticket(), code: totpAt(p.secret, currentStep()) }).expect(401);
      await p.anon("signin/code", { ticket: await p.ticket(), code: p.codes[0] }).expect(200);
    } finally {
      if (before === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = before;
    }
  });
});

describe("a forgotten password", () => {
  it("is reset with a recovery code, ends every session, and doesn't bypass two-step", async () => {
    const p = await person();
    const reset = await p.anon("recover", { email: p.email.toUpperCase(), code: p.codes[0], newPassword: NEW_PASSWORD }).expect(200);
    expect(reset.headers["set-cookie"]).toBeUndefined();
    await p.agent.get("/api/auth/me").expect(401);
    await p.anon("signin", { email: p.email, password: PASSWORD }).expect(401);
    expect((await p.anon("signin", { email: p.email, password: NEW_PASSWORD }).expect(200)).body.twoStep).toBe(true);
    await p.anon("recover", { email: p.email, code: p.codes[0], newPassword: "yet another passphrase" }).expect(401);
  });
  it("works without two-step, once codes have been issued", async () => {
    const p = await person({ twoStep: false });
    await p.post("recovery-codes", { password: "not my password" }).expect(403);
    const { body } = await p.post("recovery-codes", { password: PASSWORD }).expect(200);
    await p.anon("recover", { email: p.email, code: body.recoveryCodes[3], newPassword: "short" }).expect(422);
    await p.anon("recover", { email: p.email, code: body.recoveryCodes[3], newPassword: NEW_PASSWORD }).expect(200); // a refused password doesn't waste the code
  });
  it("gives the same answer for a wrong code and an unknown email, and an authenticator code won't do", async () => {
    const p = await person();
    const fake = newRecoveryCodes().codes[0];
    const wrong = await p.anon("recover", { email: p.email, code: fake, newPassword: NEW_PASSWORD });
    const unknown = await p.anon("recover", { email: "nobody@acme.example", code: fake, newPassword: NEW_PASSWORD });
    expect([wrong.status, unknown.status]).toEqual([401, 401]);
    expect(wrong.body).toEqual(unknown.body);
    await p.anon("recover", { email: p.email, code: totpAt(p.secret, currentStep()), newPassword: NEW_PASSWORD }).expect(401);
  });
  it("replaces old codes when new ones are made", async () => {
    const p = await person();
    await p.post("recovery-codes", { password: PASSWORD, code: totpAt(p.secret, currentStep()) }).expect(200);
    await p.anon("recover", { email: p.email, code: p.codes[0], newPassword: NEW_PASSWORD }).expect(401);
  });
});
