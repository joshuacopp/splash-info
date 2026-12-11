// P&L Questions -- PostgREST plumbing and row types.

import type { Env } from "../index.js";

export class DbError extends Error {
  constructor(
    public status: number,
    public body: string
  ) {
    super(`supabase ${status}: ${body.slice(0, 300)}`);
  }
  /** Postgres unique_violation, as PostgREST reports it. */
  get isUniqueViolation(): boolean {
    return this.status === 409 || this.body.includes("23505");
  }
}

/** One PostgREST call with the service key. Throws DbError on non-2xx. */
export async function sbFetch<T>(
  env: Env,
  method: string,
  pathAndQuery: string,
  body?: unknown,
  prefer?: string
): Promise<T> {
  const headers: Record<string, string> = {
    apikey: env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (prefer) headers.Prefer = prefer;
  const resp = await fetch(`${env.SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await resp.text();
  if (!resp.ok) throw new DbError(resp.status, text);
  return (text ? JSON.parse(text) : null) as T;
}

/** Quote values for a PostgREST in.(...) list. */
export function inList(values: readonly (string | number)[]): string {
  return `in.(${values
    .map((v) => (typeof v === "number" ? String(v) : `"${v.replace(/["\\]/g, "\\$&")}"`))
    .join(",")})`;
}

export const QUESTION_STATUSES = ["draft", "submitted", "in_review", "resolved", "closed"] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

export const ITEM_STATUSES = ["open", "answered", "needs_info", "escalated", "resolved"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const ISSUE_TYPES = ["dont_understand", "miscategorized", "appears_wrong", "other"] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];

export const RESOLUTION_TYPES = [
  "explained",
  "reclass_requested",
  "correction_requested",
  "no_change"
] as const;
export type ResolutionType = (typeof RESOLUTION_TYPES)[number];

export interface QuestionRow {
  id: string;
  location_code: string;
  pl_month: string;
  submitted_by_name: string | null;
  created_by: string | null;
  created_by_email: string | null;
  status: QuestionStatus;
  submitted_at: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ItemRow {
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
  resolved_by: string | null;
  resolved_by_email: string | null;
  created_at: string;
  updated_at: string;
}

export interface CommentRow {
  id: string;
  question_id: string;
  item_id: string | null;
  author_name: string | null;
  author_email: string | null;
  author_user_id: string | null;
  author_role: "site" | "rm" | "rd" | "admin" | null;
  body: string;
  created_at: string;
}

export interface EventRow {
  id: string;
  question_id: string;
  item_id: string | null;
  actor_email: string | null;
  event: string;
  from_status: string | null;
  to_status: string | null;
  detail: unknown;
  created_at: string;
}

/** The line key the browser builds: document_no|account_no|amount(2dp). */
export function itemLineKey(i: Pick<ItemRow, "document_no" | "account_no" | "amount">): string {
  return `${i.document_no}|${i.account_no}|${Number(i.amount).toFixed(2)}`;
}

export async function getQuestion(env: Env, id: string): Promise<QuestionRow | null> {
  const rows = await sbFetch<QuestionRow[]>(
    env,
    "GET",
    `pl_question?id=eq.${encodeURIComponent(id)}&select=*`
  );
  return rows[0] ?? null;
}

export async function getItems(env: Env, questionId: string): Promise<ItemRow[]> {
  return sbFetch<ItemRow[]>(
    env,
    "GET",
    `pl_question_item?question_id=eq.${encodeURIComponent(questionId)}&select=*&order=account_no.asc,transaction_date.asc.nullslast,created_at.asc`
  );
}

export async function logEvent(
  env: Env,
  ev: {
    question_id: string;
    item_id?: string | null;
    actor_email: string | null;
    actor_user_id: string | null;
    event: string;
    from_status?: string | null;
    to_status?: string | null;
    detail?: unknown;
  }
): Promise<void> {
  // The audit row is written after the change it records. A failure is logged
  // loudly but does not undo a change that already happened.
  try {
    await sbFetch(env, "POST", "pl_question_event", [ev], "return=minimal");
  } catch (err) {
    console.error("[pl-questions] event log failed", ev.event, err);
  }
}
