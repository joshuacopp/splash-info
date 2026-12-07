// Security health check -- email copy (2026-12-07). Pure; see evaluate.ts.

import { escapeHtml, wrapInEmailShell } from "@splash/email-shell";
import { fmtEt } from "../site-status/format.js";
import type { Finding, Snapshot } from "./evaluate.js";

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const H2 = 'style="font-size:16px;margin:22px 0 8px;color:#0b2545"';
const P = 'style="margin:0 0 10px;font-size:14px;line-height:1.5"';
const TD = 'style="padding:4px 8px;border-bottom:1px solid #e5e7eb;font-size:13px;vertical-align:top"';
const TH = 'style="padding:4px 8px;border-bottom:2px solid #cbd5e1;font-size:12px;text-align:left;color:#475569"';
const MUTED = 'style="margin:0 0 10px;font-size:13px;color:#64748b"';

function table(head: string[], rows: string[][]): string {
  return (
    '<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;margin:0 0 10px">' +
    `<tr>${head.map((h) => `<th ${TH}>${escapeHtml(h)}</th>`).join("")}</tr>` +
    rows.map((r) => `<tr>${r.map((c) => `<td ${TD}>${escapeHtml(c)}</td>`).join("")}</tr>`).join("") +
    "</table>"
  );
}

function findingsHtml(findings: Finding[]): string {
  return findings
    .map((f) => {
      const color = f.severity === "security" ? "#b91c1c" : "#b45309";
      return (
        `<div style="border-left:4px solid ${color};padding:6px 12px;margin:0 0 12px;background:#fafafa">` +
        `<div style="font-weight:bold;font-size:14px;color:${color};margin:0 0 4px">${escapeHtml(f.title)}</div>` +
        f.lines.map((l) => `<div style="font-size:13px;line-height:1.5">${escapeHtml(l)}</div>`).join("") +
        "</div>"
      );
    })
    .join("");
}

function findingsText(findings: Finding[]): string {
  return findings.map((f) => `* ${f.title}\n${f.lines.map((l) => `    ${l}`).join("\n")}`).join("\n\n");
}

/** Hourly alert: only sent when evaluate() found something. */
export function renderAlert(findings: Finding[], s: Snapshot, appUrl: string): RenderedEmail {
  const security = findings.some((f) => f.severity === "security");
  const subject = security
    ? `Security alert: ${findings[0]!.title}${findings.length > 1 ? ` (+${findings.length - 1} more)` : ""}`
    : `Site health: ${findings[0]!.title}${findings.length > 1 ? ` (+${findings.length - 1} more)` : ""}`;
  const window = `${fmtEt(s.since)} to ${fmtEt(s.until)} (Eastern)`;
  const body =
    `<h2 ${H2}>${escapeHtml(security ? "Security alert" : "Site health alert")}</h2>` +
    `<p ${MUTED}>splashcarwashes.info, ${escapeHtml(window)}</p>` +
    findingsHtml(findings) +
    `<p ${P}>If this was expected (someone you know locked themselves out, an admin change you made), there is nothing to do. ` +
    `Otherwise: reset the account's password and authenticator on <a href="${escapeHtml(appUrl)}/admin/sysadmin">Manage Users</a>.</p>` +
    `<p ${MUTED}>Sent by the hourly security check. Health problems are sent at most once a day; security findings every hour they are seen.</p>`;
  const text =
    `${security ? "SECURITY ALERT" : "SITE HEALTH ALERT"} - splashcarwashes.info\n${window}\n\n` +
    findingsText(findings) +
    `\n\nIf this was expected there is nothing to do. Otherwise reset the account's password and authenticator at ${appUrl}/admin/sysadmin.\n`;
  return { subject, html: wrapInEmailShell(body, { title: subject, preheader: findings[0]!.title }), text };
}

const ACTION_LABEL: Record<string, string> = {
  create_user: "Created user",
  reset_password: "Reset password",
  reset_mfa: "Reset authenticator",
  grant_tool: "Granted tool",
  revoke_tool: "Revoked tool",
  set_dc_role: "Set claims role",
  set_promo_role: "Set promotions role",
  clear_role: "Cleared role",
  grant_form_access: "Granted form access",
  revoke_form_access: "Revoked form access",
  remove_location: "Removed location",
  impersonation_start: "Started view-as",
  impersonation_stop: "Stopped view-as",
  impersonation_mode: "Changed view-as mode"
};

function actionLabel(a: string): string {
  if (ACTION_LABEL[a]) return ACTION_LABEL[a]!;
  if (a.startsWith("set_role_")) return `Set role: ${a.slice("set_role_".length)}`;
  return a.replace(/_/g, " ");
}

function changeDetail(c: Snapshot["access_changes"][number]): string {
  const after = c.after && typeof c.after === "object" ? (c.after as Record<string, unknown>) : null;
  const bits: string[] = [];
  if (after) {
    for (const k of ["role", "dc_role", "promo_role", "tool", "tag", "mode"]) {
      const v = after[k];
      if (typeof v === "string" && v) bits.push(`${k.replace("_", " ")}: ${v}`);
    }
    if (typeof after.target_email === "string" && !c.target_email) bits.push(after.target_email);
  }
  return bits.join(", ");
}

/**
 * The snapshot lists one entry per grant ("x@y.com (site)", "x@y.com (claims)"),
 * which is what the change check compares. For reading, one line per person:
 * "x@y.com (site, claims)".
 */
export function groupSuperAdmins(entries: string[]): string {
  const order = ["site", "claims", "promotions"];
  const byEmail = new Map<string, string[]>();
  for (const e of entries) {
    const m = /^(.*) \(([^)]+)\)$/.exec(e);
    const email = m ? m[1]! : e;
    const domain = m ? m[2]! : "";
    const list = byEmail.get(email) ?? [];
    if (domain) list.push(domain);
    byEmail.set(email, list);
  }
  return [...byEmail.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([email, d]) => {
      d.sort((x, y) => order.indexOf(x) - order.indexOf(y));
      return d.length ? `${email} (${d.join(", ")})` : email;
    })
    .join("; ");
}

// Supabase records changes made with the service key -- the Supabase dashboard
// or a worker -- as "service_role" rather than a person.
function actorLabel(actor: string | null): string {
  if (!actor) return "";
  return actor === "service_role" ? "Supabase dashboard or a worker" : actor;
}

const EVENT_LABEL: Record<string, string> = {
  user_deleted: "Account deleted",
  user_signedup: "Account created",
  user_invited: "Account invited",
  factor_unenrolled: "Authenticator removed",
  factor_deleted: "Authenticator removed"
};

/**
 * Daily summary: always sent, so an empty inbox means the check itself has
 * stopped -- which is the one failure an alert-only design can't report.
 */
export function renderDaily(
  s: Snapshot,
  findings: Finding[],
  superAdminsChanged: boolean,
  appUrl: string
): RenderedEmail {
  const e = s.event_counts;
  const failed = (e.login_failed ?? 0) + (e.login_throttled ?? 0);
  const flagged = findings.length;
  const subject = flagged
    ? `Daily security summary: ${flagged} item${flagged === 1 ? "" : "s"} to look at`
    : "Daily security summary: nothing needs attention";
  const window = `${fmtEt(s.since)} to ${fmtEt(s.until)} (Eastern)`;

  const parts: string[] = [];
  const textParts: string[] = [];

  parts.push(`<h2 ${H2}>Daily security summary</h2><p ${MUTED}>splashcarwashes.info, last 24 hours: ${escapeHtml(window)}</p>`);
  textParts.push(`DAILY SECURITY SUMMARY - splashcarwashes.info\n${window}`);

  if (flagged) {
    parts.push(`<h2 ${H2}>Needs a look</h2>` + findingsHtml(findings));
    textParts.push(`NEEDS A LOOK\n${findingsText(findings)}`);
  } else {
    parts.push(`<p ${P}><strong>Nothing needs attention.</strong> The sections below are for the record.</p>`);
    textParts.push("Nothing needs attention.");
  }

  // Sign-ins
  const signinLine =
    `${s.logins_ok} successful sign-in${s.logins_ok === 1 ? "" : "s"}. ` +
    `${failed} failed password attempt${failed === 1 ? "" : "s"}` +
    (e.login_throttled ? ` (${e.login_throttled} refused by the rate limit)` : "") +
    `. ${e.turnstile_failed ?? 0} refused by the bot check. ` +
    `${(e.mfa_failed ?? 0) + (e.mfa_throttled ?? 0)} wrong authenticator code${(e.mfa_failed ?? 0) + (e.mfa_throttled ?? 0) === 1 ? "" : "s"}.`;
  parts.push(`<h2 ${H2}>Sign-ins</h2><p ${P}>${escapeHtml(signinLine)}</p>`);
  textParts.push(`SIGN-INS\n${signinLine}`);
  if (s.failed_by_email.length) {
    parts.push(
      `<p ${MUTED}>Failed attempts by account</p>` +
        table(["Account", "Failed", "IP addresses"], s.failed_by_email.map((r) => [r.email, String(r.count), String(r.ips)]))
    );
    textParts.push("Failed by account:\n" + s.failed_by_email.map((r) => `  ${r.email}: ${r.count} from ${r.ips} IP(s)`).join("\n"));
  }
  if (s.failed_by_ip.length) {
    parts.push(
      `<p ${MUTED}>Failed attempts by address</p>` +
        table(["IP address", "Failed", "Accounts tried"], s.failed_by_ip.map((r) => [r.ip, String(r.count), String(r.accounts)]))
    );
    textParts.push("Failed by IP:\n" + s.failed_by_ip.map((r) => `  ${r.ip}: ${r.count} across ${r.accounts} account(s)`).join("\n"));
  }

  // Accounts
  const acct: string[][] = [
    ...s.new_users.map((u) => [fmtEt(u.at), "Account created", u.email ?? "", ""]),
    ...s.account_events
      .filter((a) => a.action !== "user_signedup")
      .map((a) => [fmtEt(a.at), EVENT_LABEL[a.action] ?? a.action, a.target ?? "", actorLabel(a.actor)]),
    ...s.mfa_enrolled.map((m) => [fmtEt(m.at), "Authenticator set up", m.email ?? "", ""])
  ];
  parts.push(`<h2 ${H2}>Accounts</h2>`);
  textParts.push("ACCOUNTS");
  if (acct.length) {
    parts.push(table(["When", "What", "Account", "By"], acct));
    textParts.push(acct.map((r) => `  ${r[0]}  ${r[1]}: ${r[2]}${r[3] ? ` (by ${r[3]})` : ""}`).join("\n"));
  } else {
    parts.push(`<p ${P}>No accounts created or deleted, and no authenticators added or removed.</p>`);
    textParts.push("  No changes.");
  }
  const mfaLine =
    `${s.users_total - s.mfa_not_enrolled.count} of ${s.users_total} accounts have an authenticator. ` +
    `${s.mfa_not_enrolled.count} do not; ` +
    (s.mfa_not_enrolled.signed_in_30d.length
      ? `${s.mfa_not_enrolled.signed_in_30d.length} of those signed in during the last 30 days: ${s.mfa_not_enrolled.signed_in_30d.join(", ")}.`
      : "none of them has signed in during the last 30 days.");
  parts.push(`<p ${P}>${escapeHtml(mfaLine)}</p>`);
  textParts.push(`  ${mfaLine}`);

  // Admin access changes
  parts.push(`<h2 ${H2}>Changes made by admins</h2>`);
  textParts.push("CHANGES MADE BY ADMINS");
  if (s.access_changes.length) {
    const rows = s.access_changes.map((c) => [
      fmtEt(c.at),
      c.actor ?? "",
      actionLabel(c.action),
      c.target_email ?? c.target_id ?? "",
      changeDetail(c)
    ]);
    parts.push(table(["When", "By", "Change", "Account", "Detail"], rows));
    textParts.push(rows.map((r) => `  ${r[0]}  ${r[1]}: ${r[2]} ${r[3]}${r[4] ? ` (${r[4]})` : ""}`).join("\n"));
  } else {
    parts.push(`<p ${P}>None. (Pricing and shift edits are not listed here.)</p>`);
    textParts.push("  None.");
  }
  if (s.impersonations.length) {
    const rows = s.impersonations.map((i) => [fmtEt(i.at), i.actor ?? "", i.target ?? "", i.mode ?? "", i.reason ?? ""]);
    parts.push(`<p ${MUTED}>View-as sessions</p>` + table(["When", "Admin", "Viewed as", "Mode", "Reason"], rows));
    textParts.push("View-as sessions:\n" + rows.map((r) => `  ${r[0]}  ${r[1]} as ${r[2]} (${r[3]})${r[4] ? ` "${r[4]}"` : ""}`).join("\n"));
  }

  const saLine = `${superAdminsChanged ? "CHANGED since the last check. " : ""}${groupSuperAdmins(s.super_admins) || "(none)"}`;
  parts.push(`<h2 ${H2}>Super admins</h2><p ${P}>${escapeHtml(saLine)}</p>`);
  textParts.push(`SUPER ADMINS\n  ${saLine}`);

  // Background systems
  const q = s.email_queue;
  const sync = s.jobs["work_orders_incremental"];
  const reconcile = s.jobs["work_orders_reconcile"];
  const sysLines = [
    `Email: ${q.sent} sent; last one ${q.last_sent_at ? fmtEt(q.last_sent_at) : "never"}; ${q.late} over an hour late; ${q.stuck} gave up after 5 tries.`,
    `MaintainX sync: last success ${sync?.last_success_at ? fmtEt(sync.last_success_at) : "never"}; daily reconcile ${reconcile?.last_success_at ? fmtEt(reconcile.last_success_at) : "never"}.`
  ];
  parts.push(`<h2 ${H2}>Background systems</h2>` + sysLines.map((l) => `<p ${P}>${escapeHtml(l)}</p>`).join(""));
  textParts.push("BACKGROUND SYSTEMS\n" + sysLines.map((l) => `  ${l}`).join("\n"));

  parts.push(
    `<p ${MUTED}>This summary arrives every morning. If it stops arriving, the check itself has stopped. ` +
      `Worker errors are not included here; they are in the Cloudflare dashboard. ` +
      `Users and roles: <a href="${escapeHtml(appUrl)}/admin/sysadmin">Manage Users</a>.</p>`
  );
  textParts.push(
    `This summary arrives every morning. If it stops arriving, the check itself has stopped.\nUsers and roles: ${appUrl}/admin/sysadmin`
  );

  return {
    subject,
    html: wrapInEmailShell(parts.join(""), { title: subject, preheader: flagged ? findings[0]!.title : "Nothing needs attention" }),
    text: textParts.join("\n\n") + "\n"
  };
}
