// P&L Questions -- JSON API (2026-12-11).
//
// Site management flags lines from the monthly PLDetail workbook; the site's
// RM reviews them item by item, with a comment thread per line.
//
// ONLY FLAGGED LINES ARE EVER SENT HERE. The workbook is read in the browser
// (@splash/pl-detail); nothing in this file accepts or stores a whole P&L.
//
//   GET    /forms/api/pl-questions/context            caller's sites + role
//   GET    /forms/api/pl-questions/flagged?location=  every flagged line at a site (dupe check)
//   POST   /forms/api/pl-questions/tab-scan           sheet NAMES only (pl_tab_scan)
//   GET    /forms/api/pl-questions                    list
//   POST   /forms/api/pl-questions                    create draft
//   GET    /forms/api/pl-questions/{id}               detail
//   PATCH  /forms/api/pl-questions/{id}               edit draft (month, name)
//   DELETE /forms/api/pl-questions/{id}               delete draft
//   POST   /forms/api/pl-questions/{id}/items         add lines to a draft
//   PATCH  /forms/api/pl-questions/{id}/items/{iid}   edit a draft line's question
//   DELETE /forms/api/pl-questions/{id}/items/{iid}   remove a line from a draft
//   POST   /forms/api/pl-questions/{id}/items/{iid}/review   RM: status + resolution
//   POST   /forms/api/pl-questions/{id}/submit
//   POST   /forms/api/pl-questions/{id}/comments
//   POST   /forms/api/pl-questions/{id}/close         RM: close
//   POST   /forms/api/pl-questions/{id}/reopen        RM: reopen a closed question
//
// AUTHORITY: ./access.ts (email on public.locations, plus admin tier / the
// pl_questions grant). Every endpoint that takes an id re-reads the row and
// re-checks its location_code -- the id says nothing about who owns it. A
// question the caller may not read is a 404, indistinguishable from missing.

import { isOriginAllowed, json, jsonError } from "@splash/http";
import { authenticate, requireServiceKey } from "../admin/auth.js";
import type { Env } from "../index.js";
import {
  canRead,
  canReview,
  locationLabel,
  resolvePlAccess,
  roleAt,
  type PlAccess,
  type PlRole
} from "./access.js";
import {
  DbError,
  ISSUE_TYPES,
  QUESTION_STATUSES,
  RESOLUTION_TYPES,
  getItems,
  getQuestion,
  inList,
  itemLineKey,
  logEvent,
  sbFetch,
  type CommentRow,
  type EventRow,
  type IssueType,
  type ItemRow,
  type ItemStatus,
  type QuestionRow,
  type QuestionStatus,
  type ResolutionType
} from "./db.js";
import { REVIEW_TARGETS, parseMonth, rollupQuestionStatus, siteReplyStatus } from "./rules.js";
import { enqueueSubmittedEmail } from "./emails.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE = "/forms/api/pl-questions";

const MAX_LINES_PER_ADD = 200;
const MAX_ITEMS_PER_QUESTION = 500;
const LIST_LIMIT = 500;
const COMMENT_MAX = 5000;
const EXPLANATION_MAX = 4000;
const NAME_MAX = 120;

// =============================================================================
// Dispatcher
// =============================================================================

export async function handlePlQuestionsApi(
  env: Env,
  req: Request,
  ctx: ExecutionContext,
  url: URL
): Promise<Response | null> {
  const path = url.pathname;
  if (path !== BASE && !path.startsWith(`${BASE}/`)) return null;

  const sk = requireServiceKey(env);
  if (sk) return sk;

  const m = req.method;
  const isWrite = m !== "GET" && m !== "HEAD";
  if (isWrite && !isOriginAllowed(req)) return jsonError(403, "bad_origin");

  const g = await gate(env, req);
  if (!g.ok) return g.response;
  const { access } = g;

  try {
    const rest = path.slice(BASE.length).replace(/^\//, "");
    const segs = rest === "" ? [] : rest.split("/");

    if (segs.length === 0) {
      if (m === "GET") return await listQuestions(env, access, url);
      if (m === "POST") return await createDraft(env, access, req);
      return jsonError(405, "method_not_allowed");
    }
    if (segs.length === 1 && segs[0] === "context" && m === "GET") {
      return contextResponse(access);
    }
    if (segs.length === 1 && segs[0] === "flagged" && m === "GET") {
      return await listFlagged(env, access, url);
    }
    if (segs.length === 1 && segs[0] === "tab-scan" && m === "POST") {
      return await logTabScan(env, access, req);
    }

    const id = segs[0]!;
    if (!UUID_RE.test(id)) return jsonError(404, "not_found");
    const question = await getQuestion(env, id);
    if (!question || !canRead(access, question.location_code)) {
      return jsonError(404, "not_found");
    }

    if (segs.length === 1) {
      if (m === "GET") return await detail(env, access, question);
      if (m === "PATCH") return await patchDraft(env, question, req);
      if (m === "DELETE") return await deleteDraft(env, access, question);
      return jsonError(405, "method_not_allowed");
    }
    const sub = segs[1];
    if (segs.length === 2) {
      if (sub === "items" && m === "POST") return await addItems(env, access, question, req);
      if (sub === "submit" && m === "POST") return await submit(env, access, question, ctx);
      if (sub === "comments" && m === "POST") return await addComment(env, access, question, req);
      if (sub === "close" && m === "POST") return await closeQuestion(env, access, question);
      if (sub === "reopen" && m === "POST") return await reopenQuestion(env, access, question);
      return jsonError(404, "not_found");
    }
    if (sub === "items" && segs.length >= 3) {
      const itemId = segs[2]!;
      if (!UUID_RE.test(itemId)) return jsonError(404, "not_found");
      if (segs.length === 3 && m === "PATCH") {
        return await patchDraftItem(env, question, itemId, req);
      }
      if (segs.length === 3 && m === "DELETE") {
        return await deleteDraftItem(env, access, question, itemId);
      }
      if (segs.length === 4 && segs[3] === "review" && m === "POST") {
        return await reviewItem(env, access, question, itemId, req);
      }
    }
    return jsonError(404, "not_found");
  } catch (err) {
    console.error("[pl-questions] handler failed", m, path, err);
    return jsonError(500, "internal_error");
  }
}

async function gate(
  env: Env,
  req: Request
): Promise<{ ok: true; access: PlAccess } | { ok: false; response: Response }> {
  const auth = await authenticate(req, env);
  if (auth.status !== "authenticated") {
    return { ok: false, response: jsonError(401, "unauthenticated") };
  }
  let access: PlAccess;
  try {
    access = await resolvePlAccess(env, auth.session);
  } catch (err) {
    // Fail closed, and say so: an unreadable permission source is not "no sites".
    console.error("[pl-questions] access lookup failed", err);
    return { ok: false, response: jsonError(503, "access_lookup_failed") };
  }
  if (!access.isAdmin && access.locations.size === 0) {
    return { ok: false, response: jsonError(403, "no_accessible_locations") };
  }
  return { ok: true, access };
}

// =============================================================================
// Input helpers
// =============================================================================

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const v = (await req.json()) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Trimmed string capped at `max`, or null when blank / not a string. */
function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s === "" ? null : s.slice(0, max);
}

function money(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v * 100) / 100;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.replace(/[$,\s]/g, ""));
    if (Number.isFinite(n)) return Math.round(n * 100) / 100;
  }
  return null;
}

function isoDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCDate() === Number(m[3]) ? v.trim() : null;
}

function isIssueType(v: unknown): v is IssueType {
  return typeof v === "string" && (ISSUE_TYPES as readonly string[]).includes(v);
}

function isResolutionType(v: unknown): v is ResolutionType {
  return typeof v === "string" && (RESOLUTION_TYPES as readonly string[]).includes(v);
}

function actor(access: PlAccess) {
  return { actor_email: access.email || null, actor_user_id: access.userId };
}

// =============================================================================
// context / flagged / tab-scan
// =============================================================================

function contextResponse(access: PlAccess): Response {
  const locations = [...access.locations.values()]
    .map((l) => ({
      location_code: l.location_code,
      label: locationLabel(l, l.location_code),
      site_number: l.site_number,
      site: l.site,
      mla_location: l.mla_location,
      location_pretty: l.location_pretty,
      role: l.role
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return json({ is_admin: access.isAdmin, email: access.email, locations });
}

interface FlaggedLine {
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

/** Every flagged line at one site, with the question it belongs to. Small by
 *  construction (only flagged lines are stored), so the browser matches it
 *  against the whole sheet rather than POSTing thousands of line keys. */
async function flaggedAt(env: Env, locationCode: string): Promise<FlaggedLine[]> {
  const items = await sbFetch<
    Pick<ItemRow, "id" | "question_id" | "document_no" | "account_no" | "amount" | "status">[]
  >(
    env,
    "GET",
    `pl_question_item?location_code=eq.${encodeURIComponent(locationCode)}&select=id,question_id,document_no,account_no,amount,status&limit=10000`
  );
  if (items.length === 0) return [];
  const qids = [...new Set(items.map((i) => i.question_id))];
  const qs = await sbFetch<QuestionRow[]>(
    env,
    "GET",
    `pl_question?id=${inList(qids)}&select=id,status,submitted_by_name,created_by_email,created_at,submitted_at,pl_month`
  );
  const byId = new Map(qs.map((q) => [q.id, q]));
  const out: FlaggedLine[] = [];
  for (const i of items) {
    const q = byId.get(i.question_id);
    if (!q) continue;
    out.push({
      line_key: itemLineKey(i),
      document_no: i.document_no,
      item_id: i.id,
      item_status: i.status,
      question_id: q.id,
      question_status: q.status,
      submitted_by_name: q.submitted_by_name,
      created_by_email: q.created_by_email,
      created_at: q.created_at,
      submitted_at: q.submitted_at,
      pl_month: q.pl_month
    });
  }
  return out;
}

async function listFlagged(env: Env, access: PlAccess, url: URL): Promise<Response> {
  const location = url.searchParams.get("location") ?? "";
  if (!location || !canRead(access, location)) return jsonError(404, "not_found");
  return json({ lines: await flaggedAt(env, location) });
}

async function logTabScan(env: Env, access: PlAccess, req: Request): Promise<Response> {
  const body = await readJson(req);
  if (!body) return jsonError(400, "bad_json");
  const location = str(body.location_code, 100);
  if (location && !canRead(access, location)) return jsonError(404, "not_found");
  // Sheet NAMES and hidden flags only. Anything else in the body is ignored,
  // so a buggy client cannot smuggle cell data into this table.
  const raw = Array.isArray(body.sheet_names) ? body.sheet_names.slice(0, 300) : [];
  const sheets = raw
    .map((s) => {
      const o = s as { name?: unknown; hidden?: unknown };
      const name = str(o?.name, 100);
      const h = o?.hidden === 1 || o?.hidden === 2 ? o.hidden : 0;
      return name ? { name, hidden: h } : null;
    })
    .filter((s): s is { name: string; hidden: 0 | 1 | 2 } => s !== null);
  await sbFetch(
    env,
    "POST",
    "pl_tab_scan",
    [
      {
        location_code: location,
        pl_month: parseMonth(body.pl_month),
        file_name: str(body.file_name, 255),
        sheet_names: sheets,
        matched_sheet: str(body.matched_sheet, 100),
        matched: body.matched === true,
        scanned_by_email: access.email || null
      }
    ],
    "return=minimal"
  );
  return json({ ok: true });
}

// =============================================================================
// list / create / detail
// =============================================================================

async function listQuestions(env: Env, access: PlAccess, url: URL): Promise<Response> {
  const q = new URLSearchParams();
  q.set("select", "*");
  q.set("order", "created_at.desc");
  q.set("limit", String(LIST_LIMIT));

  const location = url.searchParams.get("location");
  if (location) {
    if (!canRead(access, location)) return json({ questions: [] });
    q.set("location_code", `eq.${location}`);
  } else if (!access.isAdmin) {
    // THE PERMISSION BOUNDARY: everyone but admins is confined to their sites.
    q.set("location_code", inList([...access.locations.keys()]));
  }
  const status = url.searchParams.get("status");
  if (status) {
    const wanted = status.split(",").filter((s) => (QUESTION_STATUSES as readonly string[]).includes(s));
    if (wanted.length) q.set("status", `in.(${wanted.join(",")})`);
  }
  const month = parseMonth(url.searchParams.get("month"));
  if (month) q.set("pl_month", `eq.${month}`);

  const rows = await sbFetch<QuestionRow[]>(env, "GET", `pl_question?${q}`);
  const counts = new Map<string, Record<ItemStatus, number>>();
  if (rows.length) {
    const items = await sbFetch<Pick<ItemRow, "question_id" | "status">[]>(
      env,
      "GET",
      `pl_question_item?question_id=${inList(rows.map((r) => r.id))}&select=question_id,status&limit=20000`
    );
    for (const i of items) {
      const c =
        counts.get(i.question_id) ??
        { open: 0, answered: 0, needs_info: 0, escalated: 0, resolved: 0 };
      c[i.status] += 1;
      counts.set(i.question_id, c);
    }
  }
  return json({
    questions: rows.map((r) => {
      const loc = access.locations.get(r.location_code);
      const c = counts.get(r.id) ?? { open: 0, answered: 0, needs_info: 0, escalated: 0, resolved: 0 };
      return {
        ...r,
        location_label: locationLabel(loc, r.location_code),
        role: roleAt(access, r.location_code),
        can_review: canReview(access, r.location_code),
        item_counts: c,
        item_total: c.open + c.answered + c.needs_info + c.escalated + c.resolved
      };
    })
  });
}

async function createDraft(env: Env, access: PlAccess, req: Request): Promise<Response> {
  const body = await readJson(req);
  if (!body) return jsonError(400, "bad_json");
  const location = str(body.location_code, 100);
  const month = parseMonth(body.pl_month);
  if (!location || !canRead(access, location)) return jsonError(400, "bad_location");
  if (!month) return jsonError(400, "bad_month");
  const rows = await sbFetch<QuestionRow[]>(
    env,
    "POST",
    "pl_question",
    [
      {
        location_code: location,
        pl_month: month,
        submitted_by_name: str(body.submitted_by_name, NAME_MAX),
        created_by: access.userId,
        created_by_email: access.email || null,
        status: "draft"
      }
    ],
    "return=representation"
  );
  const question = rows[0]!;
  await logEvent(env, { question_id: question.id, ...actor(access), event: "created", to_status: "draft" });
  return json({ ok: true, question }, 201);
}

async function detail(env: Env, access: PlAccess, question: QuestionRow): Promise<Response> {
  const qid = encodeURIComponent(question.id);
  const [items, comments, events] = await Promise.all([
    getItems(env, question.id),
    sbFetch<CommentRow[]>(env, "GET", `pl_question_comment?question_id=eq.${qid}&select=*&order=created_at.asc&limit=2000`),
    sbFetch<EventRow[]>(env, "GET", `pl_question_event?question_id=eq.${qid}&select=*&order=created_at.asc&limit=1000`)
  ]);
  const loc = access.locations.get(question.location_code);
  const role: PlRole | null = roleAt(access, question.location_code);
  const open = question.status !== "draft" && question.status !== "closed";
  return json({
    question,
    location: {
      location_code: question.location_code,
      label: locationLabel(loc, question.location_code),
      site: loc?.site ?? null,
      mla_location: loc?.mla_location ?? null,
      location_pretty: loc?.location_pretty ?? null
    },
    items: items.map((i) => ({ ...i, line_key: itemLineKey(i) })),
    comments,
    events,
    role,
    can_edit: question.status === "draft",
    can_review: open && canReview(access, question.location_code),
    can_comment: open,
    can_close: open && canReview(access, question.location_code),
    can_reopen: question.status === "closed" && canReview(access, question.location_code)
  });
}

// =============================================================================
// Draft editing
// =============================================================================

function requireDraft(question: QuestionRow): Response | null {
  return question.status === "draft" ? null : jsonError(409, "not_a_draft");
}

/** Touch the draft so the 30-day purge counts edits to its lines' questions. */
async function touch(env: Env, question: QuestionRow): Promise<void> {
  await sbFetch(
    env,
    "PATCH",
    `pl_question?id=eq.${encodeURIComponent(question.id)}`,
    { updated_at: new Date().toISOString() },
    "return=minimal"
  );
}

async function patchDraft(env: Env, question: QuestionRow, req: Request) {
  const nd = requireDraft(question);
  if (nd) return nd;
  const body = await readJson(req);
  if (!body) return jsonError(400, "bad_json");
  const patch: Record<string, unknown> = {};
  if ("pl_month" in body) {
    const month = parseMonth(body.pl_month);
    if (!month) return jsonError(400, "bad_month");
    patch.pl_month = month;
  }
  if ("submitted_by_name" in body) patch.submitted_by_name = str(body.submitted_by_name, NAME_MAX);
  if (Object.keys(patch).length === 0) return json({ ok: true, question });
  const rows = await sbFetch<QuestionRow[]>(
    env,
    "PATCH",
    `pl_question?id=eq.${encodeURIComponent(question.id)}&status=eq.draft`,
    patch,
    "return=representation"
  );
  if (!rows[0]) return jsonError(409, "not_a_draft");
  return json({ ok: true, question: rows[0] });
}

async function deleteDraft(env: Env, access: PlAccess, question: QuestionRow) {
  const nd = requireDraft(question);
  if (nd) return nd;
  try {
    const rows = await sbFetch<{ id: string }[]>(
      env,
      "DELETE",
      `pl_question?id=eq.${encodeURIComponent(question.id)}&status=eq.draft`,
      undefined,
      "return=representation"
    );
    if (!rows[0]) return jsonError(409, "not_a_draft");
  } catch (err) {
    // The SQL trigger refuses non-draft deletes; a race with submit lands here.
    if (err instanceof DbError) return jsonError(409, "not_a_draft");
    throw err;
  }
  console.log("[pl-questions] draft deleted", question.id, access.email);
  return json({ ok: true });
}

interface LineInput {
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
  source_sheet: string | null;
  source_row: number | null;
  issue_type: IssueType;
  suggested_category: string | null;
  expected_amount: number | null;
  explanation: string | null;
}

function parseLine(v: unknown): LineInput | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const account_no = str(o.account_no, 50);
  const document_no = str(o.document_no, 100);
  const amount = typeof o.amount === "number" && Number.isFinite(o.amount) ? Math.round(o.amount * 100) / 100 : null;
  if (!account_no || !document_no || amount === null) return null;
  const row = typeof o.source_row === "number" && Number.isInteger(o.source_row) ? o.source_row : null;
  return {
    financial_row: str(o.financial_row, 200),
    type_name: str(o.type_name, 200),
    account_no,
    account_name: str(o.account_name, 200),
    trans_type: str(o.trans_type, 100),
    transaction_date: isoDate(o.transaction_date),
    document_no,
    transaction_ref: str(o.transaction_ref, 200),
    vendor_name: str(o.vendor_name, 200),
    memo: str(o.memo, 1000),
    memo_2: str(o.memo_2, 1000),
    amount,
    source_sheet: str(o.source_sheet, 100),
    source_row: row,
    issue_type: isIssueType(o.issue_type) ? o.issue_type : "dont_understand",
    suggested_category: str(o.suggested_category, 200),
    expected_amount: money(o.expected_amount),
    explanation: str(o.explanation, EXPLANATION_MAX)
  };
}

async function addItems(env: Env, access: PlAccess, question: QuestionRow, req: Request) {
  const nd = requireDraft(question);
  if (nd) return nd;
  const body = await readJson(req);
  const raw = Array.isArray(body?.lines) ? (body!.lines as unknown[]) : null;
  if (!raw || raw.length === 0) return jsonError(400, "no_lines");
  if (raw.length > MAX_LINES_PER_ADD) return jsonError(400, "too_many_lines");
  const lines: LineInput[] = [];
  for (const r of raw) {
    const l = parseLine(r);
    if (!l) return jsonError(400, "bad_line");
    lines.push(l);
  }

  const current = await getItems(env, question.id);
  if (current.length + lines.length > MAX_ITEMS_PER_QUESTION) {
    return jsonError(400, "too_many_items");
  }

  // Pre-check so the common case gets a precise answer naming the existing
  // question. The unique index is still the real guard (see the insert below).
  const flagged = new Map((await flaggedAt(env, question.location_code)).map((f) => [f.line_key, f]));
  const conflicts: (FlaggedLine & { same_question: boolean })[] = [];
  const toInsert: LineInput[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    const key = itemLineKey(l);
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = flagged.get(key);
    if (hit) conflicts.push({ ...hit, same_question: hit.question_id === question.id });
    else toInsert.push(l);
  }

  const inserted: ItemRow[] = [];
  for (const l of toInsert) {
    try {
      const rows = await sbFetch<ItemRow[]>(
        env,
        "POST",
        "pl_question_item",
        [{ ...l, question_id: question.id, location_code: question.location_code }],
        "return=representation"
      );
      if (rows[0]) inserted.push(rows[0]);
    } catch (err) {
      if (err instanceof DbError && err.isUniqueViolation) {
        // Lost a race with someone else flagging the same line. Re-read so
        // the answer still names who got there first.
        const again = (await flaggedAt(env, question.location_code)).find(
          (f) => f.line_key === itemLineKey(l)
        );
        if (again) conflicts.push({ ...again, same_question: again.question_id === question.id });
        continue;
      }
      throw err;
    }
  }
  if (inserted.length) {
    await touch(env, question);
    await logEvent(env, {
      question_id: question.id,
      ...actor(access),
      event: "items_added",
      detail: { count: inserted.length, item_ids: inserted.map((i) => i.id) }
    });
  }
  return json({
    ok: true,
    items: inserted.map((i) => ({ ...i, line_key: itemLineKey(i) })),
    conflicts
  });
}

async function patchDraftItem(
  env: Env,
  question: QuestionRow,
  itemId: string,
  req: Request
) {
  const nd = requireDraft(question);
  if (nd) return nd;
  const body = await readJson(req);
  if (!body) return jsonError(400, "bad_json");
  const patch: Record<string, unknown> = {};
  if ("issue_type" in body) {
    if (!isIssueType(body.issue_type)) return jsonError(400, "bad_issue_type");
    patch.issue_type = body.issue_type;
  }
  if ("suggested_category" in body) patch.suggested_category = str(body.suggested_category, 200);
  if ("expected_amount" in body) patch.expected_amount = money(body.expected_amount);
  if ("explanation" in body) patch.explanation = str(body.explanation, EXPLANATION_MAX);
  if (Object.keys(patch).length === 0) return jsonError(400, "nothing_to_change");
  const rows = await sbFetch<ItemRow[]>(
    env,
    "PATCH",
    `pl_question_item?id=eq.${encodeURIComponent(itemId)}&question_id=eq.${encodeURIComponent(question.id)}`,
    patch,
    "return=representation"
  );
  if (!rows[0]) return jsonError(404, "not_found");
  await touch(env, question);
  return json({ ok: true, item: { ...rows[0], line_key: itemLineKey(rows[0]) } });
}

async function deleteDraftItem(env: Env, access: PlAccess, question: QuestionRow, itemId: string) {
  const nd = requireDraft(question);
  if (nd) return nd;
  const rows = await sbFetch<ItemRow[]>(
    env,
    "DELETE",
    `pl_question_item?id=eq.${encodeURIComponent(itemId)}&question_id=eq.${encodeURIComponent(question.id)}`,
    undefined,
    "return=representation"
  );
  if (!rows[0]) return jsonError(404, "not_found");
  await touch(env, question);
  await logEvent(env, {
    question_id: question.id,
    ...actor(access),
    event: "item_removed",
    detail: { line_key: itemLineKey(rows[0]) }
  });
  return json({ ok: true });
}

async function submit(env: Env, access: PlAccess, question: QuestionRow, ctx: ExecutionContext) {
  const nd = requireDraft(question);
  if (nd) return nd;
  if (!question.submitted_by_name) return jsonError(400, "name_required");
  const items = await getItems(env, question.id);
  if (items.length === 0) return jsonError(400, "no_items");

  // Compare-and-set: two tabs submitting the same draft send one email.
  const rows = await sbFetch<QuestionRow[]>(
    env,
    "PATCH",
    `pl_question?id=eq.${encodeURIComponent(question.id)}&status=eq.draft`,
    { status: "submitted", submitted_at: new Date().toISOString() },
    "return=representation"
  );
  const updated = rows[0];
  if (!updated) return jsonError(409, "not_a_draft");
  await logEvent(env, {
    question_id: question.id,
    ...actor(access),
    event: "submitted",
    from_status: "draft",
    to_status: "submitted",
    detail: { item_count: items.length }
  });
  ctx.waitUntil(
    enqueueSubmittedEmail(env, updated, items).catch((err) =>
      console.error("[pl-questions] submitted email failed", question.id, err)
    )
  );
  return json({ ok: true, question: updated });
}

// =============================================================================
// Review, comments, close
// =============================================================================

/** Re-derive the submission status from its items and write it if it moved. */
async function rollup(
  env: Env,
  access: PlAccess,
  question: QuestionRow,
  reviewerActed: boolean
): Promise<QuestionStatus> {
  const items = await sbFetch<Pick<ItemRow, "status">[]>(
    env,
    "GET",
    `pl_question_item?question_id=eq.${encodeURIComponent(question.id)}&select=status`
  );
  const next = rollupQuestionStatus(question.status, items.map((i) => i.status), reviewerActed);
  if (next === question.status) return next;
  const rows = await sbFetch<QuestionRow[]>(
    env,
    "PATCH",
    `pl_question?id=eq.${encodeURIComponent(question.id)}&status=eq.${question.status}`,
    { status: next, resolved_at: next === "resolved" ? new Date().toISOString() : null },
    "return=representation"
  );
  if (!rows[0]) return question.status; // moved under us; the next write re-rolls
  await logEvent(env, {
    question_id: question.id,
    ...actor(access),
    event: "status_changed",
    from_status: question.status,
    to_status: next
  });
  return next;
}

async function getItem(env: Env, question: QuestionRow, itemId: string): Promise<ItemRow | null> {
  const rows = await sbFetch<ItemRow[]>(
    env,
    "GET",
    `pl_question_item?id=eq.${encodeURIComponent(itemId)}&question_id=eq.${encodeURIComponent(question.id)}&select=*`
  );
  return rows[0] ?? null;
}

async function insertComment(
  env: Env,
  access: PlAccess,
  question: QuestionRow,
  itemId: string | null,
  role: PlRole,
  body: string,
  authorName: string | null
): Promise<CommentRow> {
  const rows = await sbFetch<CommentRow[]>(
    env,
    "POST",
    "pl_question_comment",
    [
      {
        question_id: question.id,
        item_id: itemId,
        author_name: authorName ?? (role === "site" ? question.submitted_by_name : null) ?? access.email,
        author_email: access.email || null,
        author_user_id: access.userId,
        author_role: role,
        body
      }
    ],
    "return=representation"
  );
  return rows[0]!;
}

async function reviewItem(
  env: Env,
  access: PlAccess,
  question: QuestionRow,
  itemId: string,
  req: Request
) {
  if (!canReview(access, question.location_code)) return jsonError(403, "reviewer_only");
  if (question.status === "draft" || question.status === "closed") {
    return jsonError(409, "not_open");
  }
  const body = await readJson(req);
  if (!body) return jsonError(400, "bad_json");
  const target = body.status;
  if (typeof target !== "string" || !(REVIEW_TARGETS as readonly string[]).includes(target)) {
    return jsonError(400, "bad_status");
  }
  const status = target as ItemStatus;
  let resolution: ResolutionType | null = null;
  if (status === "resolved") {
    if (!isResolutionType(body.resolution_type)) return jsonError(400, "resolution_required");
    resolution = body.resolution_type;
  }
  const comment = str(body.comment, COMMENT_MAX);
  if ((status === "answered" || status === "needs_info") && !comment) {
    // An answer with no words, or a question to the site with no question,
    // would leave the site staring at a status change.
    return jsonError(400, "comment_required");
  }

  const item = await getItem(env, question, itemId);
  if (!item) return jsonError(404, "not_found");
  const role = roleAt(access, question.location_code) ?? "admin";

  let saved: CommentRow | null = null;
  if (comment) {
    saved = await insertComment(env, access, question, item.id, role, comment, str(body.author_name, NAME_MAX));
  }

  let updated = item;
  if (status !== item.status || resolution !== item.resolution_type) {
    const now = new Date().toISOString();
    const rows = await sbFetch<ItemRow[]>(
      env,
      "PATCH",
      `pl_question_item?id=eq.${encodeURIComponent(item.id)}&status=eq.${item.status}`,
      status === "resolved"
        ? {
            status,
            resolution_type: resolution,
            resolved_at: now,
            resolved_by: access.userId,
            resolved_by_email: access.email || null
          }
        : { status, resolution_type: null, resolved_at: null, resolved_by: null, resolved_by_email: null },
      "return=representation"
    );
    if (!rows[0]) return jsonError(409, "item_changed");
    updated = rows[0];
    await logEvent(env, {
      question_id: question.id,
      item_id: item.id,
      ...actor(access),
      event: "item_status",
      from_status: item.status,
      to_status: status,
      detail: resolution ? { resolution_type: resolution } : null
    });
  }
  const questionStatus = await rollup(env, access, question, true);
  return json({
    ok: true,
    item: { ...updated, line_key: itemLineKey(updated) },
    comment: saved,
    question_status: questionStatus
  });
}

async function addComment(env: Env, access: PlAccess, question: QuestionRow, req: Request) {
  if (question.status === "draft") return jsonError(409, "not_submitted");
  if (question.status === "closed") return jsonError(409, "closed");
  const body = await readJson(req);
  if (!body) return jsonError(400, "bad_json");
  const text = str(body.body, COMMENT_MAX);
  if (!text) return jsonError(400, "empty_comment");
  const role = roleAt(access, question.location_code) ?? "admin";

  let item: ItemRow | null = null;
  if (body.item_id !== undefined && body.item_id !== null) {
    if (typeof body.item_id !== "string" || !UUID_RE.test(body.item_id)) {
      return jsonError(400, "bad_item");
    }
    item = await getItem(env, question, body.item_id);
    if (!item) return jsonError(404, "not_found");
  }

  const saved = await insertComment(env, access, question, item?.id ?? null, role, text, str(body.author_name, NAME_MAX));

  let itemOut: ItemRow | null = item;
  let questionStatus: QuestionStatus = question.status;
  if (item && role === "site") {
    const next = siteReplyStatus(item.status);
    if (next !== item.status) {
      const rows = await sbFetch<ItemRow[]>(
        env,
        "PATCH",
        `pl_question_item?id=eq.${encodeURIComponent(item.id)}&status=eq.${item.status}`,
        { status: next, resolution_type: null, resolved_at: null, resolved_by: null, resolved_by_email: null },
        "return=representation"
      );
      if (rows[0]) {
        itemOut = rows[0];
        await logEvent(env, {
          question_id: question.id,
          item_id: item.id,
          ...actor(access),
          event: item.status === "resolved" ? "item_reopened" : "item_status",
          from_status: item.status,
          to_status: next,
          detail: { by: "site_reply" }
        });
        questionStatus = await rollup(env, access, question, false);
      }
    }
  }
  return json({
    ok: true,
    comment: saved,
    item: itemOut ? { ...itemOut, line_key: itemLineKey(itemOut) } : null,
    question_status: questionStatus
  });
}

async function closeQuestion(env: Env, access: PlAccess, question: QuestionRow) {
  if (!canReview(access, question.location_code)) return jsonError(403, "reviewer_only");
  if (question.status === "draft") return jsonError(409, "not_submitted");
  if (question.status === "closed") return json({ ok: true, question });
  const rows = await sbFetch<QuestionRow[]>(
    env,
    "PATCH",
    `pl_question?id=eq.${encodeURIComponent(question.id)}&status=eq.${question.status}`,
    { status: "closed" },
    "return=representation"
  );
  if (!rows[0]) return jsonError(409, "question_changed");
  await logEvent(env, {
    question_id: question.id,
    ...actor(access),
    event: "closed",
    from_status: question.status,
    to_status: "closed"
  });
  return json({ ok: true, question: rows[0] });
}

/**
 * Reopen a closed question (RM / RD / admin). Its status is recomputed from
 * its lines, not remembered: every line resolved -> "resolved", otherwise
 * "in_review". Nothing about the lines changes; whoever reopened it then
 * reopens individual lines, or the site replies.
 */
async function reopenQuestion(env: Env, access: PlAccess, question: QuestionRow) {
  if (!canReview(access, question.location_code)) return jsonError(403, "reviewer_only");
  if (question.status !== "closed") return json({ ok: true, question });
  const items = await getItems(env, question.id);
  const to: QuestionStatus =
    items.length > 0 && items.every((i) => i.status === "resolved") ? "resolved" : "in_review";
  const rows = await sbFetch<QuestionRow[]>(
    env,
    "PATCH",
    `pl_question?id=eq.${encodeURIComponent(question.id)}&status=eq.closed`,
    { status: to },
    "return=representation"
  );
  if (!rows[0]) return jsonError(409, "question_changed");
  await logEvent(env, {
    question_id: question.id,
    ...actor(access),
    event: "reopened",
    from_status: "closed",
    to_status: to
  });
  return json({ ok: true, question: rows[0] });
}
