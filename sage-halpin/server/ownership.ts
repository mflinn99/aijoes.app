import { replaceKey } from "./access-keys.js";
import { purgeConsultation, type Consultation } from "./routes/consultations.js";
import type { Store } from "./store.js";
import { deleteWorkspace, type Workspace } from "./workspace.js";

/** Deletes every workspace and board question an account owns, with their files and answers. */
export async function deleteOwnedRecords(store: Store, accountId: string): Promise<number> {
  let removed = 0;
  for (const { partition, value } of await store.listByRow<{ id: string; ownerId?: string }>("meta")) {
    if (value.ownerId !== accountId) continue;
    if (partition.startsWith("w-")) await deleteWorkspace(store, (value as Workspace).id);
    else if (partition.startsWith("c-")) await purgeConsultation(store, value as Consultation);
    else continue;
    removed += 1;
  }
  return removed;
}

export interface ReplacedKeys {
  workspaces: Record<string, string>;
  consultations: Record<string, string>;
}

/**
 * New access keys for everything an account owns. It needs only the owner's
 * session, not the old keys, so it also repairs a browser whose saved keys are
 * out of date. Questionnaire links sent to other people are not affected.
 */
export async function replaceOwnedKeys(store: Store, accountId: string, now = Date.now()): Promise<ReplacedKeys> {
  const out: ReplacedKeys = { workspaces: {}, consultations: {} };
  for (const { partition, value } of await store.listByRow<{ id: string; ownerId?: string; expiresAt?: string }>("meta")) {
    if (value.ownerId !== accountId) continue;
    if (partition.startsWith("w-")) out.workspaces[value.id] = await replaceKey(store, partition);
    else if (partition.startsWith("c-") && Date.parse(value.expiresAt ?? "") > now) out.consultations[value.id] = await replaceKey(store, partition);
  }
  return out;
}
