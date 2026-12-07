// Session validation. Reads the sb-access-token cookie, validates against
// /auth/v1/user, and loads the Session via @splash/db-supabase.getAuthContext
// (which reads the auth_unified view in a single query).
//
// See ./index.ts for the security contract — the auth_unified view is the
// canonical source for all auth context fields.

import { createServiceClient, getAuthContext, type SupabaseEnv } from "@splash/db-supabase";
import type { AuthUser } from "@splash/types/auth";
import type { Session } from "@splash/types/session";
import { getAccessToken, getCookie } from "./cookies.js";
import {
  IMPERSONATE_COOKIE,
  decideImpersonation,
  fetchGrantByToken,
  isWriteRequest,
  logImpersonatedWrite,
  type ImpersonationRefusal
} from "./impersonation.js";
import { computeMfaEnrollment, resolveMfaEnrollment } from "./mfa-policy.js";

// Re-export Session for convenience — many consumers will only import from
// @splash/auth and shouldn't have to know that Session lives in @splash/types.
export type { Session };

export type AuthOutcome =
  | { status: "authenticated"; session: Session }
  // `reason` is set only for impersonation refusals. It is OPTIONAL so the ten
  // workers whose gates read `status !== "authenticated"` need no change: a
  // refused write is simply unauthenticated to them.
  | { status: "unauthenticated"; reason?: ImpersonationRefusal };

export interface AuthenticateOptions {
  enforceMfa?: boolean;
  /**
   * Ignore any impersonation and return the caller's REAL session. For the
   * endpoints that act on the account itself -- password change, MFA,
   * starting / stopping impersonation -- where answering as the target would
   * change the target's account with the operator's token, or make "stop"
   * unreachable.
   */
  ownIdentity?: boolean;
  /**
   * Accept a session from an account with no MFA factor even after its
   * enrollment deadline. ONLY for the endpoints that get such a person
   * enrolled (dashboard-worker: MFA enroll/verify, forced reset, /api/me).
   */
  allowUnenrolled?: boolean;
}

/**
 * Validate the request's session.
 *
 *   - No cookie / invalid token              → "unauthenticated"
 *   - Valid token but no auth_unified row    → "unauthenticated"
 *     (user authenticated but has no permissions; treat as a non-session
 *      so the caller's gates fire normally — they can't do anything anyway)
 *   - Valid token + auth_unified row         → { authenticated, session }
 *
 * Does NOT short-circuit on must_change_password — that's the caller's
 * decision. Different workers route differently when forced reset is required.
 */
export async function authenticate(
  request: Request,
  env: SupabaseEnv & { MFA_ENFORCE?: string; MFA_ENROLL_ENFORCE?: string },
  opts?: AuthenticateOptions
): Promise<AuthOutcome> {
  const token = getAccessToken(request);
  if (!token) return { status: "unauthenticated" };

  // Single /auth/v1/user round-trip validates the token AND surfaces whether
  // the user has a verified factor (the response carries a `factors` array).
  // No second network call for the MFA gate below.
  const validated = await getAuthUserWithFactors(env, token);
  if (!validated) return { status: "unauthenticated" };
  const { user, hasVerifiedFactor } = validated;

  // ── MFA enforcement (layer 3) ───────────────────────────────────────────
  // Flag-gated + factor-scoped. Only a user who has a VERIFIED factor is
  // required to be at aal2; everyone else is untouched. Off by default: when
  // MFA_ENFORCE is unset this block is skipped and behavior is byte-for-byte
  // identical to pre-MFA. The aal read is a local JWT decode — the token was
  // just proven authentic + unexpired by the /user call above, so reading a
  // claim off it needs no signature check. An enrolled user whose session is
  // still aal1 is treated as unauthenticated, so the caller's normal
  // login-redirect fires and they re-authenticate through the MFA step.
  //
  // opts.enforceMfa overrides the env flag. The MFA step-up endpoint
  // (/api/login/mfa) passes `false`: its whole job is to elevate an aal1
  // session to aal2, so it MUST accept the aal1 token — otherwise the gate
  // deadlocks (you'd need aal2 to obtain aal2).
  const enforce = opts?.enforceMfa ?? isMfaEnforced(env);
  if (enforce && hasVerifiedFactor && tokenAal(token) !== "aal2") {
    return { status: "unauthenticated" };
  }

  // ── Unenrolled past the deadline (Josh, 2026-12-07) ──────────────────────
  // The gate above only binds people who HAVE a factor. Someone with none was
  // stopped by apps/web (middleware demands aal2 on every page), but every
  // worker still answered their password-only token directly -- a stolen
  // password on an unenrolled account read real data with a curl. Now: once
  // an account is past its enrollment deadline, no factor = no session,
  // everywhere. The deadline math is the same pure function the countdown
  // banner uses, so the two cannot disagree about who is overdue.
  //
  // opts.allowUnenrolled lets the handful of dashboard-worker endpoints an
  // unenrolled person needs to GET enrolled (MFA enroll + verify, forced
  // password reset, /api/me for the page shell) keep working -- without it
  // the fix deadlocks them. Nothing else may pass it.
  if (
    enforce &&
    !opts?.allowUnenrolled &&
    !hasVerifiedFactor &&
    tokenAal(token) !== "aal2" &&
    computeMfaEnrollment({ createdAt: user.created_at, hasVerifiedFactor: false })?.overdue
  ) {
    return { status: "unauthenticated" };
  }

  const sb = createServiceClient(env);
  const session = await getAuthContext(sb, user.id);
  if (!session) return { status: "unauthenticated" };

  // ── Impersonation (see ./impersonation.ts for every rule) ────────────────
  // Requests without the cookie never enter this block: zero added cost.
  const impToken = opts?.ownIdentity ? null : getCookie(request, IMPERSONATE_COOKIE);
  if (impToken) {
    const grant = await fetchGrantByToken(sb, impToken);
    const target =
      grant && grant.actor_user_id === user.id
        ? await getAuthContext(sb, grant.target_user_id)
        : null;
    const decision = decideImpersonation({
      own: session,
      ownAal: tokenAal(token),
      grant,
      target,
      now: new Date(),
      isWrite: isWriteRequest(request.method, new URL(request.url).pathname)
    });
    if (decision.kind === "refuse") {
      return { status: "unauthenticated", reason: decision.reason };
    }
    if (decision.kind === "impersonate") {
      if (decision.logWrite && !(await logImpersonatedWrite(sb, decision.session, request))) {
        return { status: "unauthenticated", reason: "impersonation_log_failed" };
      }
      // No enrollment countdown: it would be the TARGET's, and the operator
      // cannot act on it (see decideImpersonation).
      return { status: "authenticated", session: decision.session };
    }
    // decision.kind === "own": dead grant on a read -- fall through as self.
  }

  // ── MFA enrollment countdown (annotation only) ───────────────────────────
  // Flag-gated (MFA_ENROLL_ENFORCE). Attaches the countdown status to the
  // session for the banner/redirect at the call site. Deliberately does NOT
  // short-circuit to "unauthenticated" when overdue: that would bounce the
  // user to /login and they'd log straight back in, looping. The session stays
  // authenticated so apps/web can read `session.mfaEnrollment.overdue` and
  // route to /mfa/enroll?required=true (which itself must stay reachable).
  // Returns undefined — and leaves the session untouched — when the flag is off
  // or the user already has a verified factor.
  const mfaEnrollment = resolveMfaEnrollment(env, user, hasVerifiedFactor);
  if (mfaEnrollment) session.mfaEnrollment = mfaEnrollment;

  return { status: "authenticated", session };
}

/** MFA enforcement is opt-in per worker via the MFA_ENFORCE env var. */
function isMfaEnforced(env: { MFA_ENFORCE?: string }): boolean {
  return env.MFA_ENFORCE === "true" || env.MFA_ENFORCE === "1";
}

/**
 * Decode the `aal` claim from a Supabase access-token JWT WITHOUT verifying the
 * signature. Safe here only because the caller has already validated the token
 * via /auth/v1/user — this just reads a claim off a token GoTrue already
 * vouched for. Returns "aal1" | "aal2" | null (null = malformed / claim absent).
 */
export function tokenAal(token: string): string | null {
  const [, payloadSegment] = token.split(".");
  if (!payloadSegment) return null;
  try {
    const b64 = payloadSegment.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as { aal?: unknown };
    return typeof payload.aal === "string" ? payload.aal : null;
  } catch {
    return null;
  }
}

/**
 * Validate an access token via /auth/v1/user and, in the same response, read
 * whether the user has at least one VERIFIED factor. Mirrors getAuthUser but
 * keeps the `factors` array that the typed AuthUser drops — used only by
 * authenticate() so the MFA gate costs no extra round-trip.
 */
async function getAuthUserWithFactors(
  env: SupabaseEnv,
  accessToken: string
): Promise<{ user: AuthUser; hasVerifiedFactor: boolean } | null> {
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${accessToken}`
    }
  });
  if (!r.ok) return null;
  const data = (await r.json()) as AuthUser & {
    factors?: Array<{ status?: string }>;
  };
  const hasVerifiedFactor =
    Array.isArray(data.factors) && data.factors.some((f) => f.status === "verified");
  return { user: data, hasVerifiedFactor };
}

/**
 * Build a Session from an already-validated AuthUser. Skips both the cookie
 * read and the /auth/v1/user round-trip. Used on the login response path —
 * supabasePasswordLogin returns the user object in hand, so there's no point
 * re-validating the token to get back to the same object.
 *
 * Returns null when the user has no auth_unified row (logged in successfully
 * but has no permissions / role assigned). Caller decides whether to set
 * cookies + show a "no access" page or reject the login.
 */
export async function buildSessionForUser(
  env: SupabaseEnv,
  user: AuthUser
): Promise<Session | null> {
  const sb = createServiceClient(env);
  return getAuthContext(sb, user.id);
}

/** What a request's cookie can tell us about MFA, WITHOUT applying the aal2
 *  gate. See `getMfaSessionStatus`. */
export interface MfaSessionStatus {
  /** The token is valid. Says nothing about whether it is elevated. */
  authenticated: boolean;
  /** The USER has a verified factor. A property of the user, not the session. */
  hasVerifiedFactor: boolean;
  /** The SESSION's assurance level, read off the token. */
  aal: string | null;
  /** Valid token + a verified factor + not yet at aal2: a login that stopped
   *  half way. Indistinguishable from "logged out" to `authenticate()`, which
   *  is what makes it a dead end rather than an error. */
  needsStepUp: boolean;
}
/**
 * Answer "is this a half-finished MFA login?" without enforcing aal2.
 *
 * WHY THIS EXISTS. `/api/login` sets aal1 cookies BEFORE the code prompt is
 * shown, so abandoning that prompt -- closing the tab, hitting back, following
 * a bookmark -- leaves a perfectly valid session that no page will accept.
 * `authenticate()` collapses that state into "unauthenticated", so the only
 * thing a caller can do is send the user to /login, where the password step
 * succeeds and sets another aal1 cookie. The user loops forever, having done
 * nothing wrong.
 *
 * Deliberately a NEW function rather than a third `AuthOutcome` case: that
 * union is consumed by ten workers whose gates all read
 * `status !== "authenticated"`, and widening it to fix a UX dead end would put
 * every one of those gates in scope. This is purely additive and enforces
 * nothing -- it only reports, so the login page can offer the code step
 * instead of the password form.
 */
export async function getMfaSessionStatus(
  env: SupabaseEnv,
  request: Request
): Promise<MfaSessionStatus> {
  const none: MfaSessionStatus = {
    authenticated: false,
    hasVerifiedFactor: false,
    aal: null,
    needsStepUp: false
  };
  const token = getAccessToken(request);
  if (!token) return none;
  const validated = await getAuthUserWithFactors(env, token);
  if (!validated) return none;
  const aal = tokenAal(token);
  return {
    authenticated: true,
    hasVerifiedFactor: validated.hasVerifiedFactor,
    aal,
    needsStepUp: validated.hasVerifiedFactor && aal !== "aal2"
  };
}

/**
 * Readability sugar — equivalent to `session.mustChangePassword`. Use the
 * one that reads better at the call site.
 */
export function requiresPasswordChange(session: Session): boolean {
  return session.mustChangePassword;
}

/**
 * Validate an access token against /auth/v1/user. Returns null when invalid.
 * Source: legacy/dashboard.js:118, legacy/signupworker.js:715.
 */
export async function getAuthUser(env: SupabaseEnv, accessToken: string): Promise<AuthUser | null> {
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${accessToken}`
    }
  });
  if (!r.ok) return null;
  const user = (await r.json()) as AuthUser;
  return user;
}
