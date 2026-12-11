// P&L Questions -- the status rules, as pure functions so they can be tested
// without a network. The handlers call these and nothing else decides status.

import type { ItemStatus, QuestionStatus } from "./db.js";

/**
 * Submission status from its items.
 *   draft / closed     -> unchanged (closing is an explicit act; a draft has
 *                         not been asked yet).
 *   every item resolved -> resolved.
 *   otherwise           -> a resolved submission falls back to in_review (an
 *                         item was reopened); submitted / in_review stay put.
 *
 * `reviewerActed` moves submitted -> in_review: the RM has started on it.
 */
export function rollupQuestionStatus(
  current: QuestionStatus,
  itemStatuses: readonly ItemStatus[],
  reviewerActed = false
): QuestionStatus {
  if (current === "draft" || current === "closed") return current;
  if (itemStatuses.length > 0 && itemStatuses.every((s) => s === "resolved")) {
    return "resolved";
  }
  if (current === "resolved") return "in_review";
  if (current === "submitted" && reviewerActed) return "in_review";
  return current;
}

/**
 * What a SITE comment does to its item. Replying hands the item back to the
 * RM: an answered, waiting-on-site or resolved item becomes open again. (The
 * handoff's "a site comment on a resolved item reopens it" is the resolved
 * case; answered and needs_info follow the same logic -- the site has said
 * something the RM needs to read.) Escalated stays escalated: it is with
 * someone above the RM, and a site comment doesn't change that.
 */
export function siteReplyStatus(current: ItemStatus): ItemStatus {
  if (current === "answered" || current === "needs_info" || current === "resolved") {
    return "open";
  }
  return current;
}

/** Statuses a reviewer may set. "open" is how a reviewer reopens an item. */
export const REVIEW_TARGETS: readonly ItemStatus[] = [
  "open",
  "answered",
  "needs_info",
  "escalated",
  "resolved"
];

/** Items in these statuses are waiting on the SITE (used by the digest). */
export const WAITING_ON_SITE: readonly ItemStatus[] = ["needs_info"];

/** "YYYY-MM" or "YYYY-MM-01" -> "YYYY-MM-01"; null when malformed. */
export function parseMonth(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(v.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12) return null;
  return `${m[1]}-${m[2]}-01`;
}
