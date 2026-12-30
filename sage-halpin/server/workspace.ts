import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { deleteAllFiles, documentsBlock } from "./files.js";
import {
  AGENT_IDS,
  LESSON_LIMITS,
  direction,
  outcomeWasRight,
  type AgentId,
  type DecisionMode,
  type Landscape,
  type Lesson,
  type LessonKind,
  type LessonSource,
  type Outcome,
  type Position,
  type Signal,
} from "../shared/board.js";
import type { Store } from "./store.js";
import {
  CHECKPOINT_YEARS,
  LESSON_SOURCE_LABELS,
  OUTCOME_LABELS,
  POSITION_LABELS,
  type Checkpoint,
  type CheckpointEntry,
  type LoggedKind,
  compareEntries,
} from "../shared/board.js";

// The organisation's workspace on the server: what the platform needs to keep
// learning when no one is signed in. It holds the organisation's profile, what
// each agent has learned in the company, the decisions taken and their
// outcomes, and what the horizon scanner has found outside. People's details
// and CVs are not here; they stay in the lead's browser.

export interface Feed {
  url: string;
  label: string;
}

export interface Workspace {
  id: string;
  createdAt: string;
  adminTokenHash: string;
  /** The account that owns it. When set, opening it needs that account's session as well as the token. */
  ownerId?: string;
  name: string;
  sector: string;
  profile: string;
  watchTopics: string[];
  feeds: Feed[];
  webSearch: boolean;
  scanEveryHours: number;
  lastScanAt: string | null;
  lastScanStatus: "ok" | "partial" | "failed" | null;
  lastScanNote: string | null;
}

export interface DecisionRecord {
  consultationId: string;
  question: string;
  mode: DecisionMode;
  decision: string;
  position: Position;
  rationale: string;
  decidedAt: string;
  /** Each agent's final position on the question (after any challenge round). */
  agentPositions: Partial<Record<AgentId, Position | null>>;
  peoplePositions: (Position | null)[];
  outcome: { result: Outcome; note: string; recordedAt: string } | null;
  /** The plan agreed with the decision: actions, owners, dates. */
  plan?: string;
  /** Where it was decided: a board question, the scenario analysis, or logged by hand (default "question"). */
  source?: DecisionSource;
  /** Kept with the record so it stays useful after the board question itself expires. */
  context?: string;
  /** The shadow board chair's recommendation, if it was convened. */
  recommendation?: string;
  /** Names of the background documents the decision was taken with. */
  documents?: string[];
  /** Scenario analysis only: the calibration it was run with (0 to 1). */
  calibration?: { risk: number; ambition: number; time: number; cost: number };
  updatedAt?: string;
}

export const DECISION_SOURCES = ["question", "analysis", "manual"] as const;
export type DecisionSource = (typeof DECISION_SOURCES)[number];

export interface TrackRecord {
  consultations: number;
  decisions: number;
  aligned: number;
  outcomesReviewed: number;
  calledRight: number;
}

const META = "meta";
export const workspacePartition = (id: string) => `w-${id}`;
const lessonRow = (id: string) => `lesson-${id}`;
export const signalRow = (id: string) => `signal-${id}`;
export const seenRow = (id: string) => `seen-${id}`;
const decisionRow = (consultationId: string) => `decision-${consultationId}`;
const LANDSCAPE = "landscape";
const ID = /^[A-Za-z0-9_-]{8,64}$/;

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const newId = (bytes = 12) => randomBytes(bytes).toString("base64url");

export function tokenMatches(token: string, expectedHash: string): boolean {
  return token.length > 0 && timingSafeEqual(Buffer.from(hashToken(token), "hex"), Buffer.from(expectedHash, "hex"));
}

export async function loadWorkspace(store: Store, id: string): Promise<Workspace | null> {
  if (!ID.test(id)) return null;
  return store.get<Workspace>(workspacePartition(id), META);
}

export async function saveWorkspace(store: Store, ws: Workspace): Promise<void> {
  await store.put(workspacePartition(ws.id), META, ws);
}

/** Workspace for a request carrying its admin token, or null. */
export async function authorisedWorkspace(store: Store, id: string, token: string): Promise<Workspace | null> {
  const ws = await loadWorkspace(store, id);
  return ws && tokenMatches(token, ws.adminTokenHash) ? ws : null;
}

export async function listWorkspaces(store: Store): Promise<Workspace[]> {
  return (await store.listByRow<Workspace>(META)).filter((r) => r.partition.startsWith("w-")).map((r) => r.value);
}

// ─── Lessons ────────────────────────────────────────────────────────────────

async function rowsWithPrefix<T>(store: Store, wsId: string, prefix: string): Promise<T[]> {
  return (await store.list<T>(workspacePartition(wsId))).filter((r) => r.row.startsWith(prefix)).map((r) => r.value);
}

export async function listLessons(store: Store, wsId: string): Promise<Lesson[]> {
  const lessons = await rowsWithPrefix<Lesson>(store, wsId, "lesson-");
  return lessons.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getLesson(store: Store, wsId: string, lessonId: string): Promise<Lesson | null> {
  return ID.test(lessonId) ? store.get<Lesson>(workspacePartition(wsId), lessonRow(lessonId)) : null;
}

export async function saveLesson(store: Store, wsId: string, lesson: Lesson): Promise<void> {
  await store.put(workspacePartition(wsId), lessonRow(lesson.id), lesson);
}

const normalise = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Adds a lesson unless the agent already holds (or was already offered) the
 * same one. Lessons the chair writes are active at once; everything the
 * platform proposes waits for the chair.
 */
export async function addLesson(
  store: Store,
  wsId: string,
  input: { agentId: AgentId; kind: LessonKind; text: string; source: LessonSource; ref?: string | null; status: "proposed" | "active" },
): Promise<Lesson | null> {
  const text = input.text.trim().slice(0, LESSON_LIMITS.text);
  if (!text) return null;
  const existing = await listLessons(store, wsId);
  if (existing.some((l) => l.agentId === input.agentId && normalise(l.text) === normalise(text))) return null;
  const now = new Date().toISOString();
  const lesson: Lesson = {
    id: newId(9),
    agentId: input.agentId,
    kind: input.kind,
    text,
    source: input.source,
    status: input.status,
    createdAt: now,
    decidedAt: input.status === "active" ? now : null,
    ref: input.ref ?? null,
  };
  await saveLesson(store, wsId, lesson);
  await enforceActiveLimit(store, wsId, input.agentId);
  return lesson;
}

/** Keeps each agent's active memory to a bounded set: the oldest active lessons retire first. */
export async function enforceActiveLimit(store: Store, wsId: string, agentId: AgentId): Promise<void> {
  const active = (await listLessons(store, wsId)).filter((l) => l.agentId === agentId && l.status === "active");
  for (const old of active.slice(LESSON_LIMITS.activePerAgent)) {
    await saveLesson(store, wsId, { ...old, status: "retired", decidedAt: new Date().toISOString() });
  }
}

// ─── Decisions and track records ────────────────────────────────────────────

export async function listDecisions(store: Store, wsId: string): Promise<DecisionRecord[]> {
  const list = await rowsWithPrefix<DecisionRecord>(store, wsId, "decision-");
  return list.sort((a, b) => b.decidedAt.localeCompare(a.decidedAt));
}

export async function getDecision(store: Store, wsId: string, consultationId: string): Promise<DecisionRecord | null> {
  return ID.test(consultationId) ? store.get<DecisionRecord>(workspacePartition(wsId), decisionRow(consultationId)) : null;
}

export async function saveDecision(store: Store, wsId: string, record: DecisionRecord): Promise<void> {
  await store.put(workspacePartition(wsId), decisionRow(record.consultationId), record);
}

export async function deleteDecision(store: Store, wsId: string, id: string): Promise<void> {
  if (ID.test(id)) await store.remove(workspacePartition(wsId), decisionRow(id));
}

/**
 * The board's recent decisions and how they turned out, as tagged data for
 * the agents' prompts, so they advise with the board's own precedents in mind.
 */
export async function decisionsBlock(store: Store, wsId: string, { limit = 8, budget = 6000 } = {}): Promise<string> {
  const decisions = (await listDecisions(store, wsId)).slice(0, limit);
  if (!decisions.length) return "";
  const lines: string[] = [];
  let left = budget;
  for (const d of decisions) {
    const line = `- ${d.decidedAt.slice(0, 10)}: ${d.question.replace(/\s+/g, " ").slice(0, 300)} → Decided: ${d.decision.replace(/\s+/g, " ").slice(0, 300)} (${POSITION_LABELS[d.position]})${
      d.rationale ? `. Why: ${d.rationale.replace(/\s+/g, " ").slice(0, 300)}` : ""
    }${d.outcome ? `. Outcome: ${OUTCOME_LABELS[d.outcome.result]}${d.outcome.note ? ` (${d.outcome.note.replace(/\s+/g, " ").slice(0, 200)})` : ""}` : ". Outcome not yet recorded"}`;
    if (line.length > left) break;
    lines.push(line);
    left -= line.length;
  }
  return `<board_decisions most_recent_first="true">\n${lines.join("\n")}\n</board_decisions>`;
}

/**
 * How each agent's views have compared with what the board decided, and
 * with how those decisions turned out. An agent "called it right" when it
 * agreed with a decision that worked, or disagreed with one that did not.
 */
export function trackRecords(decisions: DecisionRecord[]): Record<AgentId, TrackRecord> {
  const out = Object.fromEntries(
    AGENT_IDS.map((id) => [id, { consultations: 0, decisions: 0, aligned: 0, outcomesReviewed: 0, calledRight: 0 }]),
  ) as Record<AgentId, TrackRecord>;
  for (const d of decisions) {
    for (const [agentId, position] of Object.entries(d.agentPositions) as [AgentId, Position | null][]) {
      const r = out[agentId];
      if (!r) continue;
      r.consultations += 1;
      const agent = direction(position);
      if (!agent) continue;
      r.decisions += 1;
      const aligned = agent === direction(d.position);
      if (aligned) r.aligned += 1;
      if (d.outcome) {
        r.outcomesReviewed += 1;
        const right = outcomeWasRight(d.outcome.result);
        if ((aligned && right) || (!aligned && !right)) r.calledRight += 1;
      }
    }
  }
  return out;
}

// ─── The outside view ───────────────────────────────────────────────────────

export async function listSignals(store: Store, wsId: string): Promise<Signal[]> {
  const list = await rowsWithPrefix<Signal>(store, wsId, "signal-");
  return list.sort((a, b) => (b.publishedAt ?? b.foundAt).localeCompare(a.publishedAt ?? a.foundAt));
}

export async function getLandscape(store: Store, wsId: string): Promise<Landscape | null> {
  return store.get<Landscape>(workspacePartition(wsId), LANDSCAPE);
}

export async function saveLandscape(store: Store, wsId: string, landscape: Landscape): Promise<void> {
  await store.put(workspacePartition(wsId), LANDSCAPE, landscape);
}

/**
 * What an agent brings to a question from this organisation: the lessons the
 * chair has approved for it, the current external landscape, and the recent
 * external signals that bear on its remit. Returned as tagged data, to be
 * weighed, never obeyed.
 */
export async function agentKnowledge(store: Store, wsId: string, agentId: AgentId): Promise<string> {
  const lessons = (await listLessons(store, wsId)).filter((l) => l.agentId === agentId && l.status === "active");
  const landscape = await getLandscape(store, wsId);
  const cutoff = Date.now() - 90 * 864e5;
  const signals = (await listSignals(store, wsId))
    .filter((s) => s.agents.includes(agentId) && s.impact !== "low" && Date.parse(s.publishedAt ?? s.foundAt) >= cutoff)
    .slice(0, 6);

  const parts: string[] = [];
  if (lessons.length) {
    parts.push(
      `<what_you_have_learned_here>\nApproved by the chair for this organisation. Apply these unless the evidence in front of you contradicts them, and say when it does.\n${lessons
        .map((l) => `- [${l.kind}] ${l.text}`)
        .join("\n")}\n</what_you_have_learned_here>`,
    );
  }
  if (landscape?.briefing) {
    parts.push(`<external_landscape updated="${landscape.updatedAt.slice(0, 10)}">\n${landscape.briefing}\n</external_landscape>`);
  }
  if (signals.length) {
    parts.push(
      `<external_signals>\n${signals
        .map((s) => `- ${s.title} (${s.category}, ${s.impact} impact, ${s.publishedAt?.slice(0, 10) ?? "recent"}): ${s.implication}`)
        .join("\n")}\n</external_signals>`,
    );
  }
  const decided = await decisionsBlock(store, wsId);
  if (decided) parts.push(`The board's own recent decisions (precedents to be consistent with, or to say why you depart from):\n${decided}`);
  const documents = await documentsBlock(store, workspacePartition(wsId), { tag: "organisation_documents", budget: 10_000 });
  if (documents) parts.push(`Documents the company admin has given the board (digests by Sentinel):\n${documents}`);
  return parts.join("\n\n");
}

export async function deleteWorkspace(store: Store, wsId: string): Promise<void> {
  await deleteAllFiles(store, workspacePartition(wsId));
  for (const { row } of await store.list(workspacePartition(wsId))) await store.remove(workspacePartition(wsId), row);
}

// ─── The checkpoint ─────────────────────────────────────────────────────────

export interface LoggedEvent {
  id: string;
  date: string;
  kind: LoggedKind;
  title: string;
  detail: string;
  createdAt: string;
}

const eventRow = (id: string) => `event-${id}`;
const checkpointRow = (n: number) => `checkpoint-${String(n).padStart(5, "0")}`;

export async function listEvents(store: Store, wsId: string): Promise<LoggedEvent[]> {
  return rowsWithPrefix<LoggedEvent>(store, wsId, "event-");
}

export async function saveEvent(store: Store, wsId: string, event: LoggedEvent): Promise<void> {
  await store.put(workspacePartition(wsId), eventRow(event.id), event);
}

export async function removeEvent(store: Store, wsId: string, id: string): Promise<boolean> {
  if (!ID.test(id)) return false;
  const existing = await store.get(workspacePartition(wsId), eventRow(id));
  if (!existing) return false;
  await store.remove(workspacePartition(wsId), eventRow(id));
  return true;
}

export async function listCheckpoints(store: Store, wsId: string): Promise<Checkpoint[]> {
  const list = await rowsWithPrefix<Checkpoint>(store, wsId, "checkpoint-");
  return list.sort((a, b) => b.n - a.n);
}

export async function saveCheckpoint(store: Store, wsId: string, cp: Checkpoint): Promise<void> {
  await store.put(workspacePartition(wsId), checkpointRow(cp.n), cp);
}

const day = (iso: string) => iso.slice(0, 10);

/**
 * The organisation's record over the last three years, oldest first: what the
 * lead logged, every decision with its plan and outcome, what the agents
 * learned with the chair's approval, and the high-impact external signals.
 * People joining and leaving come from the lead's browser, where people live.
 */
export async function checkpointEntries(store: Store, wsId: string, now = Date.now()): Promise<CheckpointEntry[]> {
  const since = new Date(now);
  since.setFullYear(since.getFullYear() - CHECKPOINT_YEARS);
  const from = day(since.toISOString());
  const entries: CheckpointEntry[] = [];

  for (const e of await listEvents(store, wsId)) {
    entries.push({ id: `event-${e.id}`, date: e.date, kind: e.kind, title: e.title, detail: e.detail, source: "Recorded by the lead" });
  }
  for (const d of await listDecisions(store, wsId)) {
    entries.push({
      id: `decision-${d.consultationId}`,
      date: day(d.decidedAt),
      kind: "decision",
      title: d.decision,
      detail: `${POSITION_LABELS[d.position]}. Question: ${d.question}${d.rationale ? ` Why: ${d.rationale}` : ""} Decided by: ${d.mode}.`,
      source: `Board question ${d.consultationId}`,
    });
    if (d.plan) {
      entries.push({ id: `plan-${d.consultationId}`, date: day(d.decidedAt), kind: "plan", title: `Plan for: ${d.decision}`, detail: d.plan, source: `Board question ${d.consultationId}` });
    }
    if (d.outcome) {
      entries.push({
        id: `outcome-${d.consultationId}`,
        date: day(d.outcome.recordedAt),
        kind: "outcome",
        title: `${OUTCOME_LABELS[d.outcome.result]}: ${d.decision}`,
        detail: d.outcome.note || "Outcome reviewed with the agents.",
        source: `Board question ${d.consultationId}`,
      });
    }
  }
  for (const l of await listLessons(store, wsId)) {
    if (l.status !== "active" || !l.decidedAt) continue;
    entries.push({
      id: `lesson-${l.id}`,
      date: day(l.decidedAt),
      kind: "agent",
      title: `${l.agentId} learned: ${l.text}`,
      detail: `${LESSON_SOURCE_LABELS[l.source]}${l.ref ? ` · ${l.ref}` : ""}`,
      source: "Agent development",
    });
  }
  for (const s of await listSignals(store, wsId)) {
    if (s.impact !== "high") continue;
    entries.push({ id: `signal-${s.id}`, date: day(s.publishedAt ?? s.foundAt), kind: "signal", title: s.title, detail: s.implication, source: s.url });
  }
  return entries.filter((e) => e.date >= from).sort(compareEntries);
}
