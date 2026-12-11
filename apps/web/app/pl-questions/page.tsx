// P&L Questions (2026-12-11) -- list + start.
//
// TOP-LEVEL, not under /admin/*, for the same reason /action-items is: the
// audience is sites and RMs. Middleware gates it on the access cookie; the
// WORKER decides which sites and questions the caller sees (email on
// public.locations, plus admin tier / the pl_questions grant).

import Link from "next/link";

import { getMe } from "../_lib/me";
import { getPlContext, listQuestions } from "./_lib/worker-fetch";
import {
  ROLE_LABEL,
  monthLabel,
  stamp,
  type QuestionListRow
} from "./_lib/types";
import NewQuestionForm from "./_components/NewQuestionForm";
import { QuestionStatusPill } from "./_components/Pills";

export const dynamic = "force-dynamic";

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export default async function PlQuestionsPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const location = one(sp.location) || undefined;
  const showClosed = one(sp.closed) === "1";

  const session = await getMe().catch(() => null);
  if (!session) {
    return (
      <Shell>
        <p className="text-sm text-splash-navy/70">
          <Link href="/login?next=/pl-questions" className="text-splash-blue underline">
            Sign in
          </Link>{" "}
          to ask about your P&amp;L.
        </p>
      </Shell>
    );
  }

  const ctx = await getPlContext();
  if (!ctx) {
    return (
      <Shell>
        <p className="text-sm text-splash-navy/70">
          P&amp;L Questions is for the people listed as a site, Regional Manager or
          Regional Director contact on a location. Your address isn&rsquo;t on any
          location right now. If you review P&amp;Ls for every site, ask a super
          admin for the <strong>pl_questions</strong> tool.
        </p>
      </Shell>
    );
  }

  const rows = (await listQuestions({ location })) ?? [];
  const isReviewer = ctx.is_admin || ctx.locations.some((l) => l.role !== "site");

  const drafts = rows.filter((r) => r.status === "draft");
  const toReview = rows
    .filter((r) => r.can_review && (r.status === "submitted" || r.status === "in_review"))
    .filter((r) => r.item_counts.open + r.item_counts.escalated > 0 || r.status === "submitted")
    .sort((a, b) => (a.submitted_at ?? "").localeCompare(b.submitted_at ?? ""));
  const needsReply = rows.filter((r) => r.role === "site" && r.item_counts.needs_info > 0 && r.status !== "closed");
  const submitted = rows.filter((r) => r.status !== "draft" && (showClosed || r.status !== "closed"));
  const closedCount = rows.filter((r) => r.status === "closed").length;

  // Locations that actually have questions, for the filter. Admins can reach
  // every site, and a dropdown of 89 empty sites helps nobody.
  const filterSites = [...new Map(rows.map((r) => [r.location_code, r.location_label]))].sort((a, b) =>
    a[1].localeCompare(b[1])
  );

  return (
    <Shell>
      <header className="mb-6">
        <h1 className="text-2xl font-bold text-splash-navy">P&amp;L Questions</h1>
        <p className="mt-1 text-sm text-splash-navy/70">
          Flag lines on your monthly detail P&amp;L that you don&rsquo;t understand, think are
          miscategorized, or think are wrong. Your RM answers each one. The P&amp;L file is read
          on your computer; only the lines you tick are saved.
        </p>
      </header>

      <Card title="Ask about a P&L">
        <NewQuestionForm locations={ctx.locations} />
      </Card>

      {needsReply.length > 0 ? (
        <Card title="Needs your reply" tone="amber">
          <Table rows={needsReply} highlight="needs_info" />
        </Card>
      ) : null}

      {isReviewer && toReview.length > 0 ? (
        <Card title="Waiting on your review" tone="amber">
          <Table rows={toReview} highlight="open" showRole />
        </Card>
      ) : null}

      {drafts.length > 0 ? (
        <Card title="Drafts">
          <p className="mb-2 text-xs text-splash-navy/60">
            Not sent yet. Drafts nobody touches for 30 days are deleted, which frees their lines for
            someone else to ask about.
          </p>
          <Table rows={drafts} />
        </Card>
      ) : null}

      <Card title="All questions">
        <form className="mb-3 flex flex-wrap items-center gap-3 text-sm" method="get">
          {filterSites.length > 1 || location ? (
            <select
              name="location"
              defaultValue={location ?? ""}
              className="rounded-splash-sm border border-gray-light px-2 py-1"
            >
              <option value="">All my sites</option>
              {filterSites.map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          ) : null}
          <label className="flex items-center gap-1 text-splash-navy/70">
            <input type="checkbox" name="closed" value="1" defaultChecked={showClosed} /> Show closed (
            {closedCount})
          </label>
          <button type="submit" className="rounded-splash-sm border border-gray-light px-3 py-1">
            Filter
          </button>
        </form>
        {submitted.length > 0 ? (
          <Table rows={submitted} showRole={isReviewer} />
        ) : (
          <p className="text-sm text-splash-navy/60">No submitted questions yet.</p>
        )}
      </Card>
    </Shell>
  );
}

function Table({
  rows,
  highlight,
  showRole
}: {
  rows: QuestionListRow[];
  highlight?: "open" | "needs_info";
  showRole?: boolean;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-gray-light text-left text-xs text-splash-navy/60">
            <th className="py-2 pr-3">Site</th>
            <th className="py-2 pr-3">P&amp;L month</th>
            <th className="py-2 pr-3">Asked by</th>
            <th className="py-2 pr-3">Lines</th>
            <th className="py-2 pr-3">Status</th>
            <th className="py-2 pr-3">Submitted</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const c = r.item_counts;
            const parts: string[] = [`${r.item_total} line${r.item_total === 1 ? "" : "s"}`];
            if (c.needs_info) parts.push(`${c.needs_info} waiting on site`);
            if (c.open) parts.push(`${c.open} waiting on RM`);
            if (c.escalated) parts.push(`${c.escalated} escalated`);
            if (c.resolved && r.status !== "draft") parts.push(`${c.resolved} resolved`);
            const hot = highlight ? c[highlight] : 0;
            return (
              <tr key={r.id} className="border-b border-gray-light/60 align-top">
                <td className="py-2 pr-3">
                  <Link href={`/pl-questions/${r.id}`} className="font-semibold text-splash-blue underline">
                    {r.location_label}
                  </Link>
                  {showRole && r.role ? (
                    <span className="ml-1 text-xs text-splash-navy/50">({ROLE_LABEL[r.role]})</span>
                  ) : null}
                </td>
                <td className="py-2 pr-3">{monthLabel(r.pl_month)}</td>
                <td className="py-2 pr-3">{r.submitted_by_name ?? "—"}</td>
                <td className="py-2 pr-3">
                  {parts.join(" · ")}
                  {hot ? <span className="ml-1 font-semibold text-amber-800">({hot} for you)</span> : null}
                </td>
                <td className="py-2 pr-3">
                  <QuestionStatusPill status={r.status} />
                </td>
                <td className="py-2 pr-3 text-xs text-splash-navy/60">
                  {r.submitted_at ? stamp(r.submitted_at) : `Started ${stamp(r.created_at)}`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Card({
  title,
  tone,
  children
}: {
  title: string;
  tone?: "amber";
  children: React.ReactNode;
}) {
  return (
    <section
      className={`mb-6 rounded-splash-md border p-4 ${
        tone === "amber" ? "border-amber-300 bg-amber-50/40" : "border-gray-light bg-white"
      }`}
    >
      <h2 className="mb-3 text-base font-bold text-splash-navy">{title}</h2>
      {children}
    </section>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <section className="mx-auto w-full max-w-[1100px] px-5 py-9">{children}</section>;
}
