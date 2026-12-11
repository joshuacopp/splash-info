// One P&L question. A draft opens in the editor (choose the workbook, tick
// lines); anything submitted opens as the per-line review thread.

import Link from "next/link";

import { getMe } from "../../_lib/me";
import { getPlContext, getQuestionDetail } from "../_lib/worker-fetch";
import DraftEditor from "../_components/DraftEditor";
import QuestionView from "../_components/QuestionView";

export const dynamic = "force-dynamic";

export default async function PlQuestionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getMe().catch(() => null);
  if (!session) {
    return (
      <Shell>
        <p className="text-sm text-splash-navy/70">
          <Link href={`/login?next=/pl-questions/${encodeURIComponent(id)}`} className="text-splash-blue underline">
            Sign in
          </Link>{" "}
          to see this P&amp;L question.
        </p>
      </Shell>
    );
  }

  const [detail, ctx] = await Promise.all([getQuestionDetail(id), getPlContext()]);
  if (!detail || !ctx) {
    return (
      <Shell>
        <Back />
        <p className="text-sm text-splash-navy/70">
          This P&amp;L question doesn&rsquo;t exist, or it belongs to a site you aren&rsquo;t a contact for.
        </p>
      </Shell>
    );
  }

  return (
    <Shell>
      <Back />
      {detail.can_edit ? (
        <DraftEditor detail={detail} locations={ctx.locations} isAdmin={ctx.is_admin} />
      ) : (
        <QuestionView detail={detail} />
      )}
    </Shell>
  );
}

function Back() {
  return (
    <p className="mb-4 text-sm">
      <Link href="/pl-questions" className="text-splash-blue underline">
        ← All P&amp;L questions
      </Link>
    </p>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <section className="mx-auto w-full max-w-[1200px] px-5 py-9">{children}</section>;
}
