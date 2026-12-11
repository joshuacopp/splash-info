"use client";

// Export flagged lines to Excel, to email to Splash people who don't use the
// tools (finance staff with access to every invoice, for example) so they can
// pull invoices or answer questions. INTERNAL: the file includes status,
// resolution and each line's conversation. It is not meant for vendors.
//
// Built in the browser with the same SheetJS the draft editor uses, loaded
// only when the button is pressed, plus an empty "Response" column for the
// recipient to fill in.

import type { Dispatch, SetStateAction } from "react";
import { useState } from "react";

import {
  ISSUE_LABEL,
  ITEM_STATUS_LABEL,
  RESOLUTION_LABEL,
  ROLE_LABEL,
  monthLabel,
  stamp,
  type Comment,
  type Item
} from "../_lib/types";

function conversation(comments: Comment[]): string {
  return comments
    .map((c) => {
      const who = c.author_name ?? c.author_email ?? "Unknown";
      const role = c.author_role ? ` (${ROLE_LABEL[c.author_role]})` : "";
      return `${who}${role}, ${stamp(c.created_at)}: ${c.body}`;
    })
    .join("\n\n");
}

function questionText(i: Item): string {
  const parts: string[] = [];
  if (i.suggested_category && i.issue_type !== "miscategorized") parts.push(i.suggested_category);
  if (i.explanation) parts.push(i.explanation);
  return parts.join("\n");
}

function num(v: number | string | null): number | null {
  if (v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export default function ExportBar({
  items,
  selected,
  setSelected,
  siteLabel,
  plMonth,
  askedBy,
  commentsByItem
}: {
  items: Item[];
  selected: Set<string>;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
  siteLabel: string;
  plMonth: string;
  askedBy: string;
  commentsByItem: Map<string | null, Comment[]>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const allSelected = items.length > 0 && items.every((i) => selected.has(i.id));
  const picked = items.filter((i) => selected.has(i.id));
  const toExport = picked.length > 0 ? picked : items;

  async function exportXlsx() {
    setError(null);
    setBusy(true);
    try {
      const { buildWorkbook } = await import("@splash/pl-detail");
      const month = monthLabel(plMonth);
      const bytes = buildWorkbook({
        sheetName: `${siteLabel} ${month}`,
        headers: [
          "Site",
          "P&L month",
          "Date",
          "Account",
          "Account name",
          "Type",
          "Document",
          "Reference",
          "Vendor",
          "Memo",
          "Memo (2)",
          "Amount",
          "Question type",
          "Question",
          "Should be in",
          "Expected amount",
          "Asked by",
          "Status",
          "Resolution",
          "Conversation",
          "Response"
        ],
        rows: toExport.map((i) => [
          siteLabel,
          month,
          i.transaction_date,
          i.account_no,
          i.account_name,
          i.trans_type,
          i.document_no,
          i.transaction_ref,
          i.vendor_name,
          i.memo,
          i.memo_2,
          num(i.amount),
          ISSUE_LABEL[i.issue_type],
          questionText(i),
          i.issue_type === "miscategorized" ? i.suggested_category : null,
          i.issue_type === "appears_wrong" ? num(i.expected_amount) : null,
          askedBy,
          ITEM_STATUS_LABEL[i.status],
          i.resolution_type ? RESOLUTION_LABEL[i.resolution_type] : null,
          conversation(commentsByItem.get(i.id) ?? []),
          null
        ]),
        widths: [16, 14, 11, 9, 22, 10, 12, 22, 26, 30, 24, 12, 22, 40, 18, 14, 18, 16, 18, 60, 40]
      });
      const blob = new Blob([bytes], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const ym = plMonth.slice(0, 7);
      a.download = `PL questions - ${siteLabel.replace(/[\\/:*?"<>|]/g, " ")} - ${ym}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-splash-md border border-gray-light bg-gray-light/30 px-4 py-2 text-sm">
      <label className="flex items-center gap-2 text-splash-navy">
        <input
          type="checkbox"
          checked={allSelected}
          onChange={() => setSelected(allSelected ? new Set() : new Set(items.map((i) => i.id)))}
        />
        Select all
      </label>
      <span className="text-splash-navy/60">
        {picked.length > 0 ? `${picked.length} selected` : "None selected - export includes every line"}
      </span>
      <button
        type="button"
        onClick={() => void exportXlsx()}
        disabled={busy || items.length === 0}
        className="ml-auto rounded-splash-sm bg-splash-blue px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60"
      >
        {busy ? "Building…" : `Export ${toExport.length} line${toExport.length === 1 ? "" : "s"} to Excel`}
      </button>
      {error ? (
        <span role="alert" className="w-full text-xs text-red-700">
          {error}
        </span>
      ) : null}
    </div>
  );
}
