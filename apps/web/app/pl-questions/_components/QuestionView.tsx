"use client";

// A submitted P&L question: one card per flagged line, each with its own
// thread. The RM answers, asks the site, escalates or resolves each line; the
// site replies. A site reply on an answered, waiting or resolved line hands
// it back to the RM (the worker does that, not this page).

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import { closeAction, commentAction, reopenAction, reviewAction } from "../actions";
import {
  ISSUE_LABEL,
  RESOLUTION_LABEL,
  ROLE_LABEL,
  fmtMoney,
  monthLabel,
  stamp,
  type Comment,
  type Item,
  type ItemStatus,
  type QuestionDetail,
  type ResolutionType
} from "../_lib/types";
import { ItemStatusPill, QuestionStatusPill } from "./Pills";
import ExportBar from "./ExportBar";

const SITE_FIRST: Record<ItemStatus, number> = { needs_info: 0, answered: 1, open: 2, escalated: 3, resolved: 4 };
const RM_FIRST: Record<ItemStatus, number> = { open: 0, escalated: 1, needs_info: 2, answered: 3, resolved: 4 };

export default function QuestionView({ detail }: { detail: QuestionDetail }) {
  const router = useRouter();
  const q = detail.question;
  const reviewer = detail.can_review;
  const viewer = reviewer || (detail.role !== null && detail.role !== "site") ? "reviewer" : "site";
  const [closing, startClose] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // Site logins are shared: the name defaults to whoever submitted, editable.
  const [authorName, setAuthorName] = useState(detail.role === "site" ? (q.submitted_by_name ?? "") : "");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const byItem = new Map<string | null, Comment[]>();
  for (const c of detail.comments) {
    const list = byItem.get(c.item_id) ?? [];
    list.push(c);
    byItem.set(c.item_id, list);
  }
  const order = viewer === "site" ? SITE_FIRST : RM_FIRST;
  const items = [...detail.items].sort((a, b) => order[a.status] - order[b.status]);

  function close() {
    if (!window.confirm("Close this P&L question? Nobody can comment on it afterwards.")) return;
    startClose(async () => {
      const r = await closeAction(q.id);
      if (!r.ok) return setError(r.error);
      router.refresh();
    });
  }

  function reopen() {
    startClose(async () => {
      const r = await reopenAction(q.id);
      if (!r.ok) return setError(r.error);
      router.refresh();
    });
  }

  const counts = detail.items.reduce<Record<ItemStatus, number>>(
    (acc, i) => ({ ...acc, [i.status]: acc[i.status] + 1 }),
    { open: 0, answered: 0, needs_info: 0, escalated: 0, resolved: 0 }
  );

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-splash-navy">
            {detail.location.label} — {monthLabel(q.pl_month)} P&amp;L
          </h1>
          <p className="mt-1 text-sm text-splash-navy/70">
            Asked by {q.submitted_by_name ?? q.created_by_email ?? "—"}
            {q.submitted_at ? `, ${stamp(q.submitted_at)}` : ""}. {detail.items.length} line
            {detail.items.length === 1 ? "" : "s"}: {counts.resolved} resolved
            {counts.needs_info ? `, ${counts.needs_info} waiting on the site` : ""}
            {counts.open ? `, ${counts.open} waiting on the RM` : ""}
            {counts.escalated ? `, ${counts.escalated} escalated` : ""}.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <QuestionStatusPill status={q.status} />
          {detail.can_close ? (
            <button
              type="button"
              onClick={close}
              disabled={closing}
              className="rounded-splash-sm border border-gray-light px-3 py-1 text-sm"
            >
              {closing ? "Closing…" : "Close question"}
            </button>
          ) : null}
          {detail.can_reopen ? (
            <button
              type="button"
              onClick={reopen}
              disabled={closing}
              className="rounded-splash-sm border border-gray-light px-3 py-1 text-sm"
            >
              {closing ? "Reopening…" : "Reopen question"}
            </button>
          ) : null}
        </div>
      </header>

      {detail.can_comment ? (
        <label className="block max-w-sm text-xs font-semibold text-splash-navy/70">
          {detail.role === "site" ? "Your name (shown on your replies)" : "Your name on comments (optional)"}
          <input
            className="mt-1 w-full rounded-splash-sm border border-gray-light px-3 py-2 text-sm"
            maxLength={120}
            value={authorName}
            onChange={(e) => setAuthorName(e.target.value)}
          />
        </label>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      ) : null}

      <ExportBar
        items={items}
        selected={selected}
        setSelected={setSelected}
        siteLabel={detail.location.label}
        plMonth={q.pl_month}
        askedBy={q.submitted_by_name ?? q.created_by_email ?? ""}
        commentsByItem={byItem}
      />

      <ul className="space-y-4">
        {items.map((i) => (
          <ItemCard
            key={i.id}
            questionId={q.id}
            item={i}
            comments={byItem.get(i.id) ?? []}
            viewer={viewer}
            canReview={reviewer}
            canComment={detail.can_comment}
            authorName={authorName}
            checked={selected.has(i.id)}
            onToggle={() => toggle(i.id)}
          />
        ))}
      </ul>

      <section className="rounded-splash-md border border-gray-light bg-white p-4">
        <h2 className="text-base font-bold text-splash-navy">General notes</h2>
        <p className="text-xs text-splash-navy/60">About the whole P&amp;L rather than one line.</p>
        <Thread comments={byItem.get(null) ?? []} />
        {detail.can_comment ? (
          <Composer questionId={q.id} itemId={null} canReview={false} authorName={authorName} itemStatus={null} />
        ) : null}
      </section>

      <details className="text-sm">
        <summary className="cursor-pointer text-splash-navy/70">History ({detail.events.length})</summary>
        <ul className="mt-2 space-y-1 text-xs text-splash-navy/70">
          {detail.events.map((e) => (
            <li key={e.id}>
              {stamp(e.created_at)} · {e.actor_email ?? "system"} · {e.event.replace(/_/g, " ")}
              {e.from_status || e.to_status ? ` (${e.from_status ?? "—"} → ${e.to_status ?? "—"})` : ""}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function ItemCard({
  questionId,
  item,
  comments,
  viewer,
  canReview,
  canComment,
  authorName,
  checked,
  onToggle
}: {
  questionId: string;
  item: Item;
  comments: Comment[];
  viewer: "site" | "reviewer";
  canReview: boolean;
  canComment: boolean;
  authorName: string;
  checked: boolean;
  onToggle: () => void;
}) {
  const hot = viewer === "site" ? item.status === "needs_info" : item.status === "open" || item.status === "escalated";
  return (
    <li className={`rounded-splash-md border bg-white p-4 ${hot ? "border-amber-300" : "border-gray-light"}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2 text-sm text-splash-navy">
          <input
            type="checkbox"
            className="mt-1"
            aria-label={`Select ${item.account_no} ${fmtMoney(item.amount)} for export`}
            checked={checked}
            onChange={onToggle}
          />
          <div>
          <p className="font-semibold">
            {item.account_no}
            {item.account_name ? ` ${item.account_name}` : ""}
          </p>
          <p className="text-xs text-splash-navy/60">
            {[item.financial_row, item.type_name].filter(Boolean).join(" › ")}
          </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-base font-bold text-splash-navy">{fmtMoney(item.amount)}</span>
          <ItemStatusPill status={item.status} viewer={viewer} />
        </div>
      </div>

      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
        <Field label="Date" value={item.transaction_date} />
        <Field label="Type" value={item.trans_type} />
        <Field label="Document" value={item.document_no} />
        <Field label="Reference" value={item.transaction_ref} />
        <Field label="Vendor" value={item.vendor_name} />
        <Field label="Memo" value={item.memo} />
        <Field label="Memo (2)" value={item.memo_2} />
      </dl>

      <div className="mt-3 rounded-splash-sm bg-gray-light/30 p-3 text-sm text-splash-navy">
        <p className="text-xs font-semibold uppercase tracking-wide text-splash-navy/60">
          {ISSUE_LABEL[item.issue_type]}
        </p>
        {item.issue_type === "miscategorized" && item.suggested_category ? (
          <p className="mt-1">
            <strong>Should be in:</strong> {item.suggested_category}
          </p>
        ) : null}
        {item.issue_type === "appears_wrong" && item.expected_amount !== null && item.expected_amount !== "" ? (
          <p className="mt-1">
            <strong>Expected:</strong> {fmtMoney(item.expected_amount)}
          </p>
        ) : null}
        {/* Before the form tied the category box to "Miscategorized", people
            typed their question there; show that text as the question. */}
        {item.issue_type !== "miscategorized" && item.suggested_category ? (
          <p className="mt-1 whitespace-pre-line">{item.suggested_category}</p>
        ) : null}
        {item.explanation ? <p className="mt-1 whitespace-pre-line">{item.explanation}</p> : null}
      </div>

      {item.status === "resolved" && item.resolution_type ? (
        <p className="mt-2 text-xs text-emerald-800">
          Resolved: {RESOLUTION_LABEL[item.resolution_type]}
          {item.resolved_by_email ? ` by ${item.resolved_by_email}` : ""}
          {item.resolved_at ? `, ${stamp(item.resolved_at)}` : ""}
        </p>
      ) : null}

      <Thread comments={comments} />
      {canComment ? (
        <Composer
          questionId={questionId}
          itemId={item.id}
          canReview={canReview}
          authorName={authorName}
          itemStatus={item.status}
        />
      ) : null}
    </li>
  );
}

function Field({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <div>
      <dt className="text-splash-navy/50">{label}</dt>
      <dd className="text-splash-navy">{value}</dd>
    </div>
  );
}

function Thread({ comments }: { comments: Comment[] }) {
  if (comments.length === 0) return null;
  return (
    <ul className="mt-3 space-y-2">
      {comments.map((c) => (
        <li
          key={c.id}
          className={`rounded-splash-sm px-3 py-2 text-sm ${
            c.author_role === "site" ? "bg-blue-50" : "bg-emerald-50"
          }`}
        >
          {/* React escapes the text; whitespace-pre-line keeps line breaks. */}
          <p className="whitespace-pre-line text-splash-navy">{c.body}</p>
          <p className="mt-1 text-[0.6875rem] text-splash-navy/50">
            {c.author_name ?? c.author_email ?? "—"}
            {c.author_role ? ` (${ROLE_LABEL[c.author_role]})` : ""} · {stamp(c.created_at)}
          </p>
        </li>
      ))}
    </ul>
  );
}

type Action = "reply" | "answered" | "needs_info" | "escalated" | "resolved" | "open";

function Composer({
  questionId,
  itemId,
  canReview,
  authorName,
  itemStatus
}: {
  questionId: string;
  itemId: string | null;
  canReview: boolean;
  authorName: string;
  itemStatus: ItemStatus | null;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [resolution, setResolution] = useState<ResolutionType>("explained");

  function run(action: Action) {
    setError(null);
    const text = body.trim();
    if ((action === "reply" || action === "answered" || action === "needs_info") && !text) {
      return setError(action === "needs_info" ? "Write the question for the site." : "Write something first.");
    }
    start(async () => {
      const name = authorName.trim() || undefined;
      const r =
        action === "reply" || !itemId
          ? await commentAction(questionId, { item_id: itemId, body: text, author_name: name })
          : await reviewAction(questionId, itemId, {
              status: action,
              resolution_type: action === "resolved" ? resolution : undefined,
              comment: text || undefined,
              author_name: name
            });
      if (!r.ok) return setError(r.error);
      setBody("");
      router.refresh();
    });
  }

  const btn = "rounded-splash-sm px-3 py-1.5 text-xs font-semibold disabled:opacity-50";
  return (
    <div className="mt-3 space-y-2">
      <textarea
        className="w-full rounded-splash-sm border border-gray-light px-3 py-2 text-sm"
        rows={2}
        maxLength={5000}
        placeholder={canReview && itemId ? "Answer, or ask the site a question…" : "Write a reply…"}
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2">
        {canReview && itemId ? (
          <>
            <button type="button" disabled={pending} onClick={() => run("answered")} className={`${btn} bg-splash-blue text-white`}>
              Answer
            </button>
            <button type="button" disabled={pending} onClick={() => run("needs_info")} className={`${btn} border border-amber-400 text-amber-900`}>
              Ask the site
            </button>
            {itemStatus !== "escalated" ? (
              <button type="button" disabled={pending} onClick={() => run("escalated")} className={`${btn} border border-gray-light`}>
                Escalate
              </button>
            ) : null}
            <span className="flex items-center gap-1">
              <select
                className="rounded-splash-sm border border-gray-light px-2 py-1 text-xs"
                value={resolution}
                onChange={(e) => setResolution(e.target.value as ResolutionType)}
                aria-label="Resolution"
              >
                {(Object.keys(RESOLUTION_LABEL) as ResolutionType[]).map((r) => (
                  <option key={r} value={r}>
                    {RESOLUTION_LABEL[r]}
                  </option>
                ))}
              </select>
              <button type="button" disabled={pending} onClick={() => run("resolved")} className={`${btn} bg-emerald-700 text-white`}>
                Resolve
              </button>
            </span>
            {itemStatus === "resolved" ? (
              <button type="button" disabled={pending} onClick={() => run("open")} className={`${btn} border border-gray-light`}>
                Reopen
              </button>
            ) : null}
            <button type="button" disabled={pending} onClick={() => run("reply")} className={`${btn} border border-gray-light`}>
              Comment only
            </button>
          </>
        ) : (
          <button type="button" disabled={pending} onClick={() => run("reply")} className={`${btn} bg-splash-blue text-white`}>
            {pending ? "Sending…" : "Send reply"}
          </button>
        )}
        {error ? (
          <span role="alert" className="text-xs text-red-700">
            {error}
          </span>
        ) : null}
      </div>
    </div>
  );
}
