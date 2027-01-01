import type { Request } from "express";

// A record of account security events, written to the app's log. It holds the
// event, the account's id and the request id: never an email address, password,
// code, key or IP address. A failed attempt on an unknown account has no id.

export type SecurityEvent =
  | "account_created"
  | "account_deleted"
  | "signed_in"
  | "sign_in_failed"
  | "sign_in_locked"
  | "second_step_failed"
  | "signed_out"
  | "signed_out_everywhere"
  | "password_changed"
  | "password_recovered"
  | "password_recovery_failed"
  | "password_check_failed"
  | "two_step_on"
  | "two_step_off"
  | "recovery_codes_replaced"
  | "access_keys_replaced";

export function securityEvent(req: Request, event: SecurityEvent, accountId: string | null, detail: { count?: number; method?: "password" | "app" | "recovery" } = {}): void {
  const failed = /failed|locked/.test(event);
  req.log[failed ? "warn" : "info"]({ security: { event, accountId, ...detail } }, "security event");
}
