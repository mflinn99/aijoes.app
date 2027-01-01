import { useState } from "react";
import { Button } from "@/components/ui/button";
import { replaceAccessKeys } from "@/lib/account";

// Replaces the access keys on the account's workspace and board questions. The
// page reloads afterwards, because parts of it still hold the old key.

const NOTE = "sentinel8_keys_note";

function takeNote(): string {
  try {
    const note = sessionStorage.getItem(NOTE) ?? "";
    sessionStorage.removeItem(NOTE);
    return note;
  } catch {
    return "";
  }
}

export function AccessKeys() {
  const [note] = useState(takeNote);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function replace() {
    setBusy(true);
    setError("");
    try {
      const { replaced, left } = await replaceAccessKeys();
      const done = replaced === 0 ? "There were no access keys to replace." : `Access keys replaced: ${replaced}. The old ones no longer work.`;
      const rest = left > 0 ? ` Not replaced: ${left}. They have expired, or haven't been opened since you signed in. Open any you still need, then replace the keys again.` : "";
      try {
        sessionStorage.setItem(NOTE, done + rest);
      } catch {
        // No session storage: the keys are still replaced.
      }
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Please try again.");
      setBusy(false);
    }
  }

  return (
    <div className="mt-6 max-w-3xl" data-testid="access-keys">
      <h3 className="text-base font-semibold">Access keys</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        Your workspace and each board question have a secret key, saved in your account. Replace them if you think someone has copied one. On your other devices, refresh Sentinel8 afterwards. Questionnaire links you've already sent keep working.
      </p>
      <Button variant="outline" className="mt-3" disabled={busy} onClick={() => void replace()} data-testid="button-replace-keys">
        {busy ? "Replacing…" : "Replace access keys"}
      </Button>
      {note && <p role="status" className="mt-2 text-sm text-emerald-700">{note}</p>}
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
    </div>
  );
}
