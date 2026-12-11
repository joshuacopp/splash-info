"use server";

// P&L Questions server actions. These deliberately do NOT re-check
// permissions: the worker owns that rule, and a second copy here would drift.
// The UI hides controls using the can_* flags the worker itself computed.

import { revalidatePath } from "next/cache";

import { getFlagged, plWrite } from "./_lib/worker-fetch";
import type {
  Comment,
  FlaggedLine,
  IssueType,
  Item,
  ItemStatus,
  Question,
  QuestionStatus,
  ResolutionType
} from "./_lib/types";

export type Result<T = undefined> = { ok: true; data: T } | { ok: false; error: string };

const ERRORS: Record<string, string> = {
  unauthenticated: "Your session has ended. Sign in again.",
  no_accessible_locations: "Your account isn't a contact on any location.",
  not_found: "That P&L question doesn't exist, or isn't one of your sites'.",
  not_a_draft: "This has already been submitted, so it can't be changed here.",
  bad_location: "Choose a location.",
  bad_month: "Choose the P&L month.",
  name_required: "Type your name before submitting.",
  no_items: "Tick at least one line before submitting.",
  too_many_items: "That's more lines than one question can hold (500). Split it into two.",
  reviewer_only: "Only the RM, RD or an admin can do that.",
  resolution_required: "Choose how the line was resolved.",
  comment_required: "Write the answer or the question for the site.",
  closed: "This question is closed.",
  not_open: "This question is closed.",
  not_submitted: "Submit the question first.",
  empty_comment: "Write something first.",
  item_changed: "Someone else just updated this line. Refresh and try again.",
  question_changed: "Someone else just updated this question. Refresh and try again.",
  impersonation_view_only: "You're viewing as another user, read-only."
};

function humanize(code: string): string {
  return ERRORS[code] ?? `Something went wrong (${code}).`;
}

async function run<T>(
  fn: () => Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }>,
  revalidate?: string
): Promise<Result<T>> {
  try {
    const r = await fn();
    if (!r.ok) return { ok: false, error: humanize(r.error) };
    if (revalidate) revalidatePath(revalidate);
    return { ok: true, data: r.data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const enc = encodeURIComponent;

export async function createDraftAction(input: {
  location_code: string;
  pl_month: string;
  submitted_by_name: string;
}): Promise<Result<{ question: Question }>> {
  return run(() => plWrite<{ question: Question }>("", "POST", input), "/pl-questions");
}

export async function updateDraftAction(
  id: string,
  patch: { pl_month?: string; submitted_by_name?: string }
): Promise<Result<{ question: Question }>> {
  return run(() => plWrite<{ question: Question }>(`/${enc(id)}`, "PATCH", patch));
}

export async function deleteDraftAction(id: string): Promise<Result<unknown>> {
  return run(() => plWrite(`/${enc(id)}`, "DELETE"), "/pl-questions");
}

/** One line as sent to the worker: the copied P&L fields plus the question. */
export interface LinePayload {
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
  amount: number;
  source_sheet: string;
  source_row: number;
  issue_type: IssueType;
}

export async function addItemsAction(
  id: string,
  lines: LinePayload[]
): Promise<Result<{ items: Item[]; conflicts: (FlaggedLine & { same_question: boolean })[] }>> {
  return run(() =>
    plWrite<{ items: Item[]; conflicts: (FlaggedLine & { same_question: boolean })[] }>(
      `/${enc(id)}/items`,
      "POST",
      { lines }
    )
  );
}

export async function patchItemAction(
  id: string,
  itemId: string,
  patch: {
    issue_type?: IssueType;
    suggested_category?: string;
    expected_amount?: string;
    explanation?: string;
  }
): Promise<Result<{ item: Item }>> {
  return run(() => plWrite<{ item: Item }>(`/${enc(id)}/items/${enc(itemId)}`, "PATCH", patch));
}

export async function removeItemAction(id: string, itemId: string): Promise<Result<unknown>> {
  return run(() => plWrite(`/${enc(id)}/items/${enc(itemId)}`, "DELETE"));
}

export async function submitAction(id: string): Promise<Result<{ question: Question }>> {
  return run(() => plWrite<{ question: Question }>(`/${enc(id)}/submit`, "POST"), "/pl-questions");
}

export async function commentAction(
  id: string,
  input: { item_id: string | null; body: string; author_name?: string }
): Promise<Result<{ comment: Comment; item: Item | null; question_status: QuestionStatus }>> {
  return run(
    () =>
      plWrite<{ comment: Comment; item: Item | null; question_status: QuestionStatus }>(
        `/${enc(id)}/comments`,
        "POST",
        input
      ),
    `/pl-questions/${id}`
  );
}

export async function reviewAction(
  id: string,
  itemId: string,
  input: { status: ItemStatus; resolution_type?: ResolutionType; comment?: string; author_name?: string }
): Promise<Result<{ item: Item; question_status: QuestionStatus }>> {
  return run(
    () =>
      plWrite<{ item: Item; question_status: QuestionStatus }>(
        `/${enc(id)}/items/${enc(itemId)}/review`,
        "POST",
        input
      ),
    `/pl-questions/${id}`
  );
}

export async function closeAction(id: string): Promise<Result<{ question: Question }>> {
  return run(() => plWrite<{ question: Question }>(`/${enc(id)}/close`, "POST"), `/pl-questions/${id}`);
}

export async function reopenAction(id: string): Promise<Result<{ question: Question }>> {
  return run(() => plWrite<{ question: Question }>(`/${enc(id)}/reopen`, "POST"), `/pl-questions/${id}`);
}

/** Sheet NAMES and hidden flags only -- never cell data. Fire and forget: a
 *  failed log (e.g. view-only impersonation) must not stop the user. */
export async function logTabScanAction(input: {
  location_code: string;
  pl_month: string;
  file_name: string;
  sheet_names: { name: string; hidden: 0 | 1 | 2 }[];
  matched_sheet: string | null;
  matched: boolean;
}): Promise<void> {
  try {
    await plWrite("/tab-scan", "POST", input);
  } catch {
    // diagnostic only
  }
}

export async function flaggedAction(location: string): Promise<Result<FlaggedLine[]>> {
  try {
    const lines = await getFlagged(location);
    if (lines === null) return { ok: false, error: humanize("not_found") };
    return { ok: true, data: lines };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
