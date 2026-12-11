import {
  ITEM_STATUS_LABEL,
  QUESTION_STATUS_LABEL,
  type ItemStatus,
  type QuestionStatus
} from "../_lib/types";

const QUESTION_TINT: Record<QuestionStatus, string> = {
  draft: "bg-gray-light text-splash-navy/70",
  submitted: "bg-blue-100 text-blue-800",
  in_review: "bg-amber-100 text-amber-800",
  resolved: "bg-emerald-100 text-emerald-800",
  closed: "bg-gray-light text-splash-navy/60"
};

const ITEM_TINT: Record<ItemStatus, string> = {
  open: "bg-blue-100 text-blue-800",
  answered: "bg-sky-100 text-sky-800",
  needs_info: "bg-amber-100 text-amber-900",
  escalated: "bg-orange-100 text-orange-800",
  resolved: "bg-emerald-100 text-emerald-800"
};

const PILL = "inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold";

export function QuestionStatusPill({ status }: { status: QuestionStatus }) {
  return <span className={`${PILL} ${QUESTION_TINT[status]}`}>{QUESTION_STATUS_LABEL[status]}</span>;
}

/** `viewer` flips "Needs your reply" to "Waiting on site" for the RM. */
export function ItemStatusPill({ status, viewer }: { status: ItemStatus; viewer: "site" | "reviewer" }) {
  let label = ITEM_STATUS_LABEL[status];
  if (viewer === "reviewer" && status === "needs_info") label = "Waiting on site";
  if (viewer === "reviewer" && status === "open") label = "Needs your answer";
  return <span className={`${PILL} ${ITEM_TINT[status]}`}>{label}</span>;
}
