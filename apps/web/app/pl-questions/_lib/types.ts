// Wire shapes from splash-forms /forms/api/pl-questions (src/pl-questions/).
// Client-safe: no server imports.

export type PlRole = "site" | "rm" | "rd" | "admin";
export type QuestionStatus = "draft" | "submitted" | "in_review" | "resolved" | "closed";
export type ItemStatus = "open" | "answered" | "needs_info" | "escalated" | "resolved";
export type IssueType = "dont_understand" | "miscategorized" | "appears_wrong" | "other";
export type ResolutionType = "explained" | "reclass_requested" | "correction_requested" | "no_change";

export interface PlContextLocation {
  location_code: string;
  label: string;
  site_number: number;
  site: string | null;
  mla_location: string | null;
  location_pretty: string | null;
  role: PlRole;
}

export interface PlContext {
  is_admin: boolean;
  email: string;
  locations: PlContextLocation[];
}

export interface Question {
  id: string;
  location_code: string;
  pl_month: string;
  submitted_by_name: string | null;
  created_by_email: string | null;
  status: QuestionStatus;
  submitted_at: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface QuestionListRow extends Question {
  location_label: string;
  role: PlRole | null;
  can_review: boolean;
  item_counts: Record<ItemStatus, number>;
  item_total: number;
}

export interface Item {
  id: string;
  question_id: string;
  location_code: string;
  financial_row: string | null;
  type_name: string | null;
  account_no: string;
  account_name: string | null;
  trans_type: string | null;
  transaction_date: string | null;
  document_no: string;
  transaction_ref: string | null;
  vendor_name: string | null;
  memo: string | null;
  memo_2: string | null;
  amount: number | string;
  source_sheet: string | null;
  source_row: number | null;
  issue_type: IssueType;
  suggested_category: string | null;
  expected_amount: number | string | null;
  explanation: string | null;
  status: ItemStatus;
  resolution_type: ResolutionType | null;
  resolved_at: string | null;
  resolved_by_email: string | null;
  line_key: string;
  created_at: string;
}

export interface Comment {
  id: string;
  question_id: string;
  item_id: string | null;
  author_name: string | null;
  author_email: string | null;
  author_role: PlRole | null;
  body: string;
  created_at: string;
}

export interface QuestionEvent {
  id: string;
  item_id: string | null;
  actor_email: string | null;
  event: string;
  from_status: string | null;
  to_status: string | null;
  created_at: string;
}

export interface QuestionDetail {
  question: Question;
  location: {
    location_code: string;
    label: string;
    site: string | null;
    mla_location: string | null;
    location_pretty: string | null;
  };
  items: Item[];
  comments: Comment[];
  events: QuestionEvent[];
  role: PlRole | null;
  can_edit: boolean;
  can_review: boolean;
  can_comment: boolean;
  can_close: boolean;
  can_reopen: boolean;
}

/** A line already flagged at the site, from GET .../flagged. */
export interface FlaggedLine {
  line_key: string;
  document_no: string;
  item_id: string;
  item_status: ItemStatus;
  question_id: string;
  question_status: QuestionStatus;
  submitted_by_name: string | null;
  created_by_email: string | null;
  created_at: string;
  submitted_at: string | null;
  pl_month: string;
}

export const ISSUE_LABEL: Record<IssueType, string> = {
  dont_understand: "Question about this charge",
  miscategorized: "In the wrong account",
  appears_wrong: "Amount looks wrong",
  other: "Something else"
};

export const ITEM_STATUS_LABEL: Record<ItemStatus, string> = {
  open: "Waiting on RM",
  answered: "Answered",
  needs_info: "Needs your reply",
  escalated: "Escalated",
  resolved: "Resolved"
};

export const QUESTION_STATUS_LABEL: Record<QuestionStatus, string> = {
  draft: "Draft",
  submitted: "Submitted",
  in_review: "In review",
  resolved: "Resolved",
  closed: "Closed"
};

export const RESOLUTION_LABEL: Record<ResolutionType, string> = {
  explained: "Explained",
  reclass_requested: "Reclass requested",
  correction_requested: "Correction requested",
  no_change: "No change"
};

export const ROLE_LABEL: Record<PlRole, string> = {
  site: "Site",
  rm: "RM",
  rd: "RD",
  admin: "Admin"
};

export function fmtMoney(v: number | string | null | undefined): string {
  if (v === null || v === undefined || v === "") return "";
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  const s = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n < 0 ? `-$${s}` : `$${s}`;
}

/** "2026-11-01" -> "November 2026", in UTC so the month never shifts. */
export function monthLabel(ymd: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(ymd);
  if (!m) return ymd;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "long",
    year: "numeric"
  });
}

export function stamp(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}
