// Security health check -- what counts as worth an email (2026-12-07).
//
// Pure: takes the snapshot public.security_health_snapshot() returns plus what
// the previous check saw, and decides. No I/O, so it is unit-tested directly
// (evaluate.test.ts). run.ts does the fetching and sending; render.ts the copy.
//
// Two kinds of finding:
//   SECURITY -- someone may be trying to get in, or access changed in a way an
//               admin should know about. Raised every hour it is seen.
//   HEALTH   -- the email queue or a background job has stalled. Raised at
//               most once a day per kind, because it stays true until fixed
//               and an hourly repeat would teach people to ignore the inbox.

export interface Snapshot {
  since: string;
  until: string;
  logins_ok: number;
  event_counts: Partial<Record<
    "login_failed" | "login_throttled" | "turnstile_failed" | "mfa_failed" | "mfa_throttled",
    number
  >>;
  failed_by_email: Array<{ email: string; count: number; ips: number }>;
  failed_by_ip: Array<{ ip: string; count: number; accounts: number }>;
  mfa_failed_by_email: Array<{ email: string | null; count: number; throttled: boolean }>;
  account_events: Array<{ at: string; action: string; actor: string | null; target: string | null }>;
  new_users: Array<{ email: string | null; at: string }>;
  access_changes: Array<{
    at: string;
    actor: string | null;
    action: string;
    target_type: string | null;
    target_id: string | null;
    target_email: string | null;
    notes: string | null;
    after: unknown;
  }>;
  impersonations: Array<{ at: string; actor: string | null; target: string | null; mode: string | null; reason: string | null }>;
  super_admins: string[];
  mfa_not_enrolled: { count: number; signed_in_30d: string[] };
  mfa_enrolled: Array<{ email: string | null; at: string }>;
  users_total: number;
  email_queue: {
    sent: number;
    last_sent_at: string | null;
    late: number;
    oldest_late: string | null;
    stuck: number;
  };
  jobs: Record<string, { last_success_at: string | null; last_status: string | null }>;
}

// ---- thresholds (per hour) --------------------------------------------------
// A person who forgets their password tries a handful of times and is then
// throttled at 8 (dashboard-worker rate-limit.ts). Ten in an hour against one
// account is past that. An office NAT can carry several honest users, so the
// per-IP bar is higher, but five different accounts from one address is not
// how people forget passwords.
export const ACCOUNT_FAILURES_PER_HOUR = 10;
export const IP_FAILURES_PER_HOUR = 25;
export const IP_ACCOUNTS_PER_HOUR = 5;
// A wrong code means the PASSWORD was right. Three misses in an hour is past
// a fumbled phone; any throttle (5 misses in 15 min) always counts.
export const MFA_FAILURES_PER_HOUR = 3;
// Email queue: due over an hour ago and unsent (the snapshot applies the hour).
// MaintainX incremental sync runs every 5 minutes.
export const MX_SYNC_STALE_MS = 60 * 60 * 1000;

export type FindingKind =
  | "account_attack"
  | "ip_attack"
  | "mfa_guessing"
  | "super_admin_change"
  | "authenticator_added"
  | "authenticator_removed"
  | "act_as_user"
  | "email_queue_late"
  | "email_queue_stuck"
  | "job_stale";

export interface Finding {
  kind: FindingKind;
  severity: "security" | "health";
  title: string;
  lines: string[];
}

export const HEALTH_KINDS: ReadonlySet<FindingKind> = new Set([
  "email_queue_late",
  "email_queue_stuck",
  "job_stale"
]);

/**
 * Findings for one window. `previousSuperAdmins` is the list the last check
 * stored; null means no check has run yet, so there is nothing to compare and
 * no change is reported (the first run only records the baseline).
 */
export function evaluate(
  s: Snapshot,
  previousSuperAdmins: string[] | null,
  nowMs: number
): Finding[] {
  const out: Finding[] = [];

  const accounts = s.failed_by_email.filter((r) => r.count >= ACCOUNT_FAILURES_PER_HOUR);
  if (accounts.length > 0) {
    out.push({
      kind: "account_attack",
      severity: "security",
      title: "Repeated failed sign-ins on an account",
      lines: accounts.map(
        (r) => `${r.email}: ${r.count} failed attempts from ${r.ips} IP address${r.ips === 1 ? "" : "es"}`
      )
    });
  }

  const ips = s.failed_by_ip.filter(
    (r) => r.count >= IP_FAILURES_PER_HOUR || r.accounts >= IP_ACCOUNTS_PER_HOUR
  );
  if (ips.length > 0) {
    out.push({
      kind: "ip_attack",
      severity: "security",
      title: "Many failed sign-ins from one address",
      lines: ips.map(
        (r) => `${r.ip}: ${r.count} failed attempts across ${r.accounts} account${r.accounts === 1 ? "" : "s"}`
      )
    });
  }

  const mfa = s.mfa_failed_by_email.filter((r) => r.throttled || r.count >= MFA_FAILURES_PER_HOUR);
  if (mfa.length > 0) {
    out.push({
      kind: "mfa_guessing",
      severity: "security",
      title: "Wrong authenticator codes after a correct password",
      lines: mfa.map(
        (r) =>
          `${r.email ?? "(unknown account)"}: ${r.count} wrong code${r.count === 1 ? "" : "s"}` +
          (r.throttled ? " -- locked out for 15 minutes" : "") +
          ". The password was right, so someone may have it."
      )
    });
  }

  if (previousSuperAdmins) {
    const before = new Set(previousSuperAdmins);
    const now = new Set(s.super_admins);
    const added = s.super_admins.filter((x) => !before.has(x));
    const removed = previousSuperAdmins.filter((x) => !now.has(x));
    if (added.length > 0 || removed.length > 0) {
      out.push({
        kind: "super_admin_change",
        severity: "security",
        title: "Super admin access changed",
        lines: [
          ...added.map((x) => `Added: ${x}`),
          ...removed.map((x) => `Removed: ${x}`)
        ]
      });
    }
  }

  if (s.mfa_enrolled.length > 0) {
    out.push({
      kind: "authenticator_added",
      severity: "security",
      title: "Authenticator set up",
      lines: s.mfa_enrolled.map(
        (r) => `${r.email ?? "(unknown account)"}. Expected if this person just signed in for the first time or had theirs reset.`
      )
    });
  }

  const removedFactors = s.account_events.filter(
    (e) => e.action === "factor_deleted" || e.action === "factor_unenrolled"
  );
  if (removedFactors.length > 0) {
    out.push({
      kind: "authenticator_removed",
      severity: "security",
      title: "Authenticator removed",
      lines: removedFactors.map((e) => `${e.target ?? "(unknown account)"} (by ${e.actor === "service_role" ? "Supabase dashboard or a worker" : e.actor ?? "unknown"})`)
    });
  }

  const actAs = [
    ...s.impersonations
      .filter((i) => i.mode && i.mode !== "view")
      .map((i) => `${i.actor ?? "?"} started acting as ${i.target ?? "?"}${i.reason ? ` -- "${i.reason}"` : ""}`),
    ...s.access_changes
      .filter((c) => c.action === "impersonation_mode" && modeOf(c.after) === "act")
      .map((c) => `${c.actor ?? "?"} switched a view-as session to act mode`)
  ];
  if (actAs.length > 0) {
    out.push({
      kind: "act_as_user",
      severity: "security",
      title: "An admin acted as another user",
      lines: actAs
    });
  }

  if (s.email_queue.late > 0) {
    out.push({
      kind: "email_queue_late",
      severity: "health",
      title: "Emails are not going out",
      lines: [
        `${s.email_queue.late} email${s.email_queue.late === 1 ? " is" : "s are"} over an hour late` +
          (s.email_queue.oldest_late ? ` (oldest due ${s.email_queue.oldest_late})` : "") +
          ". The Power Automate mail flow may be off or failing."
      ]
    });
  }

  if (s.email_queue.stuck > 0) {
    out.push({
      kind: "email_queue_stuck",
      severity: "health",
      title: "Emails failed to send",
      lines: [`${s.email_queue.stuck} email${s.email_queue.stuck === 1 ? "" : "s"} gave up after 5 tries. See /admin/email-queue.`]
    });
  }

  const sync = s.jobs["work_orders_incremental"];
  const syncAt = sync?.last_success_at ? Date.parse(sync.last_success_at) : NaN;
  if (!sync || !Number.isFinite(syncAt) || nowMs - syncAt > MX_SYNC_STALE_MS) {
    out.push({
      kind: "job_stale",
      severity: "health",
      title: "MaintainX sync has stopped",
      lines: [
        sync?.last_success_at
          ? `Last successful run ${sync.last_success_at}. Work orders on /workorders are going stale.`
          : "No successful run on record."
      ]
    });
  }

  return out;
}

function modeOf(after: unknown): string | null {
  if (after && typeof after === "object" && "mode" in after) {
    const m = (after as { mode: unknown }).mode;
    return typeof m === "string" ? m : null;
  }
  return null;
}

/**
 * Which findings to email this hour. Security findings always go. A health
 * finding goes only if that kind has not been sent today (Eastern date).
 */
export function selectForAlert(
  findings: Finding[],
  healthSentOn: Partial<Record<FindingKind, string>>,
  todayEt: string
): Finding[] {
  return findings.filter((f) => f.severity === "security" || healthSentOn[f.kind] !== todayEt);
}
