import { describe, it, expect } from "vitest";
import request from "supertest";
import { createApp } from "../server/app.js";

// Tenant isolation: one organisation's credentials never open another's data.
// Each workspace and consultation is reached only with its own admin token;
// any other token, including another tenant's valid one, gets the same 404 as
// a workspace that doesn't exist.

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

async function workspace(app: ReturnType<typeof createApp>, name: string) {
  const res = await request(app).post("/api/workspaces").send({ name, sector: "Instruments", profile: "120 people." }).expect(201);
  return { id: res.body.id as string, token: res.body.adminToken as string };
}

describe("tenant isolation", () => {
  it("refuses another tenant's workspace token on every workspace route", async () => {
    const app = createApp();
    const a = await workspace(app, "Tenant A");
    const b = await workspace(app, "Tenant B");
    const routes: Array<[method: "get" | "put" | "delete" | "post", path: string]> = [
      ["get", ""], ["put", ""], ["get", "/agents"], ["get", "/decisions"], ["get", "/horizon"], ["get", "/checkpoint"],
      ["post", "/events"], ["post", "/horizon/scan"], ["delete", ""],
    ];
    for (const [method, path] of routes) {
      const res = await request(app)[method](`/api/workspaces/${b.id}${path}`).set(bearer(a.token)).send({ name: "hijack" });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    // Tenant B is untouched and still opens with its own token.
    const own = await request(app).get(`/api/workspaces/${b.id}`).set(bearer(b.token)).expect(200);
    expect(own.body.name ?? own.body.workspace?.name).toBe("Tenant B");
    expect(JSON.stringify(own.body)).not.toContain("adminTokenHash");
  });

  it("refuses another tenant's consultation token, and won't link a consultation to a workspace it can't open", async () => {
    const app = createApp();
    const body = {
      organisation: "Tenant A", leadName: "Alex Morgan", question: "Expand?", context: "", dueDate: "2026-12-01",
      questions: ["Main risk?"], people: [{ id: "person-a1", name: "Alex Morgan", role: "CEO", email: "alex@example.com" }],
    };
    const a = (await request(app).post("/api/consultations").send(body).expect(201)).body;
    const b = (await request(app).post("/api/consultations").send({ ...body, organisation: "Tenant B" }).expect(201)).body;
    await request(app).get(`/api/consultations/${b.id}`).set(bearer(a.adminToken)).expect(404);
    await request(app).post(`/api/consultations/${b.id}/close`).set(bearer(a.adminToken)).send({}).expect(404);
    await request(app).delete(`/api/consultations/${b.id}`).set(bearer(a.adminToken)).send({}).expect(404);
    await request(app).get(`/api/consultations/${b.id}`).set(bearer(b.adminToken)).expect(200);

    const victim = await workspace(app, "Victim");
    const linked = await request(app).post("/api/consultations").send({ ...body, workspace: { id: victim.id, token: "guessed-token" } });
    expect(linked.status).toBe(400);
    expect(linked.body.error).toBe("workspace not found");
  });
});

describe("ownership", () => {
  const PASSWORD = "correct horse battery";
  let n = 0;
  async function account(app: ReturnType<typeof createApp>) {
    const agent = request.agent(app);
    const email = `owner${Date.now()}${n++}@acme.example`;
    await agent.post("/api/auth/signup").send({ name: "Pat Chair", email, password: PASSWORD }).expect(201);
    return { agent, email };
  }
  const question = {
    organisation: "Acme", leadName: "Alex Morgan", question: "Expand?", questions: ["Main risk?"],
    people: [{ id: "person-a1", name: "Alex Morgan", role: "CEO", email: "alex@example.com" }],
  };

  it("needs the owner's session as well as the token, for every route", async () => {
    const app = createApp();
    const a = await account(app), b = await account(app);
    const w = (await a.agent.post("/api/workspaces").send({ name: "Acme" }).expect(201)).body;
    const c = (await a.agent.post("/api/consultations").send({ ...question, workspace: { id: w.id, token: w.adminToken } }).expect(201)).body;
    expect(JSON.stringify(w)).not.toContain("ownerId");
    for (const [path, token] of [[`/api/workspaces/${w.id}`, w.adminToken], [`/api/workspaces/${w.id}/decisions`, w.adminToken], [`/api/workspaces/${w.id}/files`, w.adminToken], [`/api/consultations/${c.id}`, c.adminToken], [`/api/consultations/${c.id}/files`, c.adminToken]]) {
      await request(app).get(path).set(bearer(token)).expect(403); // a leaked token, signed out
      await b.agent.get(path).set(bearer(token)).expect(403); // a leaked token, another account
      await a.agent.get(path).expect(404); // the owner without the token
      await a.agent.get(path).set(bearer(token)).expect(200);
    }
    await b.agent.delete(`/api/workspaces/${w.id}`).set(bearer(w.adminToken)).send({}).expect(403);
    await b.agent.post("/api/consultations").send({ ...question, workspace: { id: w.id, token: w.adminToken } }).expect(400);
  });

  it("gives an unowned record to the first account that opens it, and keeps it theirs", async () => {
    const app = createApp();
    const w = await workspace(app, "Made while signed out");
    await request(app).get(`/api/workspaces/${w.id}`).set(bearer(w.token)).expect(200);
    const a = await account(app), b = await account(app);
    await a.agent.get(`/api/workspaces/${w.id}`).expect(404); // no token, no claim
    await a.agent.get(`/api/workspaces/${w.id}`).set(bearer(w.token)).expect(200);
    await request(app).get(`/api/workspaces/${w.id}`).set(bearer(w.token)).expect(403);
    await b.agent.get(`/api/workspaces/${w.id}`).set(bearer(w.token)).expect(403);
    await a.agent.put(`/api/workspaces/${w.id}`).set(bearer(w.token)).send({ sector: "Rail" }).expect(200);
    await request(app).get(`/api/workspaces/${w.id}`).set(bearer(w.token)).expect(403); // still owned after an update
  });

  it("stops at sign-out, but questionnaire links keep working", async () => {
    const app = createApp();
    const a = await account(app);
    const c = (await a.agent.post("/api/consultations").send(question).expect(201)).body;
    const invite = await a.agent.post(`/api/consultations/${c.id}/invitations`).set(bearer(c.adminToken)).send({ personIds: ["person-a1"] }).expect(200);
    await a.agent.post("/api/auth/signout").send({}).expect(200);
    await a.agent.get(`/api/consultations/${c.id}`).set(bearer(c.adminToken)).expect(403);
    await request(app).get(`/api/respond/${invite.body.invitations[0].token}`).expect(200);
  });

  it("deletes an account's workspaces and questions with the account, and nobody else's", async () => {
    const app = createApp();
    const a = await account(app), b = await account(app);
    const mine = (await a.agent.post("/api/workspaces").send({ name: "Mine" }).expect(201)).body;
    const asked = (await a.agent.post("/api/consultations").send(question).expect(201)).body;
    const theirs = (await b.agent.post("/api/workspaces").send({ name: "Theirs" }).expect(201)).body;
    await a.agent.delete("/api/account").send({ password: PASSWORD }).expect(200);
    await request(app).get(`/api/workspaces/${mine.id}`).set(bearer(mine.adminToken)).expect(404);
    await request(app).get(`/api/consultations/${asked.id}`).set(bearer(asked.adminToken)).expect(404);
    await b.agent.get(`/api/workspaces/${theirs.id}`).set(bearer(theirs.adminToken)).expect(200);
  });

  it("can require an account before anything is stored or sent to the AI", async () => {
    process.env.REQUIRE_ACCOUNT = "on";
    try {
      const app = createApp();
      for (const [path, body] of [["/api/workspaces", { name: "X" }], ["/api/consultations", question], ["/api/consultations/questionnaire", { question: "Expand?" }], ["/api/boardroom/chat", {}], ["/api/boardroom/analysis", {}]] as const) {
        await request(app).post(path).send(body).expect(401);
      }
      await (await account(app)).agent.post("/api/workspaces").send({ name: "X" }).expect(201);
    } finally {
      delete process.env.REQUIRE_ACCOUNT;
    }
  });
});
