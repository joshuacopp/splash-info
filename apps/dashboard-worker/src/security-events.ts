// Failed sign-in / failed authenticator-code recorder (2026-12-07).
//
// Supabase Auth logs successful logins in auth.audit_log_entries but never a
// failed password attempt, so the security health check (splash-forms,
// src/security-health/) would have nothing to count. Every refusal on the
// login path writes one row to public.security_events here.
//
// Fire-and-forget through ctx.waitUntil: it never delays or changes the
// response, and a failed write is logged and dropped. Recording is
// observability -- a Supabase blip must not stop anyone signing in.

export type SecurityEventKind =
  | "login_failed"
  | "login_throttled"
  | "turnstile_failed"
  | "mfa_failed"
  | "mfa_throttled";

export interface SecurityEventEnv {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_KEY: string;
}

export interface SecurityEvent {
  kind: SecurityEventKind;
  email?: string | null;
  userId?: string | null;
  ip?: string | null;
  detail?: string | null;
}

export function recordSecurityEvent(
  env: SecurityEventEnv,
  ctx: ExecutionContext,
  event: SecurityEvent
): void {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return;
  const body = {
    kind: event.kind,
    // Capped: these are attacker-controlled strings.
    email: event.email ? event.email.trim().toLowerCase().slice(0, 320) : null,
    user_id: event.userId ?? null,
    ip: event.ip ? event.ip.slice(0, 64) : null,
    detail: event.detail ? event.detail.slice(0, 200) : null
  };
  ctx.waitUntil(
    fetch(new URL("/rest/v1/security_events", env.SUPABASE_URL), {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify(body)
    })
      .then(async (res) => {
        if (!res.ok) {
          console.error("[dashboard] security event write failed", res.status, (await res.text()).slice(0, 200));
        }
      })
      .catch((err) => console.error("[dashboard] security event write threw", err))
  );
}
