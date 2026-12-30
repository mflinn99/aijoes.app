import { useState, type FormEvent } from "react";
import { encode } from "uqr";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAccount } from "@/components/AccountProvider";
import { AccountError, confirmTwoStep, newRecoveryCodes, startTwoStep, turnOffTwoStep } from "@/lib/account";

// Two-step sign-in with an authenticator app, and recovery codes. The QR code
// is drawn here, in the browser: the secret is never sent to another service.

type Step = null | "start" | "scan" | "codes" | "off" | "renew";

function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { border: 3 });
  const path = data.flatMap((row, y) => row.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ""))).join("");
  return (
    <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code for your authenticator app" className="h-52 w-52 rounded border border-border bg-white" shapeRendering="crispEdges">
      <path d={path} fill="#000" />
    </svg>
  );
}

export function TwoStep() {
  const { account, setAccount } = useAccount();
  const [step, setStep] = useState<Step>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  if (!account) return null;
  const on = account.twoStep;

  function go(next: Step) {
    setStep(next);
    setPassword("");
    setCode("");
    setError("");
    setNote("");
    setCopied(false);
    if (next !== "scan") setSetup(null);
    if (next !== "codes") setCodes([]);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (step === "start") {
        const started = await startTwoStep(password);
        go("scan");
        setSetup(started);
      } else if (step === "scan" || step === "renew") {
        const done = step === "scan" ? await confirmTwoStep(code) : await newRecoveryCodes(password, code);
        setAccount(done.account);
        go("codes");
        setCodes(done.recoveryCodes);
      } else if (step === "off") {
        setAccount((await turnOffTwoStep(password, code)).account);
        go(null);
        setNote("Two-step sign-in is off. Your recovery codes still work for a forgotten password.");
      }
    } catch (err) {
      setError(err instanceof AccountError ? err.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const passwordField = (
    <div className="grid gap-1.5">
      <Label htmlFor="two-step-password">Your password</Label>
      <Input id="two-step-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
    </div>
  );
  const codeField = (label: string) => (
    <div className="grid gap-1.5">
      <Label htmlFor="two-step-code">{label}</Label>
      <Input id="two-step-code" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} maxLength={40} value={code} onChange={(e) => setCode(e.target.value)} required />
    </div>
  );
  const buttons = (label: string) => (
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={busy}>{busy ? "Please wait…" : label}</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={() => go(null)}>Cancel</Button>
    </div>
  );

  return (
    <div className="mt-8 max-w-xl" data-testid="two-step">
      <h3 className="text-base font-semibold">Two-step sign-in {on ? "is on" : "is off"}</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        {on
          ? `Signing in needs your password and a code from your app. You have ${account.recoveryCodesLeft} recovery code${account.recoveryCodesLeft === 1 ? "" : "s"} left.`
          : "Add a code from an app such as Microsoft Authenticator, so a stolen password isn't enough to get in."}
      </p>
      {on && account.recoveryCodesLeft <= 2 && step === null && <p className="mt-2 text-sm font-semibold text-destructive">You're running low on recovery codes. Get new ones now.</p>}

      {step === null && (
        <div className="mt-3 flex flex-wrap gap-2">
          {on ? <Button variant="outline" onClick={() => go("off")}>Turn off</Button> : <Button onClick={() => go("start")}>Set up two-step sign-in</Button>}
          <Button variant="outline" onClick={() => go("renew")}>{account.recoveryCodesLeft ? "Get new recovery codes" : "Get recovery codes"}</Button>
        </div>
      )}

      {step === "codes" ? (
        <div className="mt-4 grid gap-3" role="status">
          <p className="text-sm font-semibold">Save these recovery codes now. We won't show them again.</p>
          <p className="text-sm text-muted-foreground">Each one works once: to sign in without your phone, or to reset a forgotten password. Keep them somewhere safe and separate from your password.</p>
          <ul className="grid gap-1 rounded border border-border bg-muted p-4 font-mono text-sm sm:grid-cols-2" data-testid="recovery-codes">{codes.map((c) => <li key={c}>{c}</li>)}</ul>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={async () => { try { await navigator.clipboard.writeText(codes.join("\n")); setCopied(true); } catch { setError("Copying is blocked in this browser. Select the codes and copy them."); } }}>{copied ? "Copied" : "Copy codes"}</Button>
            <Button onClick={() => go(null)}>I've saved them</Button>
          </div>
        </div>
      ) : step && (
        <form onSubmit={submit} className="mt-4 grid max-w-md gap-4">
          {step === "start" && <>{passwordField}{buttons("Continue")}</>}
          {step === "scan" && setup && (
            <>
              <p className="text-sm">Scan this with your authenticator app, then enter the 6-digit code it shows.</p>
              <QrCode text={setup.uri} />
              <p className="text-sm text-muted-foreground">Can't scan it? Type this key into the app: <span className="break-all font-mono text-foreground" data-testid="totp-secret">{setup.secret}</span></p>
              {codeField("6-digit code")}
              {buttons("Turn on")}
            </>
          )}
          {step === "off" && <>{passwordField}{codeField("Code from your app, or a recovery code")}{buttons("Turn off two-step sign-in")}</>}
          {step === "renew" && (
            <>
              <p className="text-sm">{account.recoveryCodesLeft ? "Your old codes will stop working." : "Recovery codes let you reset a forgotten password."}</p>
              {passwordField}
              {on && codeField("Code from your app")}
              {buttons("Get codes")}
            </>
          )}
        </form>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
      {note && <p role="status" className="mt-3 text-sm text-emerald-700">{note}</p>}
    </div>
  );
}
