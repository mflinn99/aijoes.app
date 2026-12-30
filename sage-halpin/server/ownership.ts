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
