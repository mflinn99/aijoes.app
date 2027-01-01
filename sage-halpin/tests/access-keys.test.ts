import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const log = vi.hoisted(() => ({ events: [] as unknown[][] }));
vi.mock("../server/audit.js", () => ({ securityEvent: (_req: unknown, ...rest: unknown[]) => void log.events.push(rest) }));

import { createApp } from "../server/app.js";
import { getStore } from "../server/store.js";
import { loadWorkspace, saveWorkspace } from "../server/workspace.js";

const PASSWORD = "correct horse battery";
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const question = {
  organisation: "Acme", leadName: "Alex Morgan", question: "Expand?", questions: ["Main risk?"],
  people: [{ id: "person-a1", name: "Alex Morgan", role: "CEO", email: "alex@example.com" }],
};
let n = 0;
async function account(app: ReturnType<typeof createApp>) {
  const agent = request.agent(app);
  const email = `keys${Date.now()}${n++}@acme.example`;
  const { body } = await agent.post("/api/auth/signup").send({ name: "Pat Chair", email, password: PASSWORD }).expect(201);
  return { agent, email, id: body.account.id as string };
}

beforeEach(() => void (log.events = []));

describe("replacing access keys", () => {
  it("stops the old keys, opens with the new ones, and touches nobody else's", async () => {
    const app = createApp();
    const a = await account(app), b = await account(app);
    const w = (await a.agent.post("/api/workspaces").send({ name: "Acme" }).expect(201)).body;
    const c = (await a.agent.post("/api/consultations").send(question).expect(201)).body;
    const other = (await b.agent.post("/api/workspaces").send({ name: "Other" }).expect(201)).body;
    const sent = (await a.agent.post(`/api/consultations/${c.id}/invitations`).set(bearer(c.adminToken)).send({})).body;

    const keys = (await a.agent.post("/api/account/access-keys").send({}).expect(200)).body;
    expect(Object.keys(keys.workspaces)).toEqual([w.id]);
    expect(Object.keys(keys.consultations)).toEqual([c.id]);
    for (const [path, old, fresh] of [[`/api/workspaces/${w.id}`, w.adminToken, keys.workspaces[w.id]], [`/api/consultations/${c.id}`, c.adminToken, keys.consultations[c.id]]]) {
      await a.agent.get(path).set(bearer(old)).expect(404);
      await a.agent.get(path).set(bearer(fresh)).expect(200);
      await b.agent.get(path).set(bearer(fresh)).expect(403); // a new key still needs its owner
    }
    await b.agent.get(`/api/workspaces/${other.id}`).set(bearer(other.adminToken)).expect(200);
    // A question can be linked with the new workspace key, not the old one.
    await a.agent.post("/api/consultations").send({ ...question, workspace: { id: w.id, token: w.adminToken } }).expect(400);
    await a.agent.post("/api/consultations").send({ ...question, workspace: { id: w.id, token: keys.workspaces[w.id] } }).expect(201);
    // The link already sent to an invited person still opens.
    expect(sent.invitations).toHaveLength(1);
    await request(app).get(`/api/respond/${sent.invitations[0].token}`).expect(200);
    expect(log.events.at(-1)).toEqual(["access_keys_replaced", a.id, { count: 2 }]);
  });

  it("doesn't bring an old key back when a long job saves the workspace it loaded earlier", async () => {
    const app = createApp();
    const a = await account(app);
    const w = (await a.agent.post("/api/workspaces").send({ name: "Acme" }).expect(201)).body;
    const loadedEarlier = (await loadWorkspace(getStore(), w.id))!;
    const keys = (await a.agent.post("/api/account/access-keys").send({}).expect(200)).body;
    await saveWorkspace(getStore(), loadedEarlier);
    await a.agent.get(`/api/workspaces/${w.id}`).set(bearer(w.adminToken)).expect(404);
    await a.agent.get(`/api/workspaces/${w.id}`).set(bearer(keys.workspaces[w.id])).expect(200);
    // Replacing them again retires the last set, and deleting the workspace removes its key too.
    const again = (await a.agent.post("/api/account/access-keys").send({}).expect(200)).body;
    await a.agent.get(`/api/workspaces/${w.id}`).set(bearer(keys.workspaces[w.id])).expect(404);
    await a.agent.delete(`/api/workspaces/${w.id}`).set(bearer(again.workspaces[w.id])).send({}).expect(204);
    expect(await getStore().list(`w-${w.id}`)).toEqual([]);
  });

  it("needs a session, and a request from this site", async () => {
    const app = createApp();
    const a = await account(app);
    await request(app).post("/api/account/access-keys").send({}).expect(401);
    await a.agent.post("/api/account/access-keys").set("Origin", "https://evil.example").send({}).expect(403);
  });
});

describe("security events", () => {
  it("records each account event by account id, with no email, password or key", async () => {
    const app = createApp();
    const a = await account(app);
    await request(app).post("/api/auth/signin").send({ email: a.email, password: "wrong" }).expect(401);
    await request(app).post("/api/auth/signin").send({ email: "nobody@acme.example", password: "wrong" }).expect(401);
    await request(app).post("/api/auth/recover").send({ email: a.email, code: "nope", newPassword: "a much better passphrase" }).expect(401);
    await a.agent.post("/api/auth/signin").send({ email: a.email, password: PASSWORD }).expect(200);
    await a.agent.post("/api/auth/recovery-codes").send({ password: "wrong" }).expect(403);
    await a.agent.post("/api/auth/recovery-codes").send({ password: PASSWORD }).expect(200);
    await a.agent.post("/api/auth/password").send({ currentPassword: PASSWORD, newPassword: "a much better passphrase" }).expect(200);
    await a.agent.post("/api/auth/signout").send({}).expect(200);
    await a.agent.post("/api/auth/signin").send({ email: a.email, password: "a much better passphrase" }).expect(200);
    await a.agent.post("/api/auth/signout-everywhere").send({}).expect(200);
    await a.agent.post("/api/auth/signin").send({ email: a.email, password: "a much better passphrase" }).expect(200);
    await a.agent.delete("/api/account").send({ password: "a much better passphrase" }).expect(200);
    expect(log.events.map(([event, id]) => [event, id === null ? null : id === a.id])).toEqual([
      ["account_created", true], ["sign_in_failed", true], ["sign_in_failed", null], ["password_recovery_failed", true],
      ["signed_in", true], ["password_check_failed", true], ["recovery_codes_replaced", true], ["password_changed", true],
      ["signed_out", true], ["signed_in", true], ["signed_out_everywhere", true], ["signed_in", true], ["account_deleted", true],
    ]);
    expect(JSON.stringify(log.events)).not.toMatch(/acme\.example|passphrase|horse/);
  });
});
