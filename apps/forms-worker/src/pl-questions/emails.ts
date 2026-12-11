// P&L Questions -- notification emails, through the outbound_emails queue.
//
// DIGESTS, NOT ONE EMAIL PER COMMENT. M365 throttles a mailbox that sends too
// much, and a busy review session would otherwise send the site dozens of
// emails. So:
//   * on submit: ONE email to the site's RM (rm_email, else the RD).
//   * daily (12:00 UTC cron): ONE email per site listing the lines waiting on
//     the site's reply, and the lines answered / resolved since yesterday.
//   * daily (same cron): ONE email per reviewer covering ALL their sites:
//     lines waiting on the RM (status open -- new, or the site replied) go to
//     the site's rm_email (the RD when the site has no RM); escalated lines go
//     to the RD (am_email; the RM when there is no RD). Nothing waiting ->
//     no email.
// No outbound_email_routes row is needed: unrouted kinds go out through the
// Power Automate mailer.

import { enqueueOutboundEmail } from "@splash/db-supabase";
import { escapeHtml, wrapInEmailShell } from "@splash/email-shell";
import type { Env } from "../index.js";
import { loadLocationsByCode, locationLabel, type PlLocation } from "./access.js";
import { inList, sbFetch, type EventRow, type ItemRow, type QuestionRow } from "./db.js";
import { WAITING_ON_SITE } from "./rules.js";

const APP_BASE = "https://splashcarwashes.info";
const SOURCE_WORKER = "forms";
export const KIND_SUBMITTED = "pl-questions-submitted";
export const KIND_DIGEST = "pl-questions-digest";
export const KIND_REVIEWER_DIGEST = "pl-questions-reviewer-digest";
const MAX_ROWS = 50;

const ISSUE_LABEL: Record<string, string> = {
  dont_understand: "Question about this charge",
  miscategorized: "In the wrong account",
  appears_wrong: "Amount looks wrong",
  other: "Something else"
};

export function questionUrl(id: string): string {
  return `${APP_BASE}/pl-questions/${id}`;
}

export function fmtMoney(v: number | string | null): string {
  if (v === null || v === "") return "";
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  const s = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n < 0 ? `-$${s}` : `$${s}`;
}

/** "2026-11-01" -> "November 2026". */
export function monthLabel(ymd: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(ymd);
  if (!m) return ymd;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
  return d.toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" });
}

const TH = 'style="text-align:left;padding:6px 8px;border-bottom:2px solid #d1d5db;font-size:12px;color:#374151"';
const TD = 'style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:13px;vertical-align:top"';
const TDR = 'style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:13px;vertical-align:top;text-align:right;white-space:nowrap"';

function button(url: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0"><tr><td style="background:#1D7AC9;border-radius:6px"><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 18px;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px">${escapeHtml(label)}</a></td></tr></table>`;
}

function lineCells(i: ItemRow): string {
  const what = [i.vendor_name, i.memo].filter(Boolean).join(" — ");
  return (
    `<td ${TD}>${escapeHtml(`${i.account_no}${i.account_name ? ` ${i.account_name}` : ""}`)}</td>` +
    `<td ${TD}>${escapeHtml(i.document_no)}${i.transaction_date ? `<br><span style="color:#6b7280">${escapeHtml(i.transaction_date)}</span>` : ""}</td>` +
    `<td ${TD}>${escapeHtml(what)}</td>` +
    `<td ${TDR}>${escapeHtml(fmtMoney(i.amount))}</td>`
  );
}

function lineText(i: ItemRow): string {
  return `- ${i.account_no}${i.account_name ? ` ${i.account_name}` : ""} | ${i.document_no} | ${[i.vendor_name, i.memo].filter(Boolean).join(" - ")} | ${fmtMoney(i.amount)}`;
}

// =============================================================================
// On submit -> the RM
// =============================================================================

/** The site's words: the explanation, plus "should be in X" for a
 *  miscategorized line. Older lines may carry the question in
 *  suggested_category (the box used to show for every kind). */
function questionText(i: ItemRow): string {
  const parts: string[] = [];
  if (i.suggested_category) {
    parts.push(i.issue_type === "miscategorized" ? `Should be in: ${i.suggested_category}` : i.suggested_category);
  }
  if (i.explanation) parts.push(i.explanation);
  return parts.join(" - ");
}

export async function enqueueSubmittedEmail(
  env: Env,
  question: QuestionRow,
  items: ItemRow[]
): Promise<void> {
  const loc = (await loadLocationsByCode(env, [question.location_code])).get(question.location_code);
  const recipient = (loc?.rm_email || loc?.am_email || "").trim();
  if (!recipient) {
    console.warn("[pl-questions] no RM or RD email for", question.location_code, "- submit email skipped");
    return;
  }
  const label = locationLabel(loc, question.location_code);
  const month = monthLabel(question.pl_month);
  const who = question.submitted_by_name || "Site management";
  const url = questionUrl(question.id);
  const n = items.length;
  const subject = `P&L questions: ${label}, ${month} (${n} line${n === 1 ? "" : "s"})`;

  const shown = items.slice(0, MAX_ROWS);
  const rows = shown
    .map(
      (i) =>
        `<tr>${lineCells(i)}<td ${TD}>${escapeHtml(ISSUE_LABEL[i.issue_type] ?? i.issue_type)}${
          questionText(i) ? `<br><span style="color:#6b7280">${escapeHtml(questionText(i).slice(0, 200))}</span>` : ""
        }</td></tr>`
    )
    .join("");
  const more = n > shown.length ? `<p style="color:#6b7280">…and ${n - shown.length} more.</p>` : "";
  const html = wrapInEmailShell(
    `<h2 style="margin:0 0 12px;color:#0E2745">P&amp;L questions from ${escapeHtml(label)}</h2>` +
      `<p>${escapeHtml(who)} has ${n} question${n === 1 ? "" : "s"} about the <strong>${escapeHtml(month)}</strong> P&amp;L.</p>` +
      button(url, "Review the questions") +
      `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%">` +
      `<tr><th ${TH}>Account</th><th ${TH}>Document</th><th ${TH}>Vendor / memo</th><th ${TH}>Amount</th><th ${TH}>Question</th></tr>` +
      rows +
      `</table>` +
      more,
    { title: subject, preheader: `${who} has ${n} question${n === 1 ? "" : "s"} about the ${month} P&L.` }
  );
  const text = [
    `${who} at ${label} has ${n} question${n === 1 ? "" : "s"} about the ${month} P&L.`,
    "",
    ...shown.map((i) => `${lineText(i)} | ${ISSUE_LABEL[i.issue_type] ?? i.issue_type}${questionText(i) ? ` | ${questionText(i).slice(0, 200)}` : ""}`),
    n > shown.length ? `...and ${n - shown.length} more.` : "",
    "",
    `Review: ${url}`
  ].join("\n");

  await enqueueOutboundEmail(env, {
    source_worker: SOURCE_WORKER,
    source_kind: KIND_SUBMITTED,
    source_id: question.id,
    recipient,
    reply_to: loc?.site_email ?? undefined,
    subject,
    body_html: html,
    body_text: text
  });
}

// =============================================================================
// Daily digest -> each site
// =============================================================================

export interface DigestResult {
  sites: number;
  sent: number;
  skippedNoEmail: string[];
}

export async function runPlReplyDigest(env: Env, nowMs: number): Promise<DigestResult> {
  const since = new Date(nowMs - 24 * 3600 * 1000).toISOString();
  const day = new Date(nowMs).toISOString().slice(0, 10);

  // 1. Lines waiting on the site, in questions that are still open.
  const waiting = await sbFetch<ItemRow[]>(
    env,
    "GET",
    `pl_question_item?status=${inList([...WAITING_ON_SITE])}&select=*&limit=5000`
  );
  // 2. Lines the RM answered or resolved in the last 24 hours.
  const events = await sbFetch<EventRow[]>(
    env,
    "GET",
    `pl_question_event?event=eq.item_status&to_status=in.(answered,resolved)&created_at=gte.${encodeURIComponent(since)}&select=item_id,to_status&limit=5000`
  );
  const updatedIds = [...new Set(events.map((e) => e.item_id).filter((x): x is string => !!x))];
  const updated = updatedIds.length
    ? await sbFetch<ItemRow[]>(env, "GET", `pl_question_item?id=${inList(updatedIds)}&select=*`)
    : [];

  const qids = [...new Set([...waiting, ...updated].map((i) => i.question_id))];
  if (qids.length === 0) return { sites: 0, sent: 0, skippedNoEmail: [] };
  const questions = await sbFetch<QuestionRow[]>(env, "GET", `pl_question?id=${inList(qids)}&select=*`);
  const qById = new Map(questions.map((q) => [q.id, q]));
  const live = (i: ItemRow) => {
    const s = qById.get(i.question_id)?.status;
    return s !== undefined && s !== "draft" && s !== "closed";
  };

  const bySite = new Map<string, { waiting: ItemRow[]; updated: ItemRow[] }>();
  const bucket = (code: string) => {
    const b = bySite.get(code) ?? { waiting: [], updated: [] };
    bySite.set(code, b);
    return b;
  };
  for (const i of waiting) if (live(i)) bucket(i.location_code).waiting.push(i);
  const waitingIds = new Set(waiting.map((i) => i.id));
  for (const i of updated) {
    // A line answered and then asked about again shows once, under "waiting".
    if (!waitingIds.has(i.id) && qById.get(i.question_id)?.status !== "draft") {
      bucket(i.location_code).updated.push(i);
    }
  }

  const locs = await loadLocationsByCode(env, [...bySite.keys()]);
  const result: DigestResult = { sites: bySite.size, sent: 0, skippedNoEmail: [] };
  for (const [code, b] of bySite) {
    if (b.waiting.length === 0 && b.updated.length === 0) continue;
    const loc = locs.get(code);
    const recipient = (loc?.site_email ?? "").trim();
    if (!recipient) {
      result.skippedNoEmail.push(code);
      continue;
    }
    const email = renderDigest(loc, code, b.waiting, b.updated, qById);
    try {
      const r = await enqueueOutboundEmail(env, {
        source_worker: SOURCE_WORKER,
        source_kind: KIND_DIGEST,
        // One per site per day; a re-run of the cron the same day is a no-op.
        source_id: `${code}:${day}`,
        recipient,
        reply_to: loc?.rm_email ?? undefined,
        subject: email.subject,
        body_html: email.html,
        body_text: email.text
      });
      if (!r.was_duplicate) result.sent += 1;
    } catch (err) {
      console.error("[pl-questions.digest] enqueue failed", code, err);
    }
  }
  return result;
}

function renderDigest(
  loc: PlLocation | undefined,
  code: string,
  waiting: ItemRow[],
  updated: ItemRow[],
  qById: Map<string, QuestionRow>
): { subject: string; html: string; text: string } {
  const label = locationLabel(loc, code);
  const subject =
    waiting.length > 0
      ? `P&L questions: ${waiting.length} line${waiting.length === 1 ? "" : "s"} need your reply (${label})`
      : `P&L questions: ${updated.length} line${updated.length === 1 ? "" : "s"} answered (${label})`;

  const section = (title: string, items: ItemRow[]) => {
    if (items.length === 0) return { html: "", text: "" };
    const shown = items.slice(0, MAX_ROWS);
    const rows = shown
      .map((i) => {
        const q = qById.get(i.question_id);
        const status = i.status === "resolved" ? "Resolved" : i.status === "answered" ? "Answered" : "Needs your reply";
        return `<tr><td ${TD}><a href="${escapeHtml(questionUrl(i.question_id))}">${escapeHtml(q ? monthLabel(q.pl_month) : "")}</a></td>${lineCells(i)}<td ${TD}>${status}</td></tr>`;
      })
      .join("");
    const more = items.length > shown.length ? `<p style="color:#6b7280">…and ${items.length - shown.length} more.</p>` : "";
    return {
      html:
        `<h3 style="margin:20px 0 8px;color:#0E2745">${escapeHtml(title)} (${items.length})</h3>` +
        `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%">` +
        `<tr><th ${TH}>P&amp;L</th><th ${TH}>Account</th><th ${TH}>Document</th><th ${TH}>Vendor / memo</th><th ${TH}>Amount</th><th ${TH}>Status</th></tr>` +
        rows +
        `</table>` +
        more,
      text: [`${title} (${items.length}):`, ...shown.map((i) => `${lineText(i)} | ${questionUrl(i.question_id)}`)].join("\n")
    };
  };

  const w = section("Needs your reply", waiting);
  const u = section("Answered or resolved since yesterday", updated);
  const html = wrapInEmailShell(
    `<h2 style="margin:0 0 12px;color:#0E2745">P&amp;L questions for ${escapeHtml(label)}</h2>` +
      (waiting.length > 0
        ? `<p>Your RM has asked about ${waiting.length} line${waiting.length === 1 ? "" : "s"}. Open the question to reply.</p>`
        : `<p>Your RM has answered some of your P&amp;L questions.</p>`) +
      button(`${APP_BASE}/pl-questions`, "Open P&L Questions") +
      w.html +
      u.html,
    { title: subject, preheader: subject }
  );
  const text = [`P&L questions for ${label}`, "", w.text, "", u.text, "", `${APP_BASE}/pl-questions`]
    .filter((s, idx, arr) => !(s === "" && arr[idx - 1] === ""))
    .join("\n");
  return { subject, html, text };
}

// =============================================================================
// Daily digest -> each RM / RD (one email per person, all their sites)
// =============================================================================

export async function runPlReviewerDigest(env: Env, nowMs: number): Promise<DigestResult> {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const items = await sbFetch<ItemRow[]>(
    env,
    "GET",
    `pl_question_item?status=in.(open,escalated)&select=*&limit=5000`
  );
  if (items.length === 0) return { sites: 0, sent: 0, skippedNoEmail: [] };
  const qids = [...new Set(items.map((i) => i.question_id))];
  const questions = await sbFetch<QuestionRow[]>(env, "GET", `pl_question?id=${inList(qids)}&select=*`);
  const qById = new Map(questions.map((q) => [q.id, q]));
  const live = items.filter((i) => {
    const s = qById.get(i.question_id)?.status;
    return s !== undefined && s !== "draft" && s !== "closed";
  });
  const codes = [...new Set(live.map((i) => i.location_code))];
  const locs = await loadLocationsByCode(env, codes);

  // recipient (lower-cased) -> { display address, open lines, escalated lines }
  const byPerson = new Map<string, { to: string; open: ItemRow[]; escalated: ItemRow[] }>();
  const skipped = new Set<string>();
  for (const i of live) {
    const loc = locs.get(i.location_code);
    const rm = (loc?.rm_email ?? "").trim();
    const rd = (loc?.am_email ?? "").trim();
    const to = i.status === "escalated" ? rd || rm : rm || rd;
    if (!to) {
      skipped.add(i.location_code);
      continue;
    }
    const key = to.toLowerCase();
    const b = byPerson.get(key) ?? { to, open: [], escalated: [] };
    byPerson.set(key, b);
    (i.status === "escalated" ? b.escalated : b.open).push(i);
  }

  const result: DigestResult = { sites: codes.length, sent: 0, skippedNoEmail: [...skipped] };
  for (const [key, b] of byPerson) {
    const email = renderReviewerDigest(b.open, b.escalated, qById, locs);
    try {
      const r = await enqueueOutboundEmail(env, {
        source_worker: SOURCE_WORKER,
        source_kind: KIND_REVIEWER_DIGEST,
        source_id: `${key}:${day}`,
        recipient: b.to,
        subject: email.subject,
        body_html: email.html,
        body_text: email.text
      });
      if (!r.was_duplicate) result.sent += 1;
    } catch (err) {
      console.error("[pl-questions.reviewer-digest] enqueue failed", key, err);
    }
  }
  return result;
}

function renderReviewerDigest(
  open: ItemRow[],
  escalated: ItemRow[],
  qById: Map<string, QuestionRow>,
  locs: Map<string, PlLocation>
): { subject: string; html: string; text: string } {
  const total = open.length + escalated.length;
  const subject = `P&L questions: ${total} line${total === 1 ? "" : "s"} waiting on you`;
  const section = (title: string, items: ItemRow[]) => {
    if (items.length === 0) return { html: "", text: "" };
    const sorted = [...items].sort((a, b) =>
      locationLabel(locs.get(a.location_code), a.location_code).localeCompare(
        locationLabel(locs.get(b.location_code), b.location_code)
      )
    );
    const shown = sorted.slice(0, MAX_ROWS);
    const rows = shown
      .map((i) => {
        const q = qById.get(i.question_id);
        const site = locationLabel(locs.get(i.location_code), i.location_code);
        return `<tr><td ${TD}><a href="${escapeHtml(questionUrl(i.question_id))}">${escapeHtml(site)}${
          q ? ` &middot; ${escapeHtml(monthLabel(q.pl_month))}` : ""
        }</a></td>${lineCells(i)}</tr>`;
      })
      .join("");
    const more = items.length > shown.length ? `<p style="color:#6b7280">…and ${items.length - shown.length} more.</p>` : "";
    return {
      html:
        `<h3 style="margin:20px 0 8px;color:#0E2745">${escapeHtml(title)} (${items.length})</h3>` +
        `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%">` +
        `<tr><th ${TH}>Site / P&amp;L</th><th ${TH}>Account</th><th ${TH}>Document</th><th ${TH}>Vendor / memo</th><th ${TH}>Amount</th></tr>` +
        rows +
        `</table>` +
        more,
      text: [
        `${title} (${items.length}):`,
        ...shown.map(
          (i) => `${locationLabel(locs.get(i.location_code), i.location_code)} | ${lineText(i)} | ${questionUrl(i.question_id)}`
        )
      ].join("\n")
    };
  };
  const o = section("Waiting on your answer", open);
  const e = section("Escalated", escalated);
  const html = wrapInEmailShell(
    `<h2 style="margin:0 0 12px;color:#0E2745">P&amp;L questions waiting on you</h2>` +
      `<p>These lines are new, or the site has replied.</p>` +
      button(`${APP_BASE}/pl-questions`, "Open P&L Questions") +
      o.html +
      e.html,
    { title: subject, preheader: subject }
  );
  const text = [subject, "", o.text, "", e.text, "", `${APP_BASE}/pl-questions`]
    .filter((s, idx, arr) => !(s === "" && arr[idx - 1] === ""))
    .join("\n");
  return { subject, html, text };
}

// =============================================================================
// Daily purge of abandoned drafts
// =============================================================================

export async function purgeStaleDrafts(env: Env): Promise<number> {
  const n = await sbFetch<number>(env, "POST", "rpc/pl_question_purge_stale_drafts", {});
  return typeof n === "number" ? n : 0;
}
